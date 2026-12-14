'use strict';

/**
 * 网易云客户端（双模式）。
 *
 * - `inprocess`（默认）：直接调用 sdk/vendor/netease 里的上游模块，无 HTTP 往返。
 * - `http`：请求独立的 NeteaseCloudMusicApi 进程（兼容旧部署 / 对比排查）。
 *
 * 两种模式对上层暴露同一个 `get(route, params, options)`，Provider 无需感知。
 *
 * 职责：
 *  - cookie 注入与持久化（二维码登录成功后落盘，重启自动恢复）
 *  - 错误归一（AppError + 上游 code）
 *  - 特定业务码透传（登录轮询 800/801/802 不是错误）
 */

const fs = require('node:fs');
const path = require('node:path');

const { AppError, pickUpstream } = require('../../core/errors');

/** Set-Cookie 属性名（清洗给客户端/Header 传输时剔除，避免冗长与解析异常） */
const SET_COOKIE_ATTRS = new Set([
  'max-age',
  'expires',
  'path',
  'domain',
  'httponly',
  'secure',
  'samesite',
  'priority',
]);

/** 把网易云上游返回的原始 cookie 串（常混着 Max-Age/Path/Expires）清洗为干净的 k=v; k2=v2 */
function sanitizeNeteaseCookie(raw) {
  const pairs = new Map();
  String(raw || '')
    .replace(/[\r\n]+/g, '; ')
    .split(/;\s*/)
    .forEach((seg) => {
      const idx = seg.indexOf('=');
      if (idx <= 0) return;
      const k = seg.slice(0, idx).trim();
      const v = seg.slice(idx + 1).trim();
      if (!k || SET_COOKIE_ATTRS.has(k.toLowerCase())) return;
      pairs.set(k, v);
    });
  return [...pairs.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
}

/** 合并多段 cookie 串：同名键后出现的覆盖前面的 */
function mergeCookies(...parts) {
  const merged = parts.map((p) => sanitizeNeteaseCookie(p)).filter(Boolean).join('; ');
  return sanitizeNeteaseCookie(merged);
}

/**
 * 进程内的匿名设备身份缓存。
 *
 * 网易云的登录风控要求请求携带**已登记的设备身份**（`deviceId` + `MUSIC_A`），
 * 缺失时 `/login/cellphone` 直接返回 10004「当前登录存在安全风险」。
 * 上游 `/register/anonimous` 正是官方登记入口：它下发 `MUSIC_A` 并把
 * 本次使用的 `deviceId` 写入 global.deviceId。
 *
 * 设备身份不是账号凭证，进程内复用即可，绝不落盘。
 */
let deviceProfile = null;
let deviceInitPromise = null;

class NeteaseClient {
  /**
   * @param {object} config
   * @param {{raw?: string, loadFromDisk?: boolean, persist?: boolean}} [options]
   *   raw           客户端带来的 cookie 串（无状态模式，用完即弃）
   *   loadFromDisk  false 时不读 netease-account.json（服务端不持有账号）
   *   persist       是否允许落盘；无状态模式强制 false
   */
  constructor(config, options = {}) {
    this.config = config.netease;
    this.mode = this.config.mode === 'http' ? 'http' : 'inprocess';
    this.baseUrl = this.config.baseUrl;
    this.timeoutMs = this.config.timeoutMs;
    this.callIp = this.config.callIp;
    this.accountFile = path.join(config.paths.data, 'netease-account.json');

    if (options.raw) {
      this.stateless = true;
      this.persist = false;
      const cleaned = sanitizeNeteaseCookie(options.raw) || String(options.raw).replace(/[\r\n]+/g, ' ').trim();
      this.account = { cookie: cleaned };
      return;
    }

    this.stateless = false;
    this.persist = options.persist !== false;
    this.account = options.loadFromDisk === false ? this.loadEnv() : this.loadAccount();
  }

  /** 只认环境变量（服务端不持有账号时使用） */
  loadEnv() {
    const fromEnv = process.env.NETEASE_COOKIE;
    return fromEnv ? { cookie: String(fromEnv).trim() } : {};
  }

  loadAccount() {
    const fromEnv = process.env.NETEASE_COOKIE;
    if (fromEnv) return { cookie: String(fromEnv).trim() };
    try {
      const saved = JSON.parse(fs.readFileSync(this.accountFile, 'utf8'));
      if (saved && saved.cookie) return saved;
    } catch {
      /* 未登录 */
    }
    return {};
  }

  /** 导出可交给客户端保存的 cookie 串 */
  exportCookie() {
    return this.account.cookie || '';
  }

  /** 由客户端 cookie 构造无状态客户端 */
  static fromCookie(config, raw) {
    if (!String(raw || '').trim()) {
      throw new AppError('网易云登录态无效（缺少 cookie），请重新登录', 401);
    }
    return new NeteaseClient(config, { raw });
  }

  get cookie() {
    return this.account.cookie || '';
  }

  get hasAccount() {
    return Boolean(this.account.cookie);
  }

  get publicAccount() {
    return {
      account: this.hasAccount,
      userid: this.account.userId || null,
      nickname: this.account.nickname || null,
      mode: this.mode,
    };
  }

  saveAccount(account) {
    if (!this.persist) return { ...this.account, ...account };
    this.account = { ...this.account, ...account };
    try {
      fs.mkdirSync(path.dirname(this.accountFile), { recursive: true });
      fs.writeFileSync(this.accountFile, JSON.stringify(this.account, null, 2), 'utf8');
      try {
        fs.chmodSync(this.accountFile, 0o600);
      } catch {
        /* Windows 等环境忽略 chmod */
      }
    } catch (err) {
      console.warn('[netease] 凭证落盘失败:', err.message);
    }
    return this.account;
  }

  clearAccount() {
    this.account = {};
    if (!this.persist) return;
    try {
      fs.unlinkSync(this.accountFile);
    } catch {
      /* 不存在 */
    }
  }

  /**
   * 确保存在一个已向网易云登记的匿名设备身份（进程内复用）。
   *
   * 仅 inprocess 模式可用：HTTP 模式下设备身份由那个独立进程自己维护。
   * 失败时返回 null，调用方按「没有设备身份」继续，不阻断主流程。
   *
   * @returns {Promise<{deviceId: string, cookie: string}|null>}
   */
  async ensureDevice() {
    if (this.mode !== 'inprocess') return null;
    if (deviceProfile) return deviceProfile;
    if (deviceInitPromise) return deviceInitPromise;

    const core = require('./core');
    deviceInitPromise = (async () => {
      try {
        const regIp = this.callIp || core.getDefaultIp();
        const { body, cookie } = await core.call(
          '/register/anonimous',
          { timestamp: Date.now() },
          { ip: regIp }
        );
        const deviceId = global.deviceId;
        if (Number(body?.code) !== 200 || !deviceId) return null;
        const cleanCookie = sanitizeNeteaseCookie((cookie || []).join('; '));
        // 同步写入上游 anonymous_token 文件（与上游 generateConfig.js 一致）
        const musicA = /(?:^|;\s*)MUSIC_A=([^;]+)/.exec(cleanCookie)?.[1];
        if (musicA) {
          try {
            fs.writeFileSync(core.TOKEN_FILE, musicA, 'utf8');
          } catch {
            /* 忽略临时目录写入失败 */
          }
        }
        deviceProfile = {
          deviceId: String(deviceId),
          cookie: cleanCookie,
          ip: regIp,
        };
        return deviceProfile;
      } catch (err) {
        // 设备登记失败不应让登录直接失败：退回「无设备身份」的旧行为
        console.warn('[netease] 匿名设备登记失败:', err.message);
        return null;
      } finally {
        deviceInitPromise = null;
      }
    })();
    return deviceInitPromise;
  }

  /**
   * 账号 cookie 与设备身份合并后的 cookie 串。
   *
   * 顺序：设备 → 账号，账号字段优先（登录后客户端带来的 cookie 必须生效）。
   * 显式写入 deviceId，避免依赖 global 状态。
   */
  async cookieWithDevice() {
    const device = await this.ensureDevice();
    if (!device) return this.cookie;
    return mergeCookies(device.cookie, `deviceId=${device.deviceId}`, this.cookie);
  }

  /**
   * 为短信验证码等易触发单 IP 频控的接口分配出口 IP：
   * 若显式配置了 NETEASE_CALL_IP 则遵守配置，否则每次分配独立随机国内 IP，避免多用户并发触发 406。
   */
  freshCallIp() {
    if (this.callIp) return this.callIp;
    if (this.mode !== 'inprocess') return '';
    return require('./core').randomCnIp();
  }

  /**
   * 调用上游接口，只返回 body。
   *
   * @param {string} route 上游路由，如 `/cloudsearch`、`/song/url/v1`
   * @param {Record<string, any>} [params]
   * @param {{ allowCodes?: number[], ip?: string, cookie?: string }} [options]
   */
  async get(route, params = {}, options = {}) {
    const { body } = await this.request(route, params, options);
    return body;
  }

  /**
   * 调用上游接口，返回 body + Set-Cookie。
   *
   * 登录类接口（/login/cellphone、/login/qr/check）的 cookie 只出现在响应头里，
   * 用 get() 会丢掉，所以单独暴露一个保留 cookie 的入口。
   *
   * @returns {Promise<{ body: any, cookie: string[] }>}
   */
  async request(route, params = {}, options = {}) {
    const allowCodes = options.allowCodes || [];
    if (this.mode === 'inprocess') {
      return this.getInProcess(route, params, allowCodes, options);
    }
    return this.getOverHttp(route, params, allowCodes, options);
  }

  async getInProcess(route, params, allowCodes, options) {
    // 延迟 require：未启用网易云时完全不初始化 vendor
    const core = require('./core');
    const query = { ...params };
    // options.cookie 用于「设备身份 + 账号」合并后的场景（登录类接口）
    const cookie = options.cookie !== undefined ? options.cookie : this.cookie;
    if (cookie) query.cookie = cookie;

    let result;
    try {
      result = await core.call(route, query, {
        ip: options.ip || this.callIp || core.getDefaultIp(),
      });
    } catch (err) {
      throw this.normalize(err, route);
    }
    const body = result?.body;
    const hasCode = body && body.code !== undefined && body.code !== null;
    const code = hasCode ? Number(body.code) : 200;
    const passable = !hasCode || code === 200 || allowCodes.includes(code);
    if (!passable) {
      throw new AppError(this.describe(code, body), 502, {
        code,
        // 只摘录排查与处置需要的字段，避免把整包响应塞进错误对象
        meta: { upstream: pickUpstream(body) },
      });
    }
    return { body, cookie: result?.cookie || [] };
  }

  async getOverHttp(route, params, allowCodes, options = {}) {
    const url = new URL(this.baseUrl + route);
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, String(v));
    }
    if (this.callIp) url.searchParams.set('realIP', this.callIp);

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    const headers = { 'User-Agent': 'Mozilla/5.0' };
    const cookie = options.cookie !== undefined ? options.cookie : this.cookie;
    headers.Cookie = cookie || `NMTID=00O${Date.now()}`;

    try {
      const resp = await fetch(url, { headers, signal: controller.signal });
      if (!resp.ok) throw new AppError(`网易云接口响应 ${resp.status}`, 502);
      const json = await resp.json();
      const hasCode = json && json.code !== undefined && json.code !== null;
      const code = hasCode ? Number(json.code) : 200;
      const passable = !hasCode || code === 200 || allowCodes.includes(code);
      if (!passable) {
        throw new AppError(this.describe(code, json), 502, {
          code,
          meta: { upstream: pickUpstream(json) },
        });
      }
      // HTTP 模式下同样保留 Set-Cookie，保证两种模式行为一致
      const setCookie =
        typeof resp.headers.getSetCookie === 'function'
          ? resp.headers.getSetCookie()
          : [resp.headers.get('set-cookie')].filter(Boolean);
      return { body: json, cookie: setCookie };
    } catch (err) {
      throw this.normalize(err, route);
    } finally {
      clearTimeout(timer);
    }
  }

  describe(code, body) {
    const msg = body?.message || body?.msg || '';
    return `网易云返回错误（code ${code}${msg ? '：' + msg : ''}）`;
  }

  normalize(err, route) {
    if (err instanceof AppError) return err;
    if (err?.name === 'AbortError') return new AppError('网易云接口超时', 504);
    return new AppError(`网易云接口不可用：${err?.message || err}（${route}）`, 502, {
      cause: err,
      code: 'NETEASE_CALL_FAILED',
    });
  }
}

/**
 * 把 Set-Cookie 数组压成请求用的 cookie 串。
 *
 * `["MUSIC_U=abc; Path=/; HttpOnly", "__csrf=xyz; Domain=.music.163.com"]`
 *   -> `"MUSIC_U=abc; __csrf=xyz"`（Path/Domain/HttpOnly 这些属性对上游请求无用）
 *
 * @param {string[]|string} list
 * @returns {string}
 */
function cookiesToString(list) {
  if (!list) return '';
  const arr = Array.isArray(list) ? list : String(list).split(/,(?=[^,;]+=)/);
  const pairs = [];
  for (const raw of arr) {
    const head = String(raw).split(';')[0].trim();
    if (head && head.includes('=')) pairs.push(head);
  }
  return pairs.join('; ');
}

module.exports = { NeteaseClient, cookiesToString, sanitizeNeteaseCookie, mergeCookies };

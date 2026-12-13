'use strict';

/**
 * 酷狗会话：设备身份 + 账号凭证。
 *
 * 两种存在形态：
 *
 *  1) 宿主会话（默认）：进程内单例，设备身份生成一次，凭证可来自环境变量 / 文件。
 *     适合自用部署 —— 一台机器一个账号。
 *
 *  2) 无状态会话（stateless）：由客户端每次请求带来的 cookie 即时构造，
 *     不读文件、不写文件、不缓存，用完即弃。
 *     适合移动端 —— 服务器不持有任何账号，VIP 权限完全跟随 App 用户。
 *
 * 设备身份（GUID/MID/WEBGL/DEV/MAC）的含义：酷狗把它当成「同一台设备」。
 * 无状态模式下，同一个 cookie 串必须推出同一个 MID，否则每次请求都被当成新设备，
 * 会触发风控。所以这里用 cookie 串的 MD5 派生 MID，保证确定性。
 */

const fs = require('node:fs');
const path = require('node:path');

const { getGuid, calculateMid, generateWebGLHash, randomString } = require('../../../util/util');
const { cryptoMd5 } = require('../../../util/crypto');
const { AppError } = require('../../core/errors');

/** 把浏览器导出的 cookie 串（"k=v; k2=v2"）映射成上游所需字段 */
function parseCookieString(raw) {
  const map = {};
  String(raw || '')
    .trim()
    .split(/;\s*/)
    .forEach((pair) => {
      const idx = pair.indexOf('=');
      if (idx <= 0) return;
      const k = pair.slice(0, idx).trim();
      const v = pair.slice(idx + 1).trim();
      if (k) map[k] = v;
    });

  const pick = (...names) => {
    for (const n of names) if (map[n]) return map[n];
    return '';
  };

  const account = {};
  const userid = pick('userid', 'uid', 'KugooID', 'user_id');
  const token = pick('token', 'KuGoo', 'kugou_token', 't');
  const dfid = pick('dfid', 'DFID', 'kg_dfid');
  const mid = pick('kg_mid', 'mid', 'KUGOU_API_MID');

  if (userid) account.userid = /^\d+$/.test(userid) ? Number(userid) : userid;
  if (token) account.token = token;
  if (dfid) account.dfid = dfid;
  if (mid) account.KUGOU_API_MID = mid;

  // 设备身份必须回读：登录那一刻由服务端生成并写进 cookie 串，
  // 客户端之后每次带着它回来。若不回读，就会用「cookie 串的 MD5」重新派生，
  // 导致同一账号的设备指纹在登录前后不一致（上游容易判为异常设备）。
  const guid = pick('KUGOU_API_GUID', 'guid');
  const webgl = pick('KUGOU_API_WEBGL', 'webgl');
  const dev = pick('KUGOU_API_DEV', 'dev');
  const mac = pick('KUGOU_API_MAC', 'mac');
  const platform = pick('KUGOU_API_PLATFORM', 'platform');
  if (guid) account.KUGOU_API_GUID = guid;
  if (webgl) account.KUGOU_API_WEBGL = webgl;
  if (dev) account.KUGOU_API_DEV = dev;
  if (mac) account.KUGOU_API_MAC = mac;
  if (platform) account.KUGOU_API_PLATFORM = platform;
  return account;
}

/** 把账号凭证 + 设备身份序列化成可传输的 cookie 串（客户端负责持久化） */
function serializeCookie(account, device = {}) {
  const parts = [];
  const push = (k, v) => {
    if (v !== undefined && v !== null && v !== '') parts.push(`${k}=${v}`);
  };
  push('userid', account.userid);
  push('token', account.token);
  push('dfid', account.dfid);
  push('KUGOU_API_MID', account.KUGOU_API_MID || device.mid);
  push('KUGOU_API_GUID', device.guid);
  push('KUGOU_API_WEBGL', device.webgl);
  push('KUGOU_API_PLATFORM', device.platform);
  push('KUGOU_API_DEV', device.dev);
  push('KUGOU_API_MAC', device.mac);
  return parts.join('; ');
}

class KugouSession {
  /**
   * @param {object} config
   * @param {{raw?: string, loadFromDisk?: boolean, persist?: boolean}} [options]
   *   raw           直接用客户端带来的 cookie 串构造（无状态模式）
   *   loadFromDisk  false 时不读 account.json / cookie.txt（只认环境变量）
   *   persist       是否允许 save() 落盘，默认 true；无状态模式强制 false
   */
  constructor(config, options = {}) {
    this.config = config;

    // ---- 设备身份 ----
    this.guid = cryptoMd5(getGuid());
    this.mid = calculateMid(this.guid);
    this.webgl = config.kugou.webgl || generateWebGLHash();
    this.platform = config.kugou.platform;
    this.dev = String(config.kugou.dev || randomString(10)).toUpperCase();
    this.mac = String(config.kugou.mac || '02:00:00:00:00:00').toUpperCase();

    this.accountFile = config.paths.account;
    this.cookieFile = config.paths.cookie;
    this.account = {};

    if (options.raw !== undefined) {
      // 无状态：凭证来自客户端，整套设备身份都必须由 cookie 确定性派生，
      // 否则同一用户每次请求都是「新设备」，容易被风控。
      this.stateless = true;
      this.persist = false;

      const seed = cryptoMd5(String(options.raw));
      this.guid = seed;
      this.mid = calculateMid(seed);
      // webgl 是 19 位数字串，用 seed 的十六进制前缀算出来，保证稳定
      this.webgl = config.kugou.webgl || String((BigInt(`0x${seed.slice(0, 15)}`) + 1_000_000_000_000_000_000n).toString().slice(0, 19));
      this.dev = String(config.kugou.dev || seed.slice(0, 10)).toUpperCase();

      this.account = parseCookieString(options.raw);
      // 客户端带回来的设备身份优先（保证登录前后是同一台「设备」）
      if (this.account.KUGOU_API_GUID) this.guid = String(this.account.KUGOU_API_GUID);
      if (this.account.KUGOU_API_WEBGL) this.webgl = String(this.account.KUGOU_API_WEBGL);
      if (this.account.KUGOU_API_DEV) this.dev = String(this.account.KUGOU_API_DEV);
      if (this.account.KUGOU_API_MAC) this.mac = String(this.account.KUGOU_API_MAC);
      if (this.account.KUGOU_API_PLATFORM) this.platform = String(this.account.KUGOU_API_PLATFORM);
      const fixedMid = this.account.KUGOU_API_MID || this.account.mid;
      if (fixedMid) this.mid = String(fixedMid);
      return;
    }

    this.stateless = false;
    this.persist = options.persist !== false;
    if (options.loadFromDisk === false) this.loadEnv();
    else this.load();
  }

  /** 只认环境变量（服务端不持有账号时使用） */
  loadEnv() {
    const envCookie = process.env.KUGOU_COOKIE;
    this.account = envCookie ? parseCookieString(envCookie) : {};
    return this.account;
  }

  /** 读取已有凭证：环境变量 > cookie.txt > account.json */
  load() {
    let account = {};
    const envCookie = process.env.KUGOU_COOKIE;
    if (envCookie) account = parseCookieString(envCookie);

    if (!account.token && !account.userid) {
      try {
        const raw = fs.readFileSync(this.cookieFile, 'utf8');
        account = { ...account, ...parseCookieString(raw) };
      } catch {
        /* 无 cookie.txt */
      }
    }

    try {
      const saved = JSON.parse(fs.readFileSync(this.accountFile, 'utf8'));
      if (saved && (saved.token || saved.userid)) account = { ...account, ...saved };
    } catch {
      /* 未登录过 */
    }

    this.account = account;
    return account;
  }

  /** 每次请求重新合成 cookie：设备身份 + 当前账号凭证 */
  get cookie() {
    return {
      KUGOU_API_MID: this.mid,
      KUGOU_API_GUID: this.guid,
      KUGOU_API_WEBGL: this.webgl,
      KUGOU_API_PLATFORM: this.platform,
      KUGOU_API_DEV: this.dev,
      KUGOU_API_MAC: this.mac,
      dfid: this.account.dfid || '-',
      ...this.account,
    };
  }

  /**
   * 预览导出：把额外凭证合并进来生成 cookie 串，但不改动当前会话。
   * 用于「扫码成功那一刻」把登录态交给客户端，而不在服务端留下痕迹。
   */
  previewCookie(account = {}) {
    return serializeCookie(
      { ...this.account, ...account },
      {
        mid: this.mid,
        guid: this.guid,
        webgl: this.webgl,
        platform: this.platform,
        dev: this.dev,
        mac: this.mac,
      }
    );
  }

  /** 把当前凭证导出成 cookie 串（登录成功后交给客户端保存） */
  exportCookie() {
    return serializeCookie(this.account, {
      mid: this.mid,
      guid: this.guid,
      webgl: this.webgl,
      platform: this.platform,
      dev: this.dev,
      mac: this.mac,
    });
  }

  get hasAccount() {
    return Boolean(this.account.token || this.account.userid);
  }

  get publicAccount() {
    return {
      account: this.hasAccount,
      userid: this.account.userid || null,
      nickname: this.account.nickname || null,
    };
  }

  /** 登录成功后保存：内存热生效 + 落盘（仅本人可读）。无状态模式拒绝落盘。 */
  save(account) {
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
      console.warn('[kugou] 账号凭证落盘失败:', err.message);
    }
    return this.account;
  }

  clear() {
    this.account = {};
    if (!this.persist) return;
    try {
      fs.unlinkSync(this.accountFile);
    } catch {
      /* 不存在 */
    }
  }

  /**
   * 由客户端带来的 cookie 串构造无状态会话。
   * @param {object} config
   * @param {string} raw "k=v; k2=v2"
   * @returns {KugouSession}
   */
  static fromCookie(config, raw) {
    const text = String(raw || '').trim();
    if (!text) throw new AppError('缺少酷狗登录态 cookie，请先扫码登录', 401);
    const session = new KugouSession(config, { raw: text });
    if (!session.hasAccount) {
      throw new AppError('酷狗登录态无效（cookie 缺少 token/userid），请重新扫码登录', 401);
    }
    return session;
  }
}

module.exports = { KugouSession, parseCookieString, serializeCookie };

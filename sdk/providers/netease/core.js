'use strict';

/**
 * 网易云上游内核（进程内门面）。
 *
 * ## 为什么是「进程内」而不是再起一个服务
 *
 * 上游 NeteaseCloudMusicApi 的每个接口本质上是一个纯函数：
 *
 *     module(query, request) -> Promise<{ status, body, cookie }>
 *
 * 唯一让它「必须是个 HTTP 服务」的东西，是 express 里的三项准备工作：
 * 解析 cookie、注入客户端 IP、把 Set-Cookie 写回响应。
 * 只要我们自己把这三件事做好，就能直接 require 上游模块，省掉一次
 * 本机 HTTP 往返，也不会多一个进程 / 端口要守。
 *
 * ## 隔离边界
 *
 *   sdk/vendor/netease/   上游代码，**逐字节原样复制**，永不修改
 *   providers/netease/core.js       本文件：路由表 + 调用适配 + 错误归一
 *   providers/netease/gateway.js    可选：把上游 351 个接口整体挂到 /api/ne
 *   providers/netease/provider.js   本项目的 Provider 契约实现
 *
 * 升级上游 = 覆盖 vendor 目录 + 跑 `npm run vendor:check`，本文件无需改动。
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { AppError, pickUpstream } = require('../../core/errors');

const VENDOR_DIR = path.join(__dirname, '..', '..', 'vendor', 'netease');
const MODULE_DIR = path.join(VENDOR_DIR, 'module');
const TOKEN_FILE = path.join(os.tmpdir(), 'anonymous_token');

/**
 * 上游的特例路由：这三个文件名不按「下划线转斜杠」处理。
 * 见 NeteaseCloudMusicApi/server.js 的 `special` 表。
 */
const ROUTE_EXCEPTIONS = {
  daily_signin: '/daily_signin',
  fm_trash: '/fm_trash',
  personal_fm: '/personal_fm',
};

/** 上游把 `[201,302,400,502,800,801,802,803]` 视为正常返回（见 util/request.js） */
const PASS_THROUGH_CODES = new Set([201, 302, 400, 502, 800, 801, 802, 803]);

let routeTable = null;
let routeList = null;
let vendorRequest = null;
let cookieTool = null;
let defaultCnIp = '';

/**
 * 上游 `util/request.js` 在 **模块加载时** 就会同步读取 `%TMP%/anonymous_token`，
 * 文件不存在直接抛异常。所以任何对 vendor 的 require 之前，都必须先把文件建好。
 * （上游自己的 app.js 也是这么做的。）
 */
function ensureTokenFile() {
  try {
    if (!fs.existsSync(TOKEN_FILE)) fs.writeFileSync(TOKEN_FILE, '', 'utf8');
  } catch (err) {
    throw new AppError(`网易云内核初始化失败：无法创建 ${TOKEN_FILE}（${err.message}）`, 500);
  }
}

/**
 * 构建「路由 → 模块文件」映射，规则与上游 getModulesDefinitions 一致。
 * 例：`song_url_v1.js` → `/song/url/v1`
 */
function buildRouteTable() {
  const table = new Map();
  for (const file of fs.readdirSync(MODULE_DIR)) {
    if (!file.endsWith('.js')) continue;
    const name = file.replace(/\.js$/i, '');
    const route = ROUTE_EXCEPTIONS[name] || `/${name.replace(/_/g, '/')}`;
    table.set(route, { name, file: path.join(MODULE_DIR, file), module: null });
  }
  return table;
}

function getRouteTable() {
  if (!routeTable) {
    ensureTokenFile();
    routeTable = buildRouteTable();
  }
  return routeTable;
}

function getVendorRequest() {
  if (!vendorRequest) {
    ensureTokenFile();
    // eslint-disable-next-line global-require, import/no-dynamic-require
    vendorRequest = require(path.join(VENDOR_DIR, 'util', 'request.js'));
    // eslint-disable-next-line global-require, import/no-dynamic-require
    cookieTool = require(path.join(VENDOR_DIR, 'util', 'index.js'));
  }
  return vendorRequest;
}

/** 上游 util/index.js 的 cookieToJson，容错处理 */
function cookieToObject(cookie) {
  if (!cookie) return {};
  if (typeof cookie !== 'string') return { ...cookie };
  getVendorRequest(); // 顺带加载 cookieTool
  try {
    return cookieTool.cookieToJson(cookie);
  } catch {
    return {};
  }
}

/** 生成一个随机国内 IP（沿用上游 util/index.js 的号段），避免多人/多实例撞同一固定 IP 触发 406 */
function randomCnIp() {
  getVendorRequest();
  if (cookieTool && typeof cookieTool.generateRandomChineseIP === 'function') {
    return cookieTool.generateRandomChineseIP();
  }
  return '';
}

/** 进程级默认国内 IP（未显式配置 NETEASE_CALL_IP 时用于常规查询请求） */
function getDefaultIp() {
  if (!defaultCnIp) defaultCnIp = randomCnIp();
  return defaultCnIp;
}

/**
 * 请求函数注入器：
 * 上游 util/request.js 签名为 createRequest(uri, data, options)（第 3 个参数是 options）。
 * 把调用方 IP 塞进 options（不覆盖显式传入的 ip / realIP），其余参数原样透传。
 */
function makeRequester(ip, requestFn) {
  const request = requestFn || getVendorRequest();
  return (uri, data, opts, ...rest) => {
    const options = opts && typeof opts === 'object' ? { ...opts } : {};
    if (!options.ip && !options.realIP && ip) options.ip = ip;
    return request(uri, data, options, ...rest);
  };
}

/**
 * 调用一个上游接口。
 *
 * @param {string} route  上游路由，例如 `/cloudsearch`、`/song/url/v1`
 * @param {Record<string, any>} [query] 查询参数（含 cookie）
 * @param {{ ip?: string, timeoutMs?: number }} [options]
 * @returns {Promise<{ status: number, body: any, cookie: string[] }>}
 */
async function call(route, query = {}, options = {}) {
  const table = getRouteTable();
  const entry = table.get(route);
  if (!entry) {
    throw new AppError(`网易云上游没有这个接口：${route}`, 404, { code: 'NETEASE_ROUTE_NOT_FOUND' });
  }

  if (!entry.module) {
    try {
      // eslint-disable-next-line global-require, import/no-dynamic-require
      entry.module = require(entry.file);
    } catch (err) {
      throw new AppError(`网易云接口模块加载失败：${entry.name}（${err.message}）`, 500, {
        code: 'NETEASE_MODULE_LOAD_FAILED',
        cause: err,
      });
    }
  }

  const payload = { ...query };
  if (payload.cookie !== undefined) payload.cookie = cookieToObject(payload.cookie);

  let response;
  try {
    response = await entry.module(payload, makeRequester(options.ip || ''));
  } catch (err) {
    // 上游非 200 时是「throw 出 answer 对象」，不是 Error 实例
    if (err && typeof err === 'object' && 'status' in err) {
      response = err;
    } else {
      throw new AppError(`网易云接口调用失败：${err?.message || err}`, 502, {
        code: 'NETEASE_CALL_FAILED',
        cause: err,
      });
    }
  }

  const status = Number(response?.status ?? 0);
  const body = response?.body ?? {};

  if (status !== 200 && !PASS_THROUGH_CODES.has(Number(body?.code))) {
    const msg = body?.message || body?.msg || `上游返回 ${status}`;
    throw new AppError(`网易云返回错误（${msg}）`, status >= 400 && status < 600 ? status : 502, {
      code: body?.code ?? status,
      // 保留上游关键字段：风控类错误要靠 redirectUrl 生成可执行的验证入口
      meta: { upstream: pickUpstream(body) },
    });
  }

  return {
    status: status || 200,
    body,
    cookie: response?.cookie || [],
  };
}

/**
 * 供健康检查 / 文档使用的接口清单。
 * 结果缓存：healthz 会被监控频繁轮询，没必要每次都对 351 个键排序。
 */
function listRoutes() {
  if (!routeList) routeList = [...getRouteTable().keys()].sort();
  return routeList;
}

/** 该路由是否由内置内核提供（宿主自检 / 文档生成用） */
function hasRoute(route) {
  return getRouteTable().has(route);
}

module.exports = {
  VENDOR_DIR,
  TOKEN_FILE,
  call,
  listRoutes,
  hasRoute,
  cookieToObject,
  ensureTokenFile,
  makeRequester,
  randomCnIp,
  getDefaultIp,
  PASS_THROUGH_CODES,
};

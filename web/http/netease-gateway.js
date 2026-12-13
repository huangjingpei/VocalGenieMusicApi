'use strict';

/**
 * 网易云上游的 HTTP 网关（可选组件）。
 *
 * 目的：把 NeteaseCloudMusicApi 的**全部 351 个接口**原样搬到本服务里，
 * 挂在 `/api/ne` 前缀下。这样：
 *   - 只有一个进程、一个端口
 *   - 上游接口全量可用（调试、未来扩展都不用再起第二个服务）
 *   - 与本项目的 `/api/*` 命名空间完全隔离，冲突风险为零
 *
 * 本文件只做「express 装配」这一层，逻辑等价于上游 server.js 的
 * `consturctServer()`：cookie 解析 → body 解析 → 缓存 → 逐模块注册路由。
 * 不复制上游的版本检查、静态托管等与本次迁移无关的部分。
 */

const express = require('express');

const { AppError } = require('../../sdk/core/errors');

function lazyRequire(p) {
  try {
    // eslint-disable-next-line global-require, import/no-dynamic-require
    return require(p);
  } catch {
    return null;
  }
}

/**
 * @param {{ core?: object, prefix?: string, cacheSeconds?: number|false, callIp?: string }} [options]
 *   core 由 SDK 门面注入（sdk.neteaseCore()），避免宿主直接摸到 vendor 内部
 * @returns {import('express').Router}
 */
function createNeteaseGateway(options = {}) {
  // 由 SDK 注入；兜底自行加载（保留独立使用本网关的能力）
  const core = options.core || require('../../sdk/providers/netease/core');
  core.ensureTokenFile();

  const vendorDir = core.VENDOR_DIR;
  const path = require('node:path');
  const fs = require('node:fs');

  const vendorRequest = require(path.join(vendorDir, 'util', 'request.js'));
  const { cookieToJson } = require(path.join(vendorDir, 'util', 'index.js'));
  const decode = lazyRequire('safe-decode-uri-component') || ((s) => s);
  const apicache = lazyRequire(path.join(vendorDir, 'util', 'apicache.js'));
  const fileUpload = lazyRequire('express-fileupload');

  const router = express.Router();

  // ---- 1) CORS + 统一 JSON Content-Type（等价上游） ----
  router.use((req, res, next) => {
    if (req.path !== '/' && !req.path.includes('.')) {
      res.set({
        'Access-Control-Allow-Credentials': true,
        'Access-Control-Allow-Origin': process.env.CORS_ALLOW_ORIGIN || req.headers.origin || '*',
        'Access-Control-Allow-Headers': 'X-Requested-With,Content-Type',
        'Access-Control-Allow-Methods': 'PUT,POST,GET,DELETE,OPTIONS',
        'Content-Type': 'application/json; charset=utf-8',
      });
    }
    if (req.method === 'OPTIONS') res.status(204).end();
    else next();
  });

  // ---- 2) Cookie 解析（等价上游，含畸形 cookie 容错） ----
  router.use((req, _res, next) => {
    req.cookies = {};
    const raw = req.headers.cookie || '';
    raw.split(/;\s+|(?<!\s)\s+$/g).forEach((pair) => {
      const idx = pair.indexOf('=');
      if (idx < 1 || idx === pair.length - 1) return;
      req.cookies[decode(pair.slice(0, idx)).trim()] = decode(pair.slice(idx + 1)).trim();
    });
    next();
  });

  // ---- 3) Body 解析 ----
  router.use(express.json({ limit: '50mb' }));
  router.use(express.urlencoded({ extended: false, limit: '50mb' }));
  if (fileUpload) router.use(fileUpload());

  // ---- 4) 缓存（等价上游 2 分钟，可关闭） ----
  const cacheSeconds = options.cacheSeconds === undefined ? 120 : options.cacheSeconds;
  if (apicache && cacheSeconds) {
    router.use(apicache.middleware(`${cacheSeconds} seconds`, (_req, res) => res.statusCode === 200));
  }

  // ---- 5) 逐模块注册 ----
  const modulesDir = path.join(vendorDir, 'module');
  const files = fs
    .readdirSync(modulesDir)
    .filter((f) => f.endsWith('.js'))
    .reverse();

  let registered = 0;
  for (const file of files) {
    const name = file.replace(/\.js$/i, '');
    const route =
      name === 'daily_signin' || name === 'fm_trash' || name === 'personal_fm'
        ? `/${name}`
        : `/${name.replace(/_/g, '/')}`;
    const modulePath = path.join(modulesDir, file);

    router.use(route, async (req, res, next) => {
      let mod;
      try {
        // eslint-disable-next-line global-require, import/no-dynamic-require
        mod = require(modulePath);
      } catch (err) {
        next(new AppError(`上游模块加载失败：${name}（${err.message}）`, 500));
        return;
      }

      [req.query, req.body].forEach((item) => {
        if (item && typeof item.cookie === 'string') item.cookie = cookieToJson(decode(item.cookie));
      });

      const query = Object.assign({}, { cookie: req.cookies }, req.query, req.body, req.files);
      let ip = req.ip || '';
      if (ip.startsWith('::ffff:')) ip = ip.slice(7);
      if (ip === '::1' || !ip) ip = options.callIp || '';

      try {
        const out = await mod(query, (...params) => {
          const args = [...params];
          const opt = args[3] ? { ...args[3] } : {};
          if (!opt.ip && !opt.realIP && ip) opt.ip = ip;
          args[3] = opt;
          return vendorRequest(...args);
        });
        res.status(out.status).send(out.body);
      } catch (err) {
        if (err && typeof err === 'object' && 'status' in err) {
          if (err.body && err.body.code == '301') err.body.msg = '需要登录';
          res.status(err.status || 502).send(err.body ?? { code: 404, data: null, msg: 'Not Found' });
        } else {
          next(err);
        }
      }
    });
    registered += 1;
  }

  router.get('/_routes', (_req, res) => {
    res.json({ ok: true, upstream: 'NeteaseCloudMusicApi', modules: registered });
  });

  return router;
}

module.exports = { createNeteaseGateway };

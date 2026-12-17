'use strict';

/**
 * Web 宿主装配（HTTP Composition Root）。
 *
 * 本层的唯一职责：把 SDK 的能力暴露成 HTTP。
 * 它知道「有哪些路由」，但不知道歌曲是怎么搜、怎么取链的 ——
 * 那些全在 sdk/ 里，通过 createMusicSdk() 一次性装配好。
 *
 * 依赖方向严格单向：web → sdk。sdk 里不允许出现任何 express 或 req/res。
 */

const express = require('express');

const config = require('./config');
const { createMusicSdk } = require('../sdk');

const { createNeteaseGateway } = require('./http/netease-gateway');
const { LoginSessionStore } = require('./http/session-store');

const { createSearchRoutes } = require('./routes/search');
const { createTrackRoutes } = require('./routes/track');
const { createLyricRoutes } = require('./routes/lyric');
const { createAuthRoutes } = require('./routes/auth');
const { createOnlineRoutes } = require('./routes/online');
const { createSystemRoutes } = require('./routes/system');

function createApp() {
  // ---- 核心服务：一次装配，宿主只持有门面 ----
  const sdk = createMusicSdk({ config });

  // 登录态短令牌（纯内存、TTL、不落盘）：给播放器 URL 放不下 cookie 的场景用
  const store = new LoginSessionStore({
    ttlMs: Number(config.session.ttlSec || 1800) * 1000,
    maxEntries: Number(config.session.maxEntries || 500),
  });
  const deps = { sdk, store };

  // ---- HTTP 装配 ----
  const app = express();
  app.disable('x-powered-by');

  // 网易云上游全量接口（351 个）挂到 /api/ne，独立命名空间，与业务 API 隔离。
  // 必须挂在 express.json 之前：上游部分接口要接收大 body（歌单导入等），
  // 而业务 API 只需要 256kb，先挂全局解析会让这些接口提前 413。
  if (config.netease.enabled && config.netease.gateway) {
    app.use(
      config.netease.gatewayPath,
      createNeteaseGateway({
        core: sdk.neteaseCore(),
        cacheSeconds: config.netease.gatewayCacheSec,
        callIp: config.netease.callIp,
      })
    );
  }

  app.use(express.json({ limit: '256kb' }));

  app.use('/api', createSearchRoutes(deps));
  app.use('/api', createTrackRoutes(deps));
  app.use('/api', createLyricRoutes(deps));
  app.use('/api', createAuthRoutes(deps));
  app.use('/api', createOnlineRoutes(deps));
  app.use('/', createSystemRoutes(deps));

  // 静态前端（放最后，避免吞掉 API 路由）
  // HTML 禁用缓存：前端改动后普通刷新即可生效，避免用户看到旧界面误以为功能没上线
  app.use(
    express.static(config.paths.public, {
      setHeaders(res, filePath) {
        if (/\.html?$/i.test(filePath)) res.setHeader('Cache-Control', 'no-store, must-revalidate');
      },
    })
  );

  return { app, sdk, store, ctx: { config, sdk, store } };
}

module.exports = { createApp, APP_VERSION: require('../sdk').APP_VERSION };

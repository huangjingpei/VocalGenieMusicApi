'use strict';

/**
 * Web 宿主配置。
 *
 * 这里只放「把 SDK 暴露成 HTTP」需要的东西：监听端口、静态资源目录、日志。
 * 音乐服务的业务配置（数据目录、缓存策略、音源参数）在 sdk/config.js，
 * 通过展开合并进来，保证全进程只有一份配置来源。
 */

const path = require('node:path');

const sdkConfig = require('../sdk/config');

const WEB_DIR = __dirname;

module.exports = {
  ...sdkConfig,

  server: {
    port: Number(process.env.WEB_PORT || 3200),
    host: process.env.WEB_HOST || '127.0.0.1',
  },

  // 登录态短令牌（纯内存）：只用于「播放器 URL 放不下 cookie」的场景
  session: {
    ttlSec: Number(process.env.SESSION_TOKEN_TTL || 1800),
    maxEntries: Number(process.env.SESSION_TOKEN_MAX || 500),
  },

  paths: {
    ...sdkConfig.paths,
    web: WEB_DIR,
    public: path.join(WEB_DIR, 'public'),
    serverLog: path.join(WEB_DIR, '_web.log'),
  },

  netease: {
    ...sdkConfig.netease,
    // 是否把上游全部接口整体挂到本服务（HTTP 网关，宿主决定）
    gateway: process.env.NETEASE_GATEWAY !== '0',
    gatewayPath: process.env.NETEASE_GATEWAY_PATH || '/api/ne',
    // 网关缓存秒数，0 表示关闭
    gatewayCacheSec: Number(process.env.NETEASE_GATEWAY_CACHE || 120),
  },
};

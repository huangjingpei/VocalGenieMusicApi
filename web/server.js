'use strict';

/**
 * HTTP 服务入口（进程启动点）。
 *
 * 本文件只做三件事：装配宿主、清理过期缓存、监听端口。
 * 业务实现全部在 sdk/，本目录只负责「把 SDK 暴露成 HTTP + 托管静态页面」。
 *
 *   sdk/          核心音乐服务（Provider 契约 / 聚合搜索 / 取链 / 歌词 / 第三方音源）
 *   web/http/     Express 适配层（错误包装、音频流代理、网易云网关）
 *   web/routes/   HTTP 端点（只做参数校验与响应）
 *   web/public/   前端页面
 *   web/app.js    宿主装配（唯一知道有哪些路由的地方）
 */

const config = require('./config');
const { createApp } = require('./app');

const { app, sdk } = createApp();

// 启动时清理过期的第三方音源缓存
sdk.prune();

const server = app.listen(config.server.port, config.server.host, () => {
  const sources = sdk.registry.describe();
  console.log(`[KuGou Web] 服务已启动: http://${config.server.host}:${config.server.port}`);
  console.log(`[KuGou Web] SDK v${sdk.version} | 数据目录: ${config.paths.data}`);
  console.log(`[KuGou Web] 已启用音源: ${sources.map((s) => s.label).join(' / ') || '(无)'}`);
  for (const s of sources) {
    const p = sdk.providerOf(s.id);
    if (p?.session?.mid) console.log(`[KuGou Web]   ${s.label} 设备 MID: ${p.session.mid}`);
    const mode = p?.capabilities?.mode;
    if (mode) {
      const detail =
        mode === 'inprocess'
          ? `内置内核 ${sdk.neteaseCore()?.listRoutes().length ?? 0} 个接口`
          : p.client.baseUrl;
      console.log(`[KuGou Web]   ${s.label} 接入: ${mode}（${detail}）`);
    }
  }
  if (config.netease.enabled && config.netease.gateway) {
    console.log(
      `[KuGou Web]   网易云上游全量接口: http://${config.server.host}:${config.server.port}${config.netease.gatewayPath}`
    );
  }
});

function shutdown() {
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

module.exports = { server, sdk };

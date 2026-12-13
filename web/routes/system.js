'use strict';

/**
 * 系统类路由：健康检查、封面代理。
 *
 * 纯 HTTP 适配：状态快照由 SDK 的 health() 提供，本层不做业务判断。
 * 封面 URL 的规格化（{size} 模板替换）也由 SDK 完成。
 */

const express = require('express');
const { asyncRoute } = require('../http/wrap');

function createSystemRoutes({ sdk }) {
  const router = express.Router();

  router.get('/healthz', (_req, res) => {
    res.json({
      ok: true,
      ...sdk.health(),
      // 服务端不持有账号：accounts 仅反映环境变量注入的情况，正常应为 false
      loginMode: 'client-side',
    });
  });

  // 封面代理：酷狗图床需要 Referer，网易云可直连
  router.get(
    '/api/cover',
    asyncRoute(async (req, res) => {
      const size = Number(req.query.size) === 300 ? 300 : 480;
      const track = sdk.findTrack(String(req.query.uid || ''));
      const raw = track?.rawImage || String(req.query.url || '');
      if (!raw) {
        res.status(404).end();
        return;
      }
      const upstream = await fetch(sdk.coverUrl(raw, size), {
        headers: { 'User-Agent': 'Mozilla/5.0', Referer: 'https://www.kugou.com/' },
      });
      if (!upstream.ok) {
        res.status(upstream.status).end();
        return;
      }
      res.setHeader('Content-Type', upstream.headers.get('content-type') || 'image/jpeg');
      res.setHeader('Cache-Control', 'public, max-age=86400');
      res.end(Buffer.from(await upstream.arrayBuffer()));
    })
  );

  return router;
}

module.exports = { createSystemRoutes };

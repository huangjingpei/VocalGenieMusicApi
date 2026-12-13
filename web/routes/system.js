'use strict';

/**
 * 系统类路由：健康检查、封面代理。
 *
 * 纯 HTTP 适配：状态快照由 SDK 的 health() 提供，本层不做业务判断。
 */

const express = require('express');

function createSystemRoutes({ sdk }) {
  const router = express.Router();

  router.get('/healthz', (_req, res) => {
    const snap = sdk.health();
    res.json({
      ok: true,
      ...snap,
      // 服务端不持有账号：accounts 仅反映环境变量注入的情况，正常应为 false
      loginMode: 'client-side',
    });
  });

  // 封面代理：酷狗图床需要 Referer，网易云可直连
  router.get('/api/cover', async (req, res) => {
    const uid = String(req.query.uid || '');
    const size = Number(req.query.size) === 300 ? 300 : 480;
    const track = sdk.findTrack(uid);
    const raw = track?.rawImage || String(req.query.url || '');
    if (!raw) {
      res.status(404).end();
      return;
    }
    const url = sdk.coverUrl(raw, size);
    try {
      const upstream = await fetch(url, {
        headers: { 'User-Agent': 'Mozilla/5.0', Referer: 'https://www.kugou.com/' },
      });
      if (!upstream.ok) {
        res.status(upstream.status).end();
        return;
      }
      res.setHeader('Content-Type', upstream.headers.get('content-type') || 'image/jpeg');
      res.setHeader('Cache-Control', 'public, max-age=86400');
      res.end(Buffer.from(await upstream.arrayBuffer()));
    } catch {
      res.status(502).end();
    }
  });

  return router;
}

module.exports = { createSystemRoutes };

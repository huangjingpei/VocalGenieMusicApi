'use strict';

/**
 * 系统类路由：健康检查、封面代理。
 *
 * 纯 HTTP 适配：状态快照由 SDK 的 health() 提供，本层不做业务判断。
 * 封面 URL 的规格化（{size} 模板替换）也由 SDK 完成。
 */

const express = require('express');
const { asyncRoute } = require('../http/wrap');
const { readLoginContext } = require('../http/login-ctx');

/** 封面代理域名白名单（防止任意 URL 探测导致 SSRF） */
const ALLOWED_COVER_HOSTS = [
  /(^|\.)kugou\.com$/i,
  /(^|\.)kgimg\.com$/i,
  /(^|\.)music\.126\.net$/i,
  /(^|\.)126\.net$/i,
  /(^|\.)163\.com$/i,
];

function isAllowedCoverUrl(rawUrl) {
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
    const host = u.hostname.toLowerCase();
    return ALLOWED_COVER_HOSTS.some((re) => re.test(host));
  } catch {
    return false;
  }
}

function createSystemRoutes({ sdk, store }) {
  const router = express.Router();

  router.get('/healthz', (_req, res) => {
    res.json({
      ok: true,
      ...sdk.health(),
      // 服务端不持有账号：accounts 仅反映环境变量注入的情况，正常应为 false
      loginMode: 'client-side',
    });
  });

  // 封面代理：酷狗图床需要 Referer，网易云可直连；严格校验图床白名单防 SSRF
  router.get(
    '/api/cover',
    asyncRoute(async (req, res) => {
      const uid = String(req.query.uid || '').trim();
      const size = Number(req.query.size) === 300 ? 300 : 480;
      let track = uid ? sdk.findTrack(uid) : null;
      if (!track && uid && typeof sdk.ensureTrack === 'function') {
        try {
          const ctx = store ? readLoginContext(req, store) : undefined;
          track = await sdk.ensureTrack(uid, ctx);
        } catch {
          track = null;
        }
      }
      const raw = track?.rawImage || String(req.query.url || '').trim();
      if (!raw) {
        res.status(404).end();
        return;
      }
      const url = sdk.coverUrl(raw, size);
      if (!isAllowedCoverUrl(url)) {
        res.status(400).json({ error: '不允许代理非白名单封面地址' });
        return;
      }
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 10_000);
      try {
        const upstream = await fetch(url, {
          signal: controller.signal,
          headers: { 'User-Agent': 'Mozilla/5.0', Referer: 'https://www.kugou.com/' },
        });
        if (!upstream.ok) {
          res.status(upstream.status).end();
          return;
        }
        res.setHeader('Content-Type', upstream.headers.get('content-type') || 'image/jpeg');
        res.setHeader('Cache-Control', 'public, max-age=86400');
        res.end(Buffer.from(await upstream.arrayBuffer()));
      } finally {
        clearTimeout(timer);
      }
    })
  );

  return router;
}

module.exports = { createSystemRoutes };

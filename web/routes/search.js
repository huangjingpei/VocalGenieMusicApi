'use strict';

/**
 * 搜索相关路由。
 *
 * 登录态：`readLoginContext` 从请求解析客户端携带的音源 cookie。
 * 搜索本身匿名可用，带上会员 cookie 可以让上游返回更完整的版权曲目信息。
 *
 * `?fields=lite` 只回传列表渲染必需的字段（约 25KB/30 条，默认约 101KB），
 * 移动端弱网下差别很明显。
 */

const express = require('express');
const { asyncRoute } = require('../http/wrap');
const { readLoginContext } = require('../http/login-ctx');

/** 列表渲染只需要这些字段 */
const LITE_FIELDS = [
  'uid',
  'provider',
  'sourceId',
  'title',
  'artist',
  'album',
  'durationSec',
  'cover',
  'payType',
  'hasHQ',
  'hasSQ',
];

function toLite(track) {
  const out = {};
  for (const k of LITE_FIELDS) {
    if (track[k] !== undefined) out[k] = track[k];
  }
  return out;
}

function createSearchRoutes({ sdk, store }) {
  const router = express.Router();

  // 搜索：?q=关键词&page=1&limit=30&source=kugou|netease|all&fields=lite
  router.get(
    '/search',
    asyncRoute(async (req, res) => {
      const keywords = String(req.query.q || req.query.keywords || '').trim();
      const page = Math.max(1, Number(req.query.page) || 1);
      const limit = Math.min(50, Math.max(1, Number(req.query.limit) || 30));
      const source = String(req.query.source || '').trim();
      const lite = String(req.query.fields || '').toLowerCase() === 'lite';

      const ctx = readLoginContext(req, store);
      const result = await sdk.search({ keywords, page, limit, source }, ctx);

      res.json({
        ...result,
        items: lite ? result.items.map(toLite) : result.items,
        lite,
      });
    })
  );

  // 可用音源清单（前端音源切换器 / 健康检查用）
  router.get('/sources', (_req, res) => {
    res.json({ sources: sdk.sources() });
  });

  return router;
}

module.exports = { createSearchRoutes, toLite, LITE_FIELDS };

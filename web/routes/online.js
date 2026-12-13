'use strict';

/**
 * 第三方完整音源路由。
 *
 * 前端在付费曲目只拿到试听时会调用 /online/search，
 * 用户选择后走 /online/prepare（首次下载）→ /online/stream 播放。
 *
 * 检索、落地、命名全部由 SDK 完成，本层只负责把文件路径交给流式响应。
 */

const express = require('express');

const { asyncRoute } = require('../http/wrap');
const { serveLocalFile } = require('../http/media');

function createOnlineRoutes({ sdk }) {
  const router = express.Router();

  // 检索候选音源
  router.get(
    '/online/search',
    asyncRoute(async (req, res) => {
      res.json(await sdk.onlineSearch(String(req.query.uid || '')));
    })
  );

  // 预热：下载并落地（首次约 5~30 秒，之后秒开）
  router.get(
    '/online/prepare',
    asyncRoute(async (req, res) => {
      const info = await sdk.onlinePrepare(String(req.query.bvid || '').trim(), req.query.uid);
      res.json({ ok: true, bvid: info.bvid, size: info.size, ext: info.ext });
    })
  );

  /** 播放/下载共用：定位文件 + 命名 */
  async function serve(req, res, disposition) {
    const info = await sdk.onlinePrepare(String(req.query.bvid || '').trim(), req.query.uid);
    serveLocalFile(req, res, info.file, { filename: info.filename, disposition });
  }

  router.get('/online/stream', asyncRoute((req, res) => serve(req, res, 'inline')));
  router.get('/online/download', asyncRoute((req, res) => serve(req, res, 'attachment')));

  return router;
}

module.exports = { createOnlineRoutes };

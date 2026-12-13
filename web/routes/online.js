'use strict';

/**
 * 第三方完整音源路由。
 *
 * 前端在付费曲目只拿到试听时会调用 /online/search，
 * 用户选择后走 /online/prepare（首次下载）→ /online/stream 播放。
 */

const express = require('express');
const path = require('node:path');
const fs = require('node:fs');

const { asyncRoute } = require('../http/wrap');
const { AppError } = require('../../sdk/core/errors');
const { buildFilename } = require('../../sdk/core/text');
const { serveLocalFile } = require('../http/media');

function createOnlineRoutes({ sdk }) {
  const router = express.Router();
  const { onlineSource, trackIndex } = sdk;

  function requireTrack(req) {
    return trackIndex.require(String(req.query.uid || ''));
  }

  // 检索候选音源
  router.get(
    '/online/search',
    asyncRoute(async (req, res) => {
      const track = requireTrack(req);
      const sources = await onlineSource.searchSources(track);
      res.json({ uid: track.uid, title: track.title, artist: track.artist, sources });
    })
  );

  // 预热：下载并落地（首次约 5~30 秒，之后秒开）
  router.get(
    '/online/prepare',
    asyncRoute(async (req, res) => {
      const bvid = String(req.query.bvid || '').trim();
      const file = await onlineSource.ensureFile(bvid);
      const ext = path.extname(file).slice(1) || 'mp3';
      res.json({ ok: true, bvid, size: fs.statSync(file).size, ext });
    })
  );

  /** 播放/下载共用：定位文件 + 命名 */
  async function serve(req, res, disposition) {
    const bvid = String(req.query.bvid || '').trim();
    const file = await onlineSource.ensureFile(bvid);
    const ext = path.extname(file).slice(1) || 'mp3';

    let track = null;
    try {
      track = trackIndex.get(String(req.query.uid || ''));
    } catch {
      /* 允许无 uid 直接用 bvid 播放 */
    }
    const filename = track
      ? buildFilename(track.artist, track.title, ext)
      : `${bvid}.${ext}`;

    serveLocalFile(req, res, file, {
      mime: ext === 'm4a' ? 'audio/mp4' : 'audio/mpeg',
      filename,
      disposition,
    });
  }

  router.get('/online/stream', asyncRoute((req, res) => serve(req, res, 'inline')));
  router.get('/online/download', asyncRoute((req, res) => serve(req, res, 'attachment')));

  return router;
}

module.exports = { createOnlineRoutes, AppError };

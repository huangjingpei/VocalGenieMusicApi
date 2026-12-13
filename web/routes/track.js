'use strict';

/**
 * 曲目播放 / 下载路由。
 *
 * 关键点：
 *  - /api/resolve 返回播放与下载共用的取链结果（url/trial/filename/headers）
 *  - /api/resolve/batch 批量取链，进列表页时预热
 *  - /api/stream 与 /api/download 走服务端代理，避免跨域与 CDN 防盗链
 *
 * 本层不做任何业务判断：文件名、是否试听、需要哪些请求头都由 SDK 给出。
 * 登录态：全部来自客户端（header / query / 短令牌），服务端不持有账号。
 */

const express = require('express');
const { asyncRoute } = require('../http/wrap');
const { describeError } = require('../../sdk/core/errors');
const { proxyUpstreamAudio } = require('../http/media');
const { readLoginContext } = require('../http/login-ctx');

function createTrackRoutes({ sdk, store }) {
  const router = express.Router();

  /** 曲目完整 Meta（支持断电/重启后按 uid 自动懒回源重建） */
  router.get(
    '/track',
    asyncRoute(async (req, res) => {
      const uid = String(req.query.uid || '').trim();
      const track = await sdk.ensureTrack(uid, readLoginContext(req, store));
      res.json({
        uid: track.uid,
        provider: track.provider,
        sourceId: track.sourceId,
        title: track.title,
        artist: track.artist,
        album: track.album,
        durationSec: track.durationSec,
        cover: track.cover,
        rawImage: track.rawImage,
        hasHQ: Boolean(track.hasHQ),
        hasSQ: Boolean(track.hasSQ),
        payType: track.payType,
        privilege: track.privilege,
      });
    })
  );

  /** 解析直链（含试听标记、替代版本、下载文件名） */
  router.get(
    '/resolve',
    asyncRoute(async (req, res) => {
      const uid = String(req.query.uid || '');
      const br = Number(req.query.br) || 128;
      res.json(await sdk.resolve(uid, br, readLoginContext(req, store)));
    })
  );

  // 历史别名，等价于 /resolve
  router.get(
    '/url',
    asyncRoute(async (req, res) => {
      const uid = String(req.query.uid || '');
      const br = Number(req.query.br) || 128;
      res.json(await sdk.resolve(uid, br, readLoginContext(req, store)));
    })
  );

  /**
   * 批量取链：`?uids=a,b,c&br=320`
   * 单曲失败不整体失败，错误逐条返回，前端可只对成功项预热。
   */
  router.get(
    '/resolve/batch',
    asyncRoute(async (req, res) => {
      const uids = String(req.query.uids || '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      if (!uids.length) {
        res.status(400).json({ error: '缺少 uids 参数（逗号分隔）' });
        return;
      }
      const br = Number(req.query.br) || 128;
      const result = await sdk.resolveMany(uids, br, {
        ...readLoginContext(req, store),
        concurrency: Number(req.query.c) || 4,
      });
      res.json(result);
    })
  );

  /** 代理音频流（播放 / 下载共用） */
  async function proxy(req, res, disposition) {
    let resolved;
    try {
      resolved = await sdk.resolve(
        String(req.query.uid || ''),
        Number(req.query.br) || 128,
        readLoginContext(req, store)
      );
    } catch (err) {
      const { message, code } = describeError(err);
      const status = Number.isInteger(err?.status) && err.status >= 400 ? err.status : 502;
      res.status(status).json({ error: message, code });
      return;
    }

    if (!resolved.url) {
      res.status(404).json({ error: '该曲目暂无可播放直链' });
      return;
    }

    await proxyUpstreamAudio(req, res, {
      url: resolved.url,
      headers: resolved.headers,
      filename: resolved.filename,
      disposition,
      extraHeaders: resolved.trial ? { 'X-Trial-Sec': String(resolved.trialSec || 60) } : {},
    });
  }

  router.get('/stream', asyncRoute((req, res) => proxy(req, res, 'inline')));
  router.get('/download', asyncRoute((req, res) => proxy(req, res, 'attachment')));

  return router;
}

module.exports = { createTrackRoutes };

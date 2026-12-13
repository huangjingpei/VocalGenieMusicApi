'use strict';

/**
 * 曲目播放 / 下载路由。
 *
 * 关键点：
 *  - /api/resolve 只返回元信息（前端用于判断是否试听、列出替代版本）
 *  - /api/resolve/batch 批量取链，进列表页时预热
 *  - /api/stream 与 /api/download 走服务端代理，避免跨域与 CDN 防盗链
 *
 * 登录态：全部来自客户端（header / query / 短令牌），服务端不持有账号。
 * 带上会员 cookie 取链，签名里的 userid 就是真实会员，付费曲目能拿到完整音质。
 */

const express = require('express');
const { asyncRoute } = require('../http/wrap');
const { buildFilename } = require('../../sdk/core/text');
const { proxyUpstreamAudio } = require('../http/media');
const { readLoginContext } = require('../http/login-ctx');

function createTrackRoutes({ sdk, store }) {
  const router = express.Router();
  const { trackIndex, registry } = sdk;

  /** 解析直链（含试听标记与替代版本） */
  async function resolveHandler(req, res) {
    const uid = String(req.query.uid || '');
    const br = Number(req.query.br) || 128;
    const ctx = readLoginContext(req, store);
    const track = trackIndex.require(uid);
    const result = await sdk.resolve(uid, br, ctx);

    const baseName = result.trial
      ? `${track.title}（试听${result.trialSec || 60}秒）`
      : track.title;

    res.json({
      ...result,
      filename: buildFilename(track.artist, baseName, result.ext),
    });
  }

  router.get('/resolve', asyncRoute(resolveHandler));
  router.get('/url', asyncRoute(resolveHandler));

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
      const ctx = readLoginContext(req, store);
      const result = await sdk.resolveMany(uids, br, { ...ctx, concurrency: Number(req.query.c) || 4 });
      res.json(result);
    })
  );

  /** 代理音频流 */
  async function proxy(req, res, disposition) {
    const uid = String(req.query.uid || '');
    const br = Number(req.query.br) || 128;

    let track;
    try {
      track = trackIndex.require(uid);
    } catch (err) {
      res.status(404).json({ error: err.message });
      return;
    }

    let resolved;
    try {
      const ctx = readLoginContext(req, store);
      resolved = await sdk.resolve(uid, br, ctx);
    } catch (err) {
      const status = Number.isInteger(err?.status) ? err.status : 502;
      res.status(status).json({ error: err?.message || '获取直链失败，请稍后重试' });
      return;
    }

    if (!resolved.url) {
      res.status(404).json({ error: '该曲目暂无可播放直链' });
      return;
    }

    const provider = registry.forTrack(track);
    const filename = buildFilename(
      track.artist,
      resolved.trial ? `${track.title}（试听${resolved.trialSec || 60}秒）` : track.title,
      resolved.ext
    );

    await proxyUpstreamAudio(req, res, {
      url: resolved.url,
      // 直链自带签名，代理时只需音源侧的通用 Referer
      headers: provider?.headers || {},
      filename,
      disposition,
      extraHeaders: resolved.trial ? { 'X-Trial-Sec': String(resolved.trialSec || 60) } : {},
    });
  }

  router.get('/stream', (req, res) => proxy(req, res, 'inline'));
  router.get('/download', (req, res) => proxy(req, res, 'attachment'));

  return router;
}

module.exports = { createTrackRoutes };

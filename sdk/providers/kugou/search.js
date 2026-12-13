'use strict';

/**
 * 酷狗搜索适配。
 *
 * 负责：上游原始字段 → 统一曲目结构（Track）。
 * 统一结构是跨音源契约，前端与统一取链只依赖这份结构。
 */

const searchMod = require('../../../module/search');
const { coverUrl } = require('../../core/text');

/**
 * 酷狗原始字段 → Track
 * @param {object} raw 上游 lists[] 单项
 * @returns {object|null}
 */
function toTrack(raw) {
  const hash = String(raw.FileHash || '').toUpperCase();
  if (!hash) return null;
  const title = String(raw.SongName || '').trim();
  if (!title) return null;
  const audioId = raw.Audioid ?? 0;

  return {
    uid: `kugou:${hash}:${audioId}`,
    provider: 'kugou',
    sourceId: String(hash),
    // 酷狗特有的换链参数（provider 内部使用）
    hash,
    audioid: audioId,
    albumId: raw.AlbumID ?? 0,
    mixSongId: raw.MixSongID ?? '',
    hqHash: raw.HQFileHash ? String(raw.HQFileHash).toUpperCase() : '',
    sqHash: raw.SQFileHash ? String(raw.SQFileHash).toUpperCase() : '',
    // 统一展示字段
    title,
    artist: String(raw.SingerName || '').trim(),
    album: String(raw.AlbumName || '').trim(),
    durationSec: Number(raw.Duration) || 0,
    cover: coverUrl(raw.Image),
    rawImage: String(raw.Image || ''),
    hasHQ: Boolean(raw.HQFileHash),
    hasSQ: Boolean(raw.SQFileHash),
    payType: Number(raw.PayType) || 0,
    privilege: Number(raw.Privilege) || 0,
    native: raw,
  };
}

/**
 * @param {{session: import('./session').KugouSession, call: Function, cache: import('../../core/cache').TtlCache}} deps
 */
function createKugouSearch({ session, call, cache }) {
  /**
   * @param {{keywords: string, page?: number, limit?: number}} params
   */
  async function search({ keywords, page = 1, limit = 30 }) {
    const kw = String(keywords || '').trim();
    if (!kw) return { query: '', page, total: 0, items: [], cached: false };

    const cacheKey = `kugou|${kw.toLowerCase()}|${page}|${limit}`;
    const cached = cache.get(cacheKey);
    if (cached) return { ...cached, cached: true };

    const resp = await searchMod(
      { keywords: kw, page, pagesize: limit, cookie: session.cookie },
      call
    );
    const lists = resp?.body?.data?.lists || [];
    const items = lists.map(toTrack).filter(Boolean);
    const result = {
      query: kw,
      page,
      total: Number(resp?.body?.data?.total) || items.length,
      items,
      cached: false,
    };
    cache.set(cacheKey, result);
    return result;
  }

  return { search, toTrack };
}

module.exports = { createKugouSearch, toTrack, coverUrl };

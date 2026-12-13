'use strict';

/**
 * 酷狗歌词。
 *
 * 踩过的坑（别再踩）：
 *  1) 上游 /v1/search 的 album_audio_id 是严格过滤条件，传错直接 0 候选 → 不传
 *  2) 候选字段 song/singer 经常互换 → 两个字段都参与匹配
 *  3) 候选不可靠 → 下载后用 LRC 内的 [ti]/[ar] 再做一次校验
 */

const searchLyricMod = require('../../../module/search_lyric');
const lyricMod = require('../../../module/lyric');

const { matchesTrack, parseLrcMeta, isSyncedLrc } = require('../../core/text');
const { AppError } = require('../../core/errors');

function createKugouLyric({ session, call, config }) {
  /** 由「严」到「宽」的关键词尝试序列 */
  function buildAttempts(track) {
    const strict = track.artist ? `${track.artist} - ${track.title}` : track.title;
    const loose = track.artist ? `${track.artist} ${track.title}` : track.title;
    const title = track.title;
    const withHash = String(track.hash || '').toLowerCase();

    const attempts = [];
    const push = (keywords, hash) => {
      if (!keywords) return;
      if (attempts.some((a) => a.keywords === keywords && a.hash === hash)) return;
      attempts.push({ keywords, hash });
    };
    push(strict, withHash);
    push(loose, withHash);
    push(title, withHash);
    // hash 可能已失效（换版本/下架），最后一档不带 hash
    push(loose, '');
    return attempts;
  }

  /** 搜索候选：命中第一档非空结果即止 */
  async function searchCandidates(track) {
    for (const attempt of buildAttempts(track)) {
      let resp;
      try {
        // eslint-disable-next-line no-await-in-loop
        resp = await searchLyricMod(
          { ...attempt, duration: track.durationSec || 0, cookie: session.cookie },
          call
        );
      } catch {
        continue;
      }
      const candidates = resp?.body?.candidates || [];
      if (candidates.length) return candidates;
    }
    return [];
  }

  /** 候选排序：hash 精确匹配 > 元信息相似 */
  function orderCandidates(track, candidates) {
    const targetHash = String(track.hash || '').toUpperCase();
    return [...candidates].sort((a, b) => {
      const aHash = String(a.hash || '').toUpperCase() === targetHash ? 1 : 0;
      const bHash = String(b.hash || '').toUpperCase() === targetHash ? 1 : 0;
      if (aHash !== bHash) return bHash - aHash;
      const aMatch = matchesTrack(track, a) ? 1 : 0;
      const bMatch = matchesTrack(track, b) ? 1 : 0;
      return bMatch - aMatch;
    });
  }

  /** 下载单个候选的 LRC */
  async function fetchLrc(cand) {
    try {
      const resp = await lyricMod(
        { id: cand.id, accesskey: cand.accesskey, fmt: 'lrc', decode: true, cookie: session.cookie },
        call
      );
      return String(resp?.body?.decodeContent || '').trim();
    } catch {
      return '';
    }
  }

  /**
   * @param {object} track
   * @returns {Promise<{lrc: string, synced: boolean, title: string, artist: string}>}
   */
  async function lyric(track) {
    const candidates = await searchCandidates(track);
    if (!candidates.length) throw new AppError('暂未找到该曲目的歌词', 404);

    const limit = config.kugou.lyricCandidateLimit;
    for (const cand of orderCandidates(track, candidates).slice(0, limit)) {
      // eslint-disable-next-line no-await-in-loop
      const text = await fetchLrc(cand);
      if (!text) continue;

      const meta = parseLrcMeta(text);
      // 有 [ti] 时以 LRC 元信息为准，否则退回候选相似度
      const ok = meta.ti
        ? matchesTrack({ title: track.title, artist: '' }, { song: meta.ti }) ||
          matchesTrack(track, { song: meta.ti, singer: meta.ar || '' })
        : matchesTrack(track, cand);
      if (ok) {
        return {
          lrc: text,
          synced: isSyncedLrc(text),
          title: track.title,
          artist: track.artist,
        };
      }
    }
    throw new AppError('暂未找到与该曲目匹配的歌词', 404);
  }

  return { lyric };
}

module.exports = { createKugouLyric };

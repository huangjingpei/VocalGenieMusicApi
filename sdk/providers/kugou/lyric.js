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

const { matchesTrack, parseLrcMeta, isSyncedLrc, isKrc } = require('../../core/text');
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

  /** 搜索候选：命中第一档非空结果即止（酷狗 /v1/search 的 duration 单位为毫秒） */
  async function searchCandidates(track) {
    const durationMs = track.durationSec ? Math.round(Number(track.durationSec) * 1000) : 0;
    for (const attempt of buildAttempts(track)) {
      let resp;
      try {
        // eslint-disable-next-line no-await-in-loop
        resp = await searchLyricMod(
          { ...attempt, duration: durationMs, cookie: session.cookie },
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

  /** 计算候选歌词时长与音频时长差（秒），缺任一方返回 null */
  function durationDiffSec(track, cand) {
    const trackSec = Number(track.durationSec) || 0;
    const rawCand = Number(cand?.duration) || 0;
    if (trackSec <= 0 || rawCand <= 0) return null;
    const candSec = rawCand > 1000 ? rawCand / 1000 : rawCand;
    return Math.abs(candSec - trackSec);
  }

  /** 候选排序：hash 精确匹配 > 歌名歌手匹配 > 时长接近 */
  function orderCandidates(track, candidates) {
    const targetHash = String(track.hash || '').toUpperCase();
    return [...candidates].sort((a, b) => {
      const aHash = targetHash && String(a.hash || '').toUpperCase() === targetHash ? 1 : 0;
      const bHash = targetHash && String(b.hash || '').toUpperCase() === targetHash ? 1 : 0;
      if (aHash !== bHash) return bHash - aHash;

      const aMatch = matchesTrack(track, a) ? 1 : 0;
      const bMatch = matchesTrack(track, b) ? 1 : 0;
      if (aMatch !== bMatch) return bMatch - aMatch;

      const aDiff = durationDiffSec(track, a);
      const bDiff = durationDiffSec(track, b);
      const aClose = aDiff != null && aDiff <= 8 ? 1 : 0;
      const bClose = bDiff != null && bDiff <= 8 ? 1 : 0;
      if (aClose !== bClose) return bClose - aClose;
      if (aDiff != null && bDiff != null && aDiff !== bDiff) return aDiff - bDiff;
      return 0;
    });
  }

  /** 下载单个候选歌词：fmt='krc' 逐字（decodeLyrics 解出明文）/ 'lrc' 逐行 */
  async function fetchLyric(cand, fmt) {
    try {
      const resp = await lyricMod(
        { id: cand.id, accesskey: cand.accesskey, fmt, decode: true, cookie: session.cookie },
        call
      );
      return String(resp?.body?.decodeContent || '').trim();
    } catch {
      return '';
    }
  }

  /**
   * @param {object} track
   * @returns {Promise<{lrc: string, format: ('krc'|'lrc'), synced: boolean, title: string, artist: string}>}
   */
  async function lyric(track) {
    const candidates = await searchCandidates(track);
    if (!candidates.length) throw new AppError('暂未找到该曲目的歌词', 404);

    const targetHash = String(track.hash || '').toUpperCase();
    const limit = config.kugou.lyricCandidateLimit;
    for (const cand of orderCandidates(track, candidates).slice(0, limit)) {
      const isExactHash = Boolean(targetHash) && String(cand.hash || '').toUpperCase() === targetHash;
      const durDiff = durationDiffSec(track, cand);
      // 非精确 hash 命中时，时长相差超过 12 秒通常是不同编曲/Live/DJ/另一首歌，直接拒收避免词曲错位
      if (!isExactHash && durDiff != null && durDiff > 12) {
        continue;
      }

      // 按配置优先级拉取：默认 krc 逐字优先，上游无逐字结构时回退 lrc
      const formats = config.kugou.lyricFormat === 'lrc' ? ['lrc', 'krc'] : ['krc', 'lrc'];
      let text = '';
      let usedFmt = 'lrc';
      for (const fmt of formats) {
        // eslint-disable-next-line no-await-in-loop
        const candidate = await fetchLyric(cand, fmt);
        if (!candidate) continue;
        // 声明 krc 却不含逐字结构（上游无逐字版）→ 视为无效，继续回退
        if (fmt === 'krc' && !isKrc(candidate)) continue;
        text = candidate;
        usedFmt = fmt;
        break;
      }
      if (!text) continue;

      const meta = parseLrcMeta(text);
      let ok;
      if (isExactHash) {
        // hash 精确匹配音频文件：除非 LRC 内 [ti:] 明确与当前歌名冲突，否则放行
        ok = meta.ti
          ? matchesTrack({ title: track.title, artist: '' }, { song: meta.ti, singer: meta.ar || '' })
          : true;
      } else if (meta.ti) {
        // 非 hash 命中必须同时核验歌名与歌手，绝不把同歌手另一首歌张冠李戴
        ok = matchesTrack(track, { song: meta.ti, singer: meta.ar || cand.singer || '' });
      } else {
        ok = matchesTrack(track, cand);
      }

      if (ok) {
        return {
          lrc: text,
          format: usedFmt, // 'krc' 逐字 / 'lrc' 逐行，交给编排层选解析器
          synced: isSyncedLrc(text) || usedFmt === 'krc',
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

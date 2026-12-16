'use strict';

/**
 * 酷狗取链策略。
 *
 * 降级链（自上而下逐个尝试，前一个失败才走下一个）：
 *   1. 正常取链：按请求音质逐级降级（flac → 320 → 128）
 *   2. 试听兜底：付费曲目用 trans_param.hash_offset 里的片段 hash 取 60s 试听
 *   3. 同名替代：搜索同名的免费版本（翻唱/现场/重混），实测能拿到完整直链才算
 *
 * 这三个策略互不依赖，任一步失败都只是「继续下一策略」，不影响错误上报。
 */

const songUrlMod = require('../../../module/song_url');
const privilegeLiteMod = require('../../../module/privilege_lite');

const { pickUrl } = require('./util');
const { normalizeKey, guessExt } = require('../../core/text');
const { AppError } = require('../../core/errors');

/** 取链失败时，哪些错误码值得尝试兜底（35104 = 版权/付费拦截） */
const FALLBACK_CODES = new Set([35104, 0]);

/** 从 /v5/url 响应体或音频直链中提取酷狗实际解析出的音频 Hash（大写） */
function extractResolvedHash(body, url) {
  const fromBody = String(body?.hash || '').trim().toUpperCase();
  if (/^[A-F0-9]{16,64}$/.test(fromBody)) return fromBody;
  const m = /\/v\d+\/([a-f0-9]{32})\//i.exec(String(url || ''));
  return m ? m[1].toUpperCase() : '';
}

/** 收集同一首曲目合法的全部音质/转码 Hash，用于强校验防串歌 */
function collectAllowedHashes(track, extraHashes = []) {
  const set = new Set();
  const add = (val) => {
    const h = String(val || '').trim().toUpperCase();
    if (/^[A-F0-9]{16,64}$/.test(h)) set.add(h);
  };
  add(track?.hash);
  add(track?.hqHash);
  add(track?.sqHash);
  add(track?.ogg128Hash);
  add(track?.ogg320Hash);
  const raw = track?.native || {};
  add(raw.FileHash);
  add(raw.HQFileHash);
  add(raw.SQFileHash);
  add(raw.ResFileHash);
  add(raw.SuperFileHash);
  add(raw.hash);
  add(raw.trans_param?.ogg_128_hash);
  add(raw.trans_param?.ogg_320_hash);
  if (Array.isArray(raw.relate_goods)) {
    for (const g of raw.relate_goods) add(g?.hash);
  }
  for (const h of extraHashes) add(h);
  return set;
}

/** 取出酷狗真正的 album_audio_id（MixSongID），绝不使用 Audioid/Scid */
function resolveAlbumAudioId(track) {
  return Number(track?.albumAudioId || track?.mixSongId || 0) || 0;
}

function createKugouAudio({ session, call, search, config, urlCache, cacheScope = 'host', songUrl = songUrlMod, privilegeLite = privilegeLiteMod }) {
  const qualityOrder = config.quality.order;

  /**
   * 单次取链（指定音质），内置返回 Hash 一致性防串歌校验：
   * 若上游因 album_audio_id 异常返回了另一首歌的 Hash，立即用 album_audio_id=0 按 Hash 重试一次；
   * 若仍不匹配则直接拒收，绝不把错误歌曲/有声书塞给播放器。
   * @returns {Promise<null|{url, backupUrl, br, size, ext}>}
   */
  async function requestQuality(track, quality, brGuess) {
    let hash = track.hash;
    if (quality === 'flac' && track.sqHash) hash = track.sqHash;
    else if (quality === '320' && track.hqHash) hash = track.hqHash;

    const allowedHashes = collectAllowedHashes(track, [hash]);
    const primaryAlbumAudioId = resolveAlbumAudioId(track);
    const idCandidates = primaryAlbumAudioId > 0 ? [primaryAlbumAudioId, 0] : [0];

    for (const albumAudioId of idCandidates) {
      // eslint-disable-next-line no-await-in-loop
      const resp = await songUrl(
        {
          hash: String(hash).toLowerCase(),
          album_id: track.albumId,
          album_audio_id: albumAudioId,
          quality,
          cookie: session.cookie,
        },
        call
      );
      const body = resp?.body || {};
      const url = pickUrl(body.url) || pickUrl(body.backupUrl);
      if (!url || body.status === 2) return null;

      const resolvedHash = extractResolvedHash(body, url);
      if (resolvedHash && allowedHashes.size > 0 && !allowedHashes.has(resolvedHash)) {
        console.warn('[kugou/audio] rejected mismatched hash from /v5/url:', {
          title: track.title,
          requestedHash: String(hash).toUpperCase(),
          resolvedHash,
          albumAudioId,
        });
        continue;
      }

      return {
        url,
        backupUrl: pickUrl(body.backupUrl) || '',
        br: Math.round((Number(body.bitRate) || brGuess * 1000) / 1000) || brGuess,
        size: Number(body.fileSize) || 0,
        ext: guessExt(body.extName || url),
      };
    }

    return null;
  }

  /**
   * 试听兜底：付费曲目的权益接口会给出片段 hash。
   * 注意接口会虚报 fileSize 为整曲大小，真实长度由 CDN 的 Content-Length 决定。
   */
  async function requestTrial(track) {
    let privilege;
    try {
      privilege = await privilegeLite(
        { hash: track.hash, album_id: track.albumId || 0, qualities: '128', cookie: session.cookie },
        call
      );
    } catch {
      return null;
    }
    const item = privilege?.body?.data?.[0];
    const offset = item?.trans_param?.hash_offset;
    const trialHash = offset?.offset_hash || offset?.clip_hash;
    if (!trialHash) return null;

    const startMs = Math.max(0, Number(offset.start_ms) || 0);
    const endMs = Math.max(0, Number(offset.end_ms) || 0);
    const trialStartSec = Math.round(startMs / 1000);
    const trialSec =
      endMs > startMs
        ? Math.round((endMs - startMs) / 1000)
        : endMs > 0
          ? Math.round(endMs / 1000)
          : 60;

    const allowedHashes = collectAllowedHashes(track, [
      trialHash,
      offset.offset_hash,
      offset.clip_hash,
      item?.hash,
      item?.trans_param?.ogg_128_hash,
    ]);
    const albumAudioId = Number(item?.album_audio_id || resolveAlbumAudioId(track)) || 0;

    let resp;
    try {
      resp = await songUrl(
        {
          hash: String(trialHash).toLowerCase(),
          album_id: track.albumId || 0,
          album_audio_id: albumAudioId,
          quality: '128',
          free_part: 1,
          cookie: session.cookie,
        },
        call
      );
    } catch {
      return null;
    }
    const body = resp?.body || {};
    const url = pickUrl(body.url) || pickUrl(body.backupUrl);
    if (!url || body.status === 2) return null;

    const resolvedHash = extractResolvedHash(body, url);
    if (resolvedHash && allowedHashes.size > 0 && !allowedHashes.has(resolvedHash)) {
      console.warn('[kugou/audio] rejected mismatched trial hash from /v5/url:', {
        title: track.title,
        requestedHash: String(trialHash).toUpperCase(),
        resolvedHash,
        albumAudioId,
      });
      return null;
    }

    return {
      url,
      backupUrl: pickUrl(body.backupUrl) || '',
      br: 128,
      size: offset.end_byte ? Number(offset.end_byte) + 1 : 0,
      ext: 'mp3',
      trial: true,
      trialStartSec,
      trialSec,
    };
  }

  /**
   * 同名免费版本：付费原版往往存在 pay=0 的替代投稿。
   * 逐个实测取链，确认能拿到完整音频才收录。
   */
  async function findFreeAlternatives(track, limit = 3) {
    const target = normalizeKey(track.title);
    if (!target) return [];

    const out = [];
    const seen = new Set([String(track.hash).toLowerCase()]);
    const keywords = [track.title, `${track.artist} ${track.title}`.trim(), target];

    for (const kw of keywords) {
      if (out.length >= limit) break;
      let items = [];
      try {
        // eslint-disable-next-line no-await-in-loop
        const result = await search({ keywords: kw, page: 1, limit: 30 });
        items = result.items || [];
      } catch {
        continue;
      }
      for (const cand of items) {
        if (out.length >= limit) break;
        if (!cand || cand.payType !== 0) continue;
        if (seen.has(String(cand.hash).toLowerCase())) continue;

        const candTitle = normalizeKey(cand.title);
        if (!candTitle) continue;
        if (candTitle !== target && !candTitle.includes(target) && !target.includes(candTitle)) continue;

        // 时长接近，避免同名不同歌（现场版允许更宽）
        if (track.durationSec && cand.durationSec) {
          const diff = Math.abs(cand.durationSec - track.durationSec);
          if (diff > Math.max(30, track.durationSec * 0.45)) continue;
        }
        seen.add(String(cand.hash).toLowerCase());

        try {
          // eslint-disable-next-line no-await-in-loop
          const got = await requestQuality(cand, '128', 128);
          if (got && got.url) out.push({ ...cand, br: got.br, size: got.size, ext: got.ext });
        } catch {
          /* 该候选不可用，跳过 */
        }
      }
    }
    return out;
  }

  /**
   * 统一取链入口：正常 → 试听 → 报错（替代版本由上层按需附加）。
   * @param {object} track
   * @param {number} requestedBr
   */
  async function resolveAudio(track, requestedBr) {
    const startQuality = config.quality.byBr[requestedBr] || '128';
    const order = qualityOrder[startQuality] || ['128'];

    const cacheKey = `${cacheScope}|${track.uid}|${requestedBr}`;
    const cached = urlCache.get(cacheKey);
    if (cached) return { ...cached, cached: true };

    let lastErr = null;
    for (const quality of order) {
      const brGuess = quality === 'flac' ? 740 : quality === '320' ? 320 : 128;
      try {
        // eslint-disable-next-line no-await-in-loop
        const got = await requestQuality(track, quality, brGuess);
        if (got) {
          const result = { uid: track.uid, ...got, cached: false };
          urlCache.set(cacheKey, result);
          return result;
        }
      } catch (err) {
        lastErr = err;
      }
    }

    const code = lastErr?.body?.error_code;
    if (FALLBACK_CODES.has(code) || code == null) {
      try {
        const trial = await requestTrial(track);
        if (trial) {
          const result = { uid: track.uid, ...trial, cached: false };
          urlCache.set(cacheKey, result);
          return result;
        }
      } catch {
        /* 试听也失败，落到错误分支 */
      }
    }

    if (code === 35104) {
      throw new AppError(
        session.hasAccount
          ? '该曲目需购买或更高等级会员（当前账号无此曲版权，且无可试听片段）'
          : '该曲目为付费版权曲目，需会员账号完整播放（当前无可试听片段）',
        404,
        { code }
      );
    }
    throw new AppError(
      code ? `该曲目暂无可播放直链（错误码 ${code}）` : '该曲目暂无可播放直链',
      404,
      { code }
    );
  }

  return { resolveAudio, requestQuality, requestTrial, findFreeAlternatives };
}

module.exports = { createKugouAudio, extractResolvedHash, collectAllowedHashes, resolveAlbumAudioId };

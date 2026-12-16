'use strict';

/**
 * 酷狗 Provider 组装。
 *
 * 这里是唯一把会话、搜索、取链、歌词、账号能力拼在一起的地方；
 * 其它模块只通过返回对象的契约与它交互。
 *
 * 两种会话形态：
 *   - 默认实例：用宿主会话（匿名或服务端自己的账号）
 *   - withSession(cookie)：用客户端带来的 cookie 临时构造，用完即弃
 *
 * 缓存策略（关键）：
 *   搜索 / 歌词与账号无关 → 跨会话共享，命中率高
 *   取链与账号强相关（会员拿 flac、非会员拿试听）→ 每个会话独立、容量小，
 *   绝不能让 A 用户的直链串到 B 用户手上。
 */

const { TtlCache } = require('../../core/cache');
const { coverUrl } = require('../../core/text');
const { AppError } = require('../../core/errors');
const { createRequest } = require('../../../util/request');
const { cryptoMd5 } = require('../../../util/crypto');
const privilegeLiteMod = require('../../../module/privilege_lite');

const { KugouSession } = require('./session');
const { createKugouSearch } = require('./search');
const { createKugouAudio } = require('./audio');
const { createKugouLyric } = require('./lyric');
const { createKugouAuth } = require('./auth');

/**
 * @param {{config: object, trackIndex: import('../../core/track-index').TrackIndex}} deps
 */
function createKugouProvider({ config, trackIndex }) {
  const call = (opts) => createRequest({ ...opts, ip: config.kugou.callIp });

  // 跨会话共享的缓存（搜索/歌词与账号无关；urlCache 按 sessionScope 严格分桶防串链）
  const shared = {
    search: new TtlCache(config.caches.searchTtlMs, config.caches.maxEntries),
    lyric: new TtlCache(config.caches.lyricTtlMs, config.caches.maxEntries),
    url: new TtlCache(config.caches.urlTtlMs, config.caches.maxEntries),
  };

  /**
   * 用指定会话装配一套能力。
   * @param {KugouSession} session
   * @param {string} cacheScope
   */
  function assemble(session, cacheScope) {
    const { search, toTrack } = createKugouSearch({ session, call, cache: shared.search });
    const audio = createKugouAudio({
      session,
      call,
      search,
      config,
      urlCache: shared.url,
      cacheScope,
    });
    const lyricModule = createKugouLyric({ session, call, config });
    const auth = createKugouAuth({
      session,
      call,
      resolveAudio: audio.resolveAudio,
      trackIndex,
    });

    /** 带缓存的歌词入口 */
    async function lyric(track) {
      const cached = shared.lyric.get(track.uid);
      if (cached) return { ...cached, cached: true };
      const result = await lyricModule.lyric(track);
      shared.lyric.set(track.uid, result);
      return { ...result, cached: false };
    }

    /** 按 uid（kugou:<HASH>:<AUDIOID>）懒回源重建 Track（进程重启或索引过期后自动恢复） */
    async function fetchTrackByUid(uid) {
      const parts = String(uid || '').split(':');
      if (parts[0] !== 'kugou' || !parts[1]) {
        throw new AppError('无效的酷狗曲目 UID', 400);
      }
      const hash = String(parts[1]).trim().toUpperCase();
      if (!/^[A-F0-9]{16,64}$/.test(hash)) {
        throw new AppError('无效的酷狗曲目 Hash', 400);
      }
      const audioId = parts[2] && /^\d+$/.test(parts[2]) ? Number(parts[2]) : 0;

      let item = null;
      try {
        const resp = await privilegeLiteMod(
          { hash: hash.toLowerCase(), album_id: 0, qualities: '128,320,flac', cookie: session.cookie },
          call
        );
        item = Array.isArray(resp?.body?.data) ? resp.body.data[0] : null;
      } catch {
        item = null;
      }

      const rawName = String(item?.name || '').trim();
      let title = rawName;
      let artist = String(item?.singername || '').trim();
      if (!artist && rawName.includes(' - ')) {
        const splitIdx = rawName.indexOf(' - ');
        artist = rawName.slice(0, splitIdx).trim();
        title = rawName.slice(splitIdx + 3).trim() || rawName;
      }
      const relate = Array.isArray(item?.relate_goods) ? item.relate_goods : [];
      const hqGoods = relate.find((g) => g && (g.level === 4 || g.quality === '320'));
      const sqGoods = relate.find((g) => g && (g.level === 5 || g.quality === 'flac'));
      const rawImg = String(item?.trans_param?.union_cover || item?.img || '');
      const durationMs = Number(item?.info?.duration || 0);
      // 必须以 privilege_lite 返回的真实 album_audio_id（即 MixSongID）为准；
      // 若回源失败，宁可置 0（让 /v5/url 严格按 hash 解析），也绝不把旧版 uid 里的 Audioid/Scid 误传为 album_audio_id。
      const resolvedAlbumAudioId = Number(item?.album_audio_id) || 0;
      const transParam = item?.trans_param || {};

      return {
        uid: `kugou:${hash}:${audioId}`,
        provider: 'kugou',
        sourceId: hash,
        hash,
        albumAudioId: resolvedAlbumAudioId,
        audioid: resolvedAlbumAudioId,
        albumId: Number(item?.album_id) || 0,
        mixSongId: resolvedAlbumAudioId ? String(resolvedAlbumAudioId) : '',
        hqHash: hqGoods?.hash ? String(hqGoods.hash).toUpperCase() : '',
        sqHash: sqGoods?.hash ? String(sqGoods.hash).toUpperCase() : '',
        ogg128Hash: transParam.ogg_128_hash ? String(transParam.ogg_128_hash).toUpperCase() : '',
        ogg320Hash: transParam.ogg_320_hash ? String(transParam.ogg_320_hash).toUpperCase() : '',
        title: title || hash,
        artist,
        album: String(item?.albumname || '').trim(),
        durationSec: durationMs > 1000 ? Math.round(durationMs / 1000) : Math.round(durationMs),
        cover: coverUrl(rawImg),
        rawImage: rawImg,
        hasHQ: Boolean(hqGoods?.hash),
        hasSQ: Boolean(sqGoods?.hash),
        payType: Number(item?.pay_type) || 0,
        privilege: Number(item?.privilege) || 0,
        native: item || { FileHash: hash },
      };
    }

    return {
      // 会话视图也必须带上 id：上层会按 provider.id 聚合结果
      id: 'kugou',
      label: '酷狗音乐',
      session,
      search,
      toTrack,
      fetchTrackByUid,
      resolveAudio: audio.resolveAudio,
      findFreeAlternatives: audio.findFreeAlternatives,
      lyric,
      auth,
    };
  }

  // 宿主会话：stateless 模式下既不读磁盘也不允许落盘（杜绝扫码/验证码登录污染宿主状态）
  const stateless = config.kugou.stateless !== false;
  const hostSession = new KugouSession(config, {
    loadFromDisk: !stateless,
    persist: !stateless,
  });

  const base = assemble(hostSession, 'host');

  /**
   * 按客户端 cookie 生成一个能力视图（与共享 urlCache 按指纹严格隔离，既不串链又命中预热缓存）。
   * @param {string|KugouSession} cookieRaw
   */
  function withSession(cookieRaw) {
    const session =
      cookieRaw instanceof KugouSession ? cookieRaw : KugouSession.fromCookie(config, cookieRaw);
    const scopeKey = `s:${cryptoMd5(
      `${session.account.userid || ''}:${session.account.token || ''}:${session.mid}`
    ).slice(0, 16)}`;
    return assemble(session, scopeKey);
  }

  return {
    id: 'kugou',
    label: '酷狗音乐',
    enabled: true,
    capabilities: {
      default: true,
      login: true,
      // 客户端可据此决定展示扫码还是手机号登录入口
      loginModes: ['qr', 'cellphone'],
      trial: true,
      alternatives: true,
      stateless,
      // stateless 模式下登录态由客户端携带，服务端不持有账号
      serverAccount: hostSession.hasAccount,
      qualities: [128, 320, 740],
    },
    // 代理上游音频时需要的请求头（CDN 防盗链）
    headers: { 'User-Agent': 'Mozilla/5.0', Referer: 'https://www.kugou.com/' },

    ...base,
    withSession,
  };
}

module.exports = { createKugouProvider };

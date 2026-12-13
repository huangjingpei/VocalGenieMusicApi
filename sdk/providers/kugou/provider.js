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
const { createRequest } = require('../../../util/request');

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

  // 跨会话共享的缓存（与账号无关）
  const shared = {
    search: new TtlCache(config.caches.searchTtlMs, config.caches.maxEntries),
    lyric: new TtlCache(config.caches.lyricTtlMs, config.caches.maxEntries),
  };

  /**
   * 用指定会话装配一套能力。
   * @param {KugouSession} session
   * @param {{urlCache: TtlCache}} caches
   */
  function assemble(session, caches) {
    const { search, toTrack } = createKugouSearch({ session, call, cache: shared.search });
    const audio = createKugouAudio({ session, call, search, config, urlCache: caches.urlCache });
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

    return {
      // 会话视图也必须带上 id：上层会按 provider.id 聚合结果
      id: 'kugou',
      label: '酷狗音乐',
      session,
      search,
      toTrack,
      resolveAudio: audio.resolveAudio,
      findFreeAlternatives: audio.findFreeAlternatives,
      lyric,
      auth,
    };
  }

  // 宿主会话：stateless 模式下不读磁盘，只认环境变量（服务端不持有账号）
  const hostSession = new KugouSession(config, {
    loadFromDisk: config.kugou.stateless !== true,
  });

  const base = assemble(hostSession, {
    urlCache: new TtlCache(config.caches.urlTtlMs, config.caches.maxEntries),
  });

  /**
   * 按客户端 cookie 生成一个能力视图。
   * @param {string|KugouSession} cookieRaw
   */
  function withSession(cookieRaw) {
    const session =
      cookieRaw instanceof KugouSession ? cookieRaw : KugouSession.fromCookie(config, cookieRaw);
    return assemble(session, {
      // 每会话独立取链缓存，容量小、TTL 短，避免跨用户串链
      urlCache: new TtlCache(config.caches.urlTtlMs, 50),
    });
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
      stateless: config.kugou.stateless,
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

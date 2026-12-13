'use strict';

/**
 * 网易云 Provider。
 *
 * 与酷狗形成互补：
 *  - 酷狗：周杰伦等独家版权、部分曲目试行免授权
 *  - 网易云：曲库覆盖广、歌词质量高、登录方式更轻（二维码/手机号）
 *
 * 匿名能力：搜索、歌词、免费曲目完整直链、版权曲目 32 秒试听。
 * 登录后：按账号权限提升音质与可播范围。
 *
 * 账号归属（与酷狗一致）：
 *   默认无状态 —— 服务端不持有任何网易云账号，登录态由客户端携带（ctx.cookie）。
 *   搜索 / 歌词与账号无关，跨会话共享缓存；取链与账号强相关，每会话独立缓存。
 */

const { TtlCache } = require('../../core/cache');
const { AppError } = require('../../core/errors');
const { NeteaseClient } = require('./client');

/** 前端 br → 网易云音质档位 */
const LEVEL_BY_BR = { 128: 'standard', 320: 'exhigh', 740: 'lossless', 999: 'lossless' };

/**
 * 网易云 fee → 统一 payType（0 免费 / 1 会员或付费）
 * fee: 0 免费 / 1 VIP / 4 购买专辑 / 8 低音质免费（仍需会员才能听高音质）
 */
function mapPayType(fee) {
  return Number(fee) === 0 ? 0 : 1;
}

/** 网易云歌曲 → Track */
function toTrack(song) {
  if (!song || song.id == null) return null;
  const album = song.al || {};
  const artists = song.ar || song.artists || [];
  const artist = artists
    .map((a) => (typeof a === 'string' ? a : a?.name || ''))
    .filter(Boolean)
    .join('、');

  return {
    uid: `netease:${song.id}`,
    provider: 'netease',
    sourceId: String(song.id),
    title: String(song.name || '').trim(),
    artist,
    album: String(album.name || '').trim(),
    durationSec: Math.round(Number(song.dt || song.duration || 0) / 1000),
    cover: String(album.picUrl || song.picUrl || ''),
    rawImage: String(album.picUrl || song.picUrl || ''),
    hasHQ: false,
    hasSQ: false,
    payType: mapPayType(song.fee),
    privilege: 0,
    native: song,
  };
}

function createNeteaseProvider({ config, trackIndex }) {
  const stateless = config.netease.stateless !== false;

  // 与账号无关的缓存，跨会话共享
  const shared = {
    search: new TtlCache(config.caches.searchTtlMs, config.caches.maxEntries),
    lyric: new TtlCache(config.caches.lyricTtlMs, config.caches.maxEntries),
  };

  /**
   * 用指定客户端装配一套能力。
   * @param {NeteaseClient} client
   * @param {{urlCache: TtlCache}} caches
   */
  function assemble(client, caches) {
    const urlCache = caches.urlCache;

    async function search({ keywords, page = 1, limit = 30 }) {
      const kw = String(keywords || '').trim();
      if (!kw) return { query: '', page, total: 0, items: [], cached: false };

      const cacheKey = `netease|${kw.toLowerCase()}|${page}|${limit}`;
      const cached = shared.search.get(cacheKey);
      if (cached) return { ...cached, cached: true };

      const offset = (page - 1) * limit;
      const json = await client.get('/cloudsearch', {
        keywords: kw,
        type: 1,
        limit,
        offset,
      });
      const songs = json?.result?.songs || [];
      const items = songs.map(toTrack).filter(Boolean);
      const result = {
        query: kw,
        page,
        total: Number(json?.result?.songCount) || items.length,
        items,
        cached: false,
      };
      shared.search.set(cacheKey, result);
      return result;
    }

    /** 取链：匿名返回版权曲目的试听片段时，按 trial 标记透出 */
    async function resolveAudio(track, requestedBr) {
      const level = LEVEL_BY_BR[requestedBr] || 'standard';
      const cacheKey = `${track.uid}|${requestedBr}`;
      const cached = urlCache.get(cacheKey);
      if (cached) return { ...cached, cached: true };

      const json = await client.get('/song/url/v1', { id: track.sourceId, level });
      const item = (json?.data || [])[0];
      const url = item?.url || '';
      if (!url) {
        throw new AppError(
          client.hasAccount
            ? '该曲目当前账号无播放权限（可能需要会员或购买）'
            : '该曲目需登录网易云账号才能播放',
          404
        );
      }

      const freeTrial = item.freeTrialInfo;
      const result = {
        uid: track.uid,
        url,
        backupUrl: '',
        br: Math.round((Number(item.br) || 128000) / 1000),
        size: Number(item.size) || 0,
        ext: String(item.type || 'mp3').toLowerCase() === 'flac' ? 'flac' : 'mp3',
        trial: Boolean(freeTrial),
        ...(freeTrial
          ? { trialSec: Math.max(0, Number(freeTrial.end) - Number(freeTrial.start)) || 32 }
          : {}),
        cached: false,
      };
      urlCache.set(cacheKey, result);
      return result;
    }

    async function lyric(track) {
      const cached = shared.lyric.get(track.uid);
      if (cached) return { ...cached, cached: true };

      const json = await client.get('/lyric', { id: track.sourceId });
      const lrc = String(json?.lrc?.lyric || '').trim();
      if (!lrc) throw new AppError('该曲目暂无歌词', 404);

      const result = {
        uid: track.uid,
        title: track.title,
        artist: track.artist,
        synced: /\[\d{1,3}:\d{2}/.test(lrc),
        lrc,
        // 有翻译时一并返回，前端可选用
        translatedLrc: String(json?.tlyric?.lyric || '').trim() || null,
        cached: false,
      };
      shared.lyric.set(track.uid, result);
      return result;
    }

    /** 二维码登录：生成（匿名即可，不需要客户端登录态） */
    async function qr() {
      const keyResp = await client.get('/login/qr/key', { timestamp: Date.now() });
      const key = keyResp?.data?.unikey;
      if (!key) throw new AppError('网易云二维码生成失败', 502);
      const createResp = await client.get('/login/qr/create', {
        key,
        qrimg: 'true',
        timestamp: Date.now(),
      });
      const qrImg = createResp?.data?.qrimg || '';
      if (!qrImg) throw new AppError('网易云二维码图片获取失败', 502);
      return { key, qrImg, expireSec: 180 };
    }

    /**
     * 二维码轮询（800 过期 / 801 待扫 / 802 已扫待确认 / 803 成功）。
     * 成功时把 cookie 串原样返回给客户端保存；服务端不持有。
     */
    async function check(key) {
      if (!key) throw new AppError('缺少二维码 key', 400);
      // 800/801/802/803 是登录轮询的正常状态码，不能当错误抛出
      const resp = await client.get(
        '/login/qr/check',
        { key, timestamp: Date.now() },
        { allowCodes: [800, 801, 802, 803] }
      );
      const code = Number(resp?.code);
      if (code === 803) {
        const cookie = String(resp?.cookie || '').trim();
        if (cookie) {
          let userId = resp?.account?.userId || null;
          let nickname = null;
          // 用临时客户端补昵称，避免把用户 cookie 写进宿主会话
          try {
            const probe = new NeteaseClient(config, { raw: cookie });
            const info = await probe.get('/login/status', { timestamp: Date.now() });
            const profile = info?.data?.profile || info?.profile || {};
            userId = profile.userId || userId;
            nickname = profile.nickname || null;
          } catch {
            /* 昵称拿不到不影响登录 */
          }

          // 仅在有状态部署时才落盘
          if (!stateless) client.saveAccount({ cookie, userId, nickname });

          return {
            status: 4,
            account: true,
            userid: userId,
            nickname,
            cookie,
          };
        }
      }
      // 映射成统一状态：0 过期 / 1 待扫码 / 2 待确认
      const mapped = code === 800 ? 0 : code === 802 ? 2 : 1;
      return { status: mapped, account: false };
    }

    function logout() {
      client.clearAccount();
      return { ok: true, account: false };
    }

    async function verify({ uid, br } = {}) {
      const result = {
        account: client.hasAccount,
        userid: client.publicAccount.userid,
        vip: null,
        vipError: null,
        probe: null,
      };
      if (!client.hasAccount) return { ...result, hint: '尚未登录网易云账号' };
      try {
        // 301 = 未登录，按正常状态码接住，用来判定登录态是否已失效
        const info = await client.get('/login/status', { timestamp: Date.now() }, { allowCodes: [301] });
        const profile = info?.data?.profile || info?.profile || null;
        if (!profile) {
          result.account = false;
          result.expired = true;
          result.hint = '网易云登录态已失效（cookie 无效或过期），请重新扫码登录';
          return result;
        }
        const vip = profile.vipType != null ? Number(profile.vipType) : 0;
        result.vip = {
          isVip: vip > 0,
          vipType: vip || null,
          vipName: vip > 0 ? '网易云会员' : null,
          endTime: null,
        };
      } catch (err) {
        result.vipError = `会员状态查询失败（${err.message}）`;
      }
      if (uid) {
        const track = trackIndex.get(uid);
        if (!track) result.probe = { ok: false, reason: '曲目已过期' };
        else {
          try {
            const got = await resolveAudio(track, Number(br) || 128);
            result.probe = {
              ok: true,
              title: track.title,
              br: got.br,
              size: got.size,
              trial: Boolean(got.trial),
            };
          } catch (err) {
            result.probe = { ok: false, title: track.title, reason: err.message };
          }
        }
      }
      return result;
    }

    return {
      // 会话视图也必须带上 id：上层会按 provider.id 聚合结果
      id: 'netease',
      label: '网易云音乐',
      client,
      search,
      toTrack,
      resolveAudio,
      lyric,
      auth: { status: () => client.publicAccount, qr, check, logout, verify },
    };
  }

  // 宿主客户端：无状态模式下不读磁盘（服务端不持有账号）
  const hostClient = new NeteaseClient(config, { loadFromDisk: !stateless });
  const base = assemble(hostClient, {
    urlCache: new TtlCache(config.caches.urlTtlMs, config.caches.maxEntries),
  });

  /** 按客户端 cookie 生成能力视图 */
  function withSession(cookieRaw) {
    const client =
      cookieRaw instanceof NeteaseClient ? cookieRaw : NeteaseClient.fromCookie(config, cookieRaw);
    return assemble(client, { urlCache: new TtlCache(config.caches.urlTtlMs, 50) });
  }

  return {
    id: 'netease',
    label: '网易云音乐',
    enabled: config.netease.enabled,
    capabilities: {
      login: true,
      takesTrial: true,
      stateless,
      serverAccount: hostClient.hasAccount,
      qualities: [128, 320, 740],
      // 上游接入方式：inprocess（内置内核）| http（外部进程）
      mode: hostClient.mode,
    },
    // 代理网易云 CDN 时需要
    headers: { 'User-Agent': 'Mozilla/5.0', Referer: 'https://music.163.com/' },

    ...base,
    withSession,
  };
}

module.exports = { createNeteaseProvider, toTrack, LEVEL_BY_BR };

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

const crypto = require('node:crypto');

const { TtlCache } = require('../../core/cache');
const { AppError, buildRisk } = require('../../core/errors');
const { guessExt, isSyncedLrc, isYrc } = require('../../core/text');
const { NeteaseClient, cookiesToString, sanitizeNeteaseCookie, mergeCookies } = require('./client');

/** 前端 br → 网易云音质档位 */
const LEVEL_BY_BR = { 128: 'standard', 192: 'higher', 320: 'exhigh', 740: 'lossless', 999: 'hires' };

/**
 * 网易云登录类业务码 → 对 App 有意义的状态码与文案。
 *
 * 上游把「验证码错误」也放在 body.code 里返回（HTTP 200），
 * 若按通用错误当 502 透传，App 只能提示「服务不可用」。
 */
const AUTH_CODE_HINT = {
  // 400 是网易云短信/登录接口的通用业务错误码（单日次数超限、间隔过短、格式错误、临时风控等都可能返回 400），
  // 必须优先透出上游真实的 message/msg，只有上游未给明确说明时才兜底提示「手机号或参数不正确」。
  400: { status: 400, message: '手机号或参数不正确', preferUpstream: true },
  405: { status: 429, message: '发送验证码间隔过短，请稍后再试', preferUpstream: true },
  406: { status: 429, message: '操作过于频繁，请稍后再试', preferUpstream: true },
  301: { status: 401, message: '登录态已失效，请重新登录' },
  // 410：号码本身有效、验证码也校验通过，但该号码没有网易云账号。
  // 用 404 而不是 410，App 可据此直接把用户导向注册页。
  410: { status: 404, message: '该手机号尚未注册网易云音乐，请先在网易云 App 注册后再登录' },
  502: { status: 401, message: '手机号或密码不正确' },
  503: { status: 400, message: '验证码错误，请重新输入' },
  501: { status: 401, message: '该账号不存在或未绑定邮箱，请确认登录方式' },
  509: { status: 429, message: '操作过于频繁，请稍后再试' },
  // 风控两档：10004 设备环境可疑（新账号首次登录常见），-460/-462 出口 IP 或行为风控。
  // 这些都不是参数问题，重试同一请求只会持续失败，必须引导换环境或安全验证。
  // 注意：10004 只在**验证码正确**之后才会出现（网易云先验码再判风控）；
  // 验证码错误时上游直接返回 503，不会走到这一步。
  10004: { status: 403, message: '该账号登录存在安全风险（新注册账号首次在非官方设备登录常见），请改用网易云 App 内登录，或更换网络后重试' },
  '-460': { status: 429, message: '网易云检测到当前网络环境存在风险，请更换网络（切换蜂窝/WiFi）或稍后再试' },
  '-462': { status: 403, message: '网易云触发安全验证，请稍后重试或改用网易云 App 登录', preferUpstream: true },
};

/**
 * 把上游登录业务码翻译成 App 可消费的 AppError。
 *
 * 未收录的码返回 null，由调用方决定原样抛出还是加前缀。抽成纯函数是为了
 * 让 sendCode / loginCellphone 共用同一份映射，也便于单测覆盖。
 *
 * @param {{code?: number|string}} err 已由 client 层包装的错误
 * @returns {AppError|null}
 */
function toAuthError(err) {
  const code = Number(err && err.code);
  const hint = AUTH_CODE_HINT[code];
  if (!hint) return null;

  // 风控类错误是可恢复的：上游给了 redirectUrl，就把它做成可执行的风险处置，
  // 客户端在 WebView 里完成验证后重试即可，不需要用户自己去找入口。
  const upstream = err && err.meta && err.meta.upstream;
  const risk = buildRisk(upstream);
  if (risk) {
    return new AppError(risk.hint, hint.status, { code, risk });
  }
  if (hint.preferUpstream) {
    const rawMsg = String(upstream?.message || upstream?.msg || '').trim();
    if (rawMsg && !/^(bad request|error|\d+)$/i.test(rawMsg)) {
      return new AppError(rawMsg, hint.status, { code });
    }
  }
  return new AppError(hint.message, hint.status, { code });
}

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
    hasHQ: Boolean(song.h || song.sq || song.hr),
    hasSQ: Boolean(song.sq || song.hr),
    payType: mapPayType(song.fee),
    privilege: Number(song.privilege?.pl) || 0,
    native: song,
  };
}

function createNeteaseProvider({ config, trackIndex }) {
  const stateless = config.netease.stateless !== false;

  // 与账号无关的缓存跨会话共享；urlCache 按 sessionScope 严格分桶防串链
  const shared = {
    search: new TtlCache(config.caches.searchTtlMs, config.caches.maxEntries),
    lyric: new TtlCache(config.caches.lyricTtlMs, config.caches.maxEntries),
    url: new TtlCache(config.caches.urlTtlMs, config.caches.maxEntries),
  };

  /**
   * 用指定客户端装配一套能力。
   * @param {NeteaseClient} client
   * @param {string} cacheScope
   */
  function assemble(client, cacheScope) {
    const urlCache = shared.url;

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
      const cacheKey = `${cacheScope}|${track.uid}|${requestedBr}`;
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
      const rawType = String(item.type || '').trim().toLowerCase();
      const ext = /^[a-z0-9]{2,5}$/.test(rawType) ? rawType : guessExt(url, 'mp3');
      const result = {
        uid: track.uid,
        url,
        backupUrl: '',
        br: Math.round((Number(item.br) || 128000) / 1000),
        size: Number(item.size) || 0,
        ext,
        trial: Boolean(freeTrial),
        ...(freeTrial
          ? {
              trialStartSec: Math.max(0, Math.round(Number(freeTrial.start) || 0)),
              trialSec: Math.max(0, Math.round(Number(freeTrial.end) - Number(freeTrial.start))) || 32,
            }
          : {}),
        cached: false,
      };
      urlCache.set(cacheKey, result);
      return result;
    }

    /** 按 uid（netease:<SONGID>）懒回源重建 Track（服务重启或索引过期后自动恢复） */
    async function fetchTrackByUid(uid) {
      const parts = String(uid || '').split(':');
      if (parts[0] !== 'netease' || !parts[1] || !/^\d+$/.test(parts[1])) {
        throw new AppError('无效的网易云曲目 UID', 400);
      }
      const songId = parts[1];
      const json = await client.get('/song/detail', { ids: songId });
      const song = Array.isArray(json?.songs) ? json.songs[0] : null;
      const track = toTrack(song);
      if (!track) throw new AppError('未找到对应的网易云曲目', 404);
      return track;
    }

    async function lyric(track) {
      const cached = shared.lyric.get(track.uid);
      if (cached) return { ...cached, cached: true };

      // 优先调新版 /lyric/new（同时返回 yrc 逐字 + lrc 逐行 + tlyric 翻译）；
      // 若外部 HTTP 代理未挂载 /lyric/new，则自动回退到 /lyric
      let json;
      try {
        json = await client.get('/lyric/new', { id: track.sourceId });
      } catch {
        json = await client.get('/lyric', { id: track.sourceId });
      }

      const rawYrc = String(json?.yrc?.lyric || '').trim();
      const rawLrc = String(json?.lrc?.lyric || '').trim();
      const useYrc = isYrc(rawYrc);
      if (!useYrc && !rawLrc) throw new AppError('该曲目暂无歌词', 404);

      const translatedLrc = String(json?.tlyric?.lyric || json?.ytlrc?.lyric || '').trim() || null;
      const result = {
        uid: track.uid,
        provider: 'netease',
        title: track.title,
        artist: track.artist,
        format: useYrc ? 'yrc' : 'lrc',
        synced: useYrc || isSyncedLrc(rawLrc),
        lrc: useYrc ? rawYrc : rawLrc,
        fallbackLrc: useYrc && rawLrc ? rawLrc : null,
        // 有翻译时一并返回，前端可选用
        translatedLrc,
        cached: false,
      };
      shared.lyric.set(track.uid, result);
      return result;
    }

    /**
     * 发送短信验证码。
     *
     * 上游参数名是 phone（不是 mobile），国家码默认 86；
     * 同一号码 60 秒内不可重发，单日有次数上限。
     */
    async function sendCode({ mobile, countrycode = '86' }) {
      const phone = String(mobile || '').replace(/[\s-]/g, '');
      if (!/^\d{6,15}$/.test(phone)) throw new AppError('手机号格式不正确', 400);

      // 先登记匿名设备：网易云按设备身份做风控，缺 deviceId 会直接拒绝
      const deviceCookie = await client.cookieWithDevice();
      const body = await client.get('/captcha/sent', {
        phone,
        ctcode: String(countrycode),
        timestamp: Date.now(),
      }, { cookie: deviceCookie, ip: client.freshCallIp() }).catch((err) => {
        const up = err?.meta?.upstream;
        console.warn('[netease/auth] sendCode failed:', {
          code: err?.code ?? null,
          upstreamMsg: up?.message || up?.msg || err?.message || '',
          hasRisk: Boolean(up?.redirectUrl || up?.redirect_url),
        });
        const mapped = toAuthError(err);
        if (mapped) {
          throw new AppError(`验证码发送失败：${mapped.message}`, mapped.status, {
            code: Number(err.code),
            ...(mapped.risk ? { risk: mapped.risk } : {}),
          });
        }
        throw err;
      });
      if (Number(body?.code) !== 200) {
        throw new AppError(`验证码发送失败（code ${body?.code}）`, 502, { code: body?.code ?? null });
      }
      return {
        ok: true,
        // 支持国际号码，长度不定：保留前 3 后 2
        mobile: phone.replace(/^(\d{3})\d*(\d{2})$/, '$1****$2'),
        expireSec: 300,
        resendAfterSec: 60,
      };
    }

    /**
     * 手机号 + 验证码登录。
     *
     * 与扫码登录产出同构的 cookie 串；服务端只在有状态部署时落盘。
     * 上游 code 非 200 时通常是验证码错误（503）或需要人机验证。
     *
     * @param {{mobile: string, code: string, countrycode?: string}} params
     */
    async function loginCellphone({ mobile, code, countrycode = '86' } = {}) {
      const phone = String(mobile || '').replace(/[\s-]/g, '');
      if (!/^\d{6,15}$/.test(phone)) throw new AppError('手机号格式不正确', 400);
      const captcha = String(code || '').trim();
      if (!/^\d{4,8}$/.test(captcha)) throw new AppError('验证码格式不正确', 400);

      // 同上：登录请求必须携带已登记的设备身份，否则上游返回 10004
      const deviceCookie = await client.cookieWithDevice();
      const resp = await client
        .request('/login/cellphone', {
          phone,
          captcha,
          countrycode: String(countrycode),
          timestamp: Date.now(),
        }, { cookie: deviceCookie })
        .catch((err) => {
          const up = err?.meta?.upstream;
          console.warn('[netease/auth] loginCellphone failed:', {
            code: err?.code ?? null,
            upstreamMsg: up?.message || up?.msg || err?.message || '',
            hasRisk: Boolean(up?.redirectUrl || up?.redirect_url),
          });
          // 验证码错误 / 号码未注册等业务码在 client 层已抛成 AppError，这里换成对用户有意义的提示
          const mapped = toAuthError(err);
          if (mapped) throw mapped;
          throw err;
        });
      const body = resp.body || {};
      if (Number(body?.code) !== 200) {
        const reason = body?.message || body?.msg || `上游返回 code=${body?.code}`;
        throw new AppError(`手机号登录失败：${reason}`, 401, { code: body?.code ?? null });
      }

      // 优先用响应头里的 Set-Cookie；部分上游版本只把它拼进 body.cookie，统一清洗属性段
      const rawCookie = cookiesToString(resp.cookie) || String(body?.cookie || '').trim();
      const cookie = sanitizeNeteaseCookie(rawCookie) || rawCookie;
      if (!cookie) throw new AppError('手机号登录失败：上游未返回 cookie', 502);

      const profile = body?.profile || body?.account || {};
      const account = {
        cookie,
        userId: profile.userId || body?.account?.id || null,
        nickname: profile.nickname || null,
      };
      if (!stateless) client.saveAccount(account);

      return {
        status: 4,
        account: true,
        userid: account.userId,
        nickname: account.nickname,
        cookie,
      };
    }

    /**
     * 密码登录（网页通道）。
     *
     * 为什么要单独开一条：`/login/cellphone` 无论走验证码还是密码，都会先过
     * 网易云的账号风控（10004 安全风险），而 `/api/w/login` 走网页登录链路，
     * 实测不触发这套风控——只有账号或密码错误（502）才失败。
     *
     * @param {{ username: string, password: string }} params
     *        username 可为邮箱或手机号（网页登录页两种都支持）
     */
    async function loginPassword({ username, password } = {}) {
      const name = String(username || '').trim();
      const pwd = String(password || '');
      if (!name) throw new AppError('请输入网易云邮箱账号', 400);
      if (pwd.length < 6) throw new AppError('密码长度不足', 400);

      const deviceCookie = await client.cookieWithDevice();
      const resp = await client
        .request('/login', {
          email: name,
          password: pwd,
          timestamp: Date.now(),
        }, { cookie: deviceCookie })
        .catch((err) => {
          const mapped = toAuthError(err);
          if (mapped) throw mapped;
          throw err;
        });

      const body = resp.body || {};
      if (Number(body?.code) !== 200) {
        const reason = body?.message || body?.msg || `上游返回 code=${body?.code}`;
        throw new AppError(`账号密码登录失败：${reason}`, 401, { code: body?.code ?? null });
      }

      const rawCookie = cookiesToString(resp.cookie) || String(body?.cookie || '').trim();
      const cookie = sanitizeNeteaseCookie(rawCookie) || rawCookie;
      if (!cookie) throw new AppError('账号密码登录失败：上游未返回 cookie', 502);

      const profile = body?.profile || body?.account || {};
      const account = {
        cookie,
        userId: profile.userId || body?.account?.id || null,
        nickname: profile.nickname || null,
      };
      if (!stateless) client.saveAccount(account);

      return {
        status: 4,
        account: true,
        userid: account.userId,
        nickname: account.nickname,
        cookie,
      };
    }

    /**
     * 二维码登录：生成（携带已登记匿名设备身份 + os=pc，与上游 type=3 桌面端扫码对齐）。
     */
    async function qr() {
      const deviceCookie = await client.cookieWithDevice();
      const qrCookie = mergeCookies(deviceCookie, 'os=pc');
      const keyResp = await client.get('/login/qr/key', { timestamp: Date.now() }, { cookie: qrCookie });
      const key = keyResp?.data?.unikey;
      if (!key) throw new AppError('网易云二维码生成失败', 502);
      const createResp = await client.get('/login/qr/create', {
        key,
        qrimg: 'true',
        timestamp: Date.now(),
      });
      const qrImg = createResp?.data?.qrimg || '';
      const qrUrl = createResp?.data?.qrurl || `https://music.163.com/login?codekey=${key}`;
      if (!qrImg) throw new AppError('网易云二维码图片获取失败', 502);
      return { key, qrImg, qrUrl, expireSec: 180 };
    }

    /**
     * 二维码轮询（800 过期 / 801 待扫 / 802 已扫待确认 / 803 成功）。
     * 成功时把包含 MUSIC_U 的完整清洗 Cookie 串返回给客户端保存；服务端不持有。
     */
    async function check(key) {
      if (!key) throw new AppError('缺少二维码 key', 400);
      const deviceCookie = await client.cookieWithDevice();
      const qrCookie = mergeCookies(deviceCookie, 'os=pc');
      // 800/801/802/803 是登录轮询的正常状态码，不能当错误抛出
      let rawResp;
      try {
        rawResp = await client.request(
          '/login/qr/check',
          { key, timestamp: Date.now() },
          { allowCodes: [800, 801, 802, 803], cookie: qrCookie }
        );
      } catch (err) {
        // 上游 vendor login_qr_check.js catch 块引用了块级未定义变量 result.cookie，
        // 上游被拒时会抛出 ReferenceError: result is not defined，翻译为可理解提示。
        if (/result is not defined/i.test(String(err?.message || ''))) {
          console.warn('[netease/auth] qr check upstream rejected (vendor catch ReferenceError)');
          throw new AppError('网易云扫码状态查询被上游拒绝，请刷新二维码或稍后重试', 502, {
            code: 'NETEASE_QR_CHECK_REJECTED',
          });
        }
        throw err;
      }

      const resp = rawResp?.body || {};
      const code = Number(resp?.code);
      if (code === 803) {
        // 同时合并 Set-Cookie 响应头与 body.cookie，避免任一路径丢失 MUSIC_U / __csrf
        const fromHeader = cookiesToString(rawResp?.cookie);
        const fromBody = String(resp?.cookie || '').trim();
        const cookie = mergeCookies(fromBody, fromHeader) || sanitizeNeteaseCookie(fromBody) || fromBody;
        if (!cookie || !/(?:^|;\s*)MUSIC_U=[^;]+/.test(cookie)) {
          console.warn('[netease/auth] qr 803 missing MUSIC_U cookie');
          throw new AppError('扫码已确认但未获取到有效登录凭证（缺少 MUSIC_U），请刷新二维码重试', 502, {
            code: 803,
          });
        }

        let userId = resp?.account?.userId || null;
        let nickname = resp?.nickname || null;
        // 用临时客户端补昵称，避免把用户 cookie 写进宿主会话
        try {
          const probe = new NeteaseClient(config, { raw: cookie });
          const info = await probe.get('/login/status', { timestamp: Date.now() });
          const profile = info?.data?.profile || info?.profile || {};
          userId = profile.userId || userId;
          nickname = profile.nickname || nickname;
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
      // 映射成统一状态：0 过期 / 1 待扫码 / 2 待确认
      const mapped = code === 800 ? 0 : code === 802 ? 2 : 1;
      const out = { status: mapped, account: false };
      if (mapped === 2 && resp?.nickname) out.nickname = String(resp.nickname);
      if (mapped === 2 && resp?.avatarUrl) out.avatarUrl = String(resp.avatarUrl);
      return out;
    }

    function logout() {
      client.clearAccount();
      return { ok: true, account: false };
    }

    async function verify({ uid, br } = {}) {
      const result = {
        account: client.hasAccount,
        userid: client.publicAccount.userid,
        nickname: client.publicAccount.nickname,
        vip: null,
        vipError: null,
        probe: null,
      };
      if (!client.hasAccount) return { ...result, hint: '尚未登录网易云账号' };
      try {
        // 301 = 未登录，按正常状态码接住，用来判定登录态是否已失效
        const info = await client.get('/login/status', { timestamp: Date.now() }, { allowCodes: [301] });
        const profile = info?.data?.profile || info?.profile || null;
        const accountInfo = info?.data?.account || info?.account || null;
        if (!profile) {
          result.account = false;
          result.expired = true;
          result.hint = '网易云登录态已失效（cookie 无效或过期），请重新扫码登录';
          return result;
        }
        result.userid = profile.userId || accountInfo?.id || result.userid;
        result.nickname = profile.nickname || result.nickname;
        const vip = profile.vipType != null ? Number(profile.vipType) : Number(accountInfo?.vipType || 0);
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
      fetchTrackByUid,
      resolveAudio,
      lyric,
      auth: { status: () => client.publicAccount, sendCode, loginCellphone, loginPassword, qr, check, logout, verify },
    };
  }

  // 宿主客户端：无状态模式下既不读磁盘也不允许落盘
  const hostClient = new NeteaseClient(config, { loadFromDisk: !stateless, persist: !stateless });
  const base = assemble(hostClient, 'host');

  /** 按客户端 cookie 生成能力视图（按指纹隔离取链缓存，命中预热且不串链） */
  function withSession(cookieRaw) {
    const client =
      cookieRaw instanceof NeteaseClient ? cookieRaw : NeteaseClient.fromCookie(config, cookieRaw);
    const scopeKey = `s:${crypto.createHash('md5').update(client.cookie).digest('hex').slice(0, 16)}`;
    return assemble(client, scopeKey);
  }

  return {
    id: 'netease',
    label: '网易云音乐',
    enabled: config.netease.enabled,
    capabilities: {
      login: true,
      loginModes: ['qr', 'cellphone', 'password'],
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

module.exports = { createNeteaseProvider, toTrack, toAuthError, LEVEL_BY_BR };

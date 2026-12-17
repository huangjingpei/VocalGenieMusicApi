'use strict';

/**
 * 音乐服务 SDK —— 公开入口（门面）。
 *
 * 这是唯一被宿主（web / CLI / App 后端 / 其他进程）require 的文件。
 * 宿主不需要知道 provider、service、vendor 的内部结构，只面对这一份契约。
 *
 *   const { createMusicSdk } = require('./sdk');
 *   const sdk = createMusicSdk();
 *   await sdk.search({ keywords: '晴天', source: 'all' });
 *
 * 能力清单（这五条是产品流程的底座，缺一不可）：
 *   登录   loginQr / loginCheck / sendCode / loginCellphone / loginPassword / vipStatus
 *          扫码 / 手机验证码 / 账号密码 → 拿 cookie → 校验会员
 *   搜索   search / resolveMany                 聚合检索、批量预热
 *   歌词   lyric                                 LRC 已解析成结构化行
 *   试听   resolve（trial 标记 + 同名替代）        付费曲目 60s 片段兜底
 *   下载   resolve 返回的 filename/headers/url   同一份取链结果直接落盘
 *
 * 设计要点：
 *   - 零 Express / 零 HTTP 依赖，可被任何运行时直接调用
 *   - 所有实现通过 Provider 契约 + 服务体系装配，宿主只做 I/O 适配
 *   - 门面只暴露语义化方法，宿主不接触 trackIndex / registry / vendor
 */

const fs = require('node:fs');
const path = require('node:path');

const APP_VERSION = (() => {
  try {
    return require('../package.json').version || '0.0.0';
  } catch {
    return '0.0.0';
  }
})();

const defaultConfig = require('./config');
const { TrackIndex } = require('./core/track-index');
const { ProviderRegistry } = require('./providers/registry');
const { createKugouProvider } = require('./providers/kugou/provider');
const { createNeteaseProvider } = require('./providers/netease/provider');
const { createOnlineSource } = require('./services/online-source');
const { createSearchService } = require('./services/search-service');
const { createRanker } = require('./services/ranking');
const { createResolver } = require('./services/resolver');
const { AppError } = require('./core/errors');
const { coverUrl, parseLrc, parseKrc, parseYrc, isKrc, isYrc } = require('./core/text');
const { withContext } = require('./providers/registry');

/**
 * 装配一个音乐服务实例。
 *
 * @param {{config?: object}} [options] 允许注入自定义配置（测试 / 多实例）
 */
function createMusicSdk(options = {}) {
  const config = options.config || defaultConfig;

  // ---- 基础设施 ----
  const trackIndex = new TrackIndex(config.library.maxTracks);
  const registry = new ProviderRegistry();

  // ---- 注册音源（策略实现，唯一知道有哪些 provider 的地方）----
  registry.register(createKugouProvider({ config, trackIndex }));
  if (config.netease.enabled) {
    registry.register(createNeteaseProvider({ config, trackIndex }));
  }

  /**
   * 获取曲目：优先命中内存索引，未命中（如服务重启/跨会话传 uid）则按 uid 前缀懒回源重建并回填索引。
   * @param {string} uid
   * @param {object} [ctx]
   */
  async function ensureTrack(uid, ctx) {
    const cleanUid = String(uid || '').trim();
    if (!cleanUid) throw new AppError('缺少曲目 uid', 400);
    const hit = trackIndex.get(cleanUid);
    if (hit) return hit;

    const base = registry.forUid(cleanUid);
    if (base && typeof base.fetchTrackByUid === 'function') {
      const provider = withContext(base, ctx);
      const hydrated = await provider.fetchTrackByUid(cleanUid);
      if (hydrated && hydrated.uid) {
        trackIndex.remember([hydrated]);
        return hydrated;
      }
    }
    return trackIndex.require(cleanUid);
  }

  // ---- 服务编排 ----
  const onlineSource = createOnlineSource({ config });
  const ranker = createRanker({ config });
  const searchService = createSearchService({ registry, trackIndex, ranker });
  const resolver = createResolver({ registry, trackIndex, ensureTrack });

  // ---------------- 语义化 API ----------------

  /**
   * 聚合搜索。
   * @param {object} params
   * @param {{cookies?: Record<string,string>, cookie?: string}} [ctx] 客户端携带的登录态
   */
  function search(params, ctx) {
    return searchService.search(params, ctx);
  }

  /**
   * 统一取链 —— 试听与下载共用同一个入口。
   *
   * 返回里已经包含终端需要的全部信息：
   *   url       直链（可直接给播放器，也可直接落盘）
   *   trial     是否只是试听片段
   *   filename  保存文件名（试听会带「（试听60秒）」）
   *   headers   直连 CDN 需要带的 Referer / UA
   *
   * @param {string} uid
   * @param {number} br
   * @param {{cookies?: Record<string,string>, cookie?: string}} [ctx]
   */
  function resolve(uid, br, ctx) {
    return resolver.resolve(uid, br, ctx);
  }

  /**
   * 批量取链：进入列表页时预热，点击即播。
   * 单曲失败不影响其他曲目，错误收集在 errors 里返回。
   * 结果按入参 uids 顺序排列，客户端可按下标直接对齐列表项。
   *
   * @param {string[]} uids
   * @param {number} br
   * @param {{cookies?: Record<string,string>, cookie?: string, concurrency?: number}} [ctx]
   */
  async function resolveMany(uids, br, ctx) {
    const list = [...new Set((uids || []).filter(Boolean))].slice(0, 50);
    const order = new Map(list.map((uid, i) => [uid, i]));
    const limit = Math.max(1, Math.min(8, Number(ctx?.concurrency) || 4));
    const items = [];
    const errors = [];

    let cursor = 0;
    async function worker() {
      for (;;) {
        const i = cursor;
        cursor += 1;
        if (i >= list.length) return;
        const uid = list[i];
        try {
          items.push({ uid, ...(await resolve(uid, br, ctx)) });
        } catch (err) {
          errors.push({ uid, error: err.message, code: err.code ?? null });
        }
      }
    }

    await Promise.all(Array.from({ length: Math.min(limit, list.length) }, worker));
    items.sort((a, b) => order.get(a.uid) - order.get(b.uid));
    errors.sort((a, b) => order.get(a.uid) - order.get(b.uid));
    return { br, items, errors, requested: list.length, ok: items.length };
  }

  /** 按 uid 取歌词（自动路由到所属音源，索引过期时自动回源重建，LRC 已解析成结构化行） */
  async function lyric(uid, ctx) {
    const track = await ensureTrack(uid, ctx);
    const base = registry.forTrack(track);
    if (!base || typeof base.lyric !== 'function') {
      throw new AppError('该音源暂不提供歌词', 503);
    }
    const provider = withContext(base, ctx);
    const raw = await provider.lyric(track);

    // 统一在这里把歌词解析成结构化行，客户端不必各自写正则：
    // - 逐字 KRC（酷狗）：parseKrc 产出带 words 的行 + 标准增强型 LRC（enhancedLrc）
    // - 逐字 YRC（网易云）：parseYrc 产出带 words 的行 + 标准增强型 LRC（enhancedLrc）
    // - 逐行 LRC（兜底）：parseLrc 产出 {t, text} 行
    // 两者对外统一为 lines[]，逐字歌词额外带 words:[{char,t,dur}] 与 enhancedLrc；
    // lrc 保持干净逐行版，确保老版本客户端/播放器绝不把 <mm:ss.xx> 当正文显示。
    const useKrc = raw?.format === 'krc' && isKrc(raw?.lrc);
    const useYrc = !useKrc && raw?.format === 'yrc' && isYrc(raw?.lrc);
    let parsed = raw?.lrc
      ? (useKrc ? parseKrc(raw.lrc) : (useYrc ? parseYrc(raw.lrc) : parseLrc(raw.lrc)))
      : { synced: false, meta: {}, lines: [], plain: '', lrc: '' };

    // 极端情况下上游声明的逐字文件结构异常导致空行，自动回退逐行 LRC
    let resolvedFormat = useKrc ? 'krc' : (useYrc ? 'yrc' : 'lrc');
    if ((!parsed.lines || !parsed.lines.length) && raw?.fallbackLrc) {
      parsed = parseLrc(raw.fallbackLrc);
      resolvedFormat = 'lrc';
    }

    const hasWords = parsed.lines.some((l) => Array.isArray(l.words) && l.words.length > 0);
    if (!hasWords) resolvedFormat = 'lrc';

    const translated = raw?.translatedLrc ? parseLrc(raw.translatedLrc) : null;
    const { fallbackLrc: _ignoredFallback, ...publicRaw } = raw || {};

    return {
      uid,
      provider: track.provider,
      ...publicRaw,
      // 对外标注实际格式：'krc'（酷狗逐字）| 'yrc'（网易云逐字）| 'lrc'（逐行兜底）
      format: resolvedFormat,
      // 是否具备逐字时间轴（客户端判断逐字渲染的统一开关）
      wordSynced: hasWords,
      // 逐字原文（仅 KRC / YRC）：保留给需要自行解析的客户端
      krc: resolvedFormat === 'krc' ? parsed.krc : null,
      yrc: resolvedFormat === 'yrc' ? parsed.yrc : null,
      // lrc 保持清洗后的逐行版本：兼容旧版播放器与老 App 试听页，不会泄露元信息或 <mm:ss.xx> 标签
      lrc: parsed.lrc,
      // 标准增强型 LRC（[mm:ss.xx]<mm:ss.xx>字...<end_ts>），供原生演唱页/C++ 引擎直接逐字渲染；非逐字时为 null
      enhancedLrc: hasWords ? parsed.enhancedLrc : null,
      // synced 以解析结果为准（原字段只看正则，会把只有元信息的文件误判为同步）
      synced: parsed.synced,
      meta: parsed.meta,
      lines: parsed.lines,
      plain: parsed.plain,
      translatedLines: translated ? translated.lines : null,
      // 翻译歌词同样给一份干净 LRC，保持两个字段口径一致
      translatedLrc: translated ? translated.lrc : null,
    };
  }

  /** 按 uid 查曲目，不存在返回 null（非抛错场景，如封面代理） */
  function findTrack(uid) {
    return trackIndex.get(uid) || null;
  }

  /** 音源清单（含能力声明，客户端据此决定展示哪些入口） */
  function sources() {
    return registry.describe();
  }

  /** 取指定音源实现（宿主打印设备指纹等诊断信息时用） */
  function providerOf(id) {
    return registry.get(id);
  }

  // ---------------- 登录（无状态：登录态归客户端所有） ----------------

  /**
   * 取扫码二维码（不创建任何服务端会话）。
   * @param {string} [id] 音源 id，不传取第一个支持登录的
   */
  function loginQr(id) {
    return authProvider(id).auth.qr();
  }

  /**
   * 发送短信验证码（手机号登录的第一步）。
   * @param {string} mobile 手机号
   * @param {string} [id] 音源 id，不传取第一个支持登录的
   */
  function sendCode(mobile, id) {
    const provider = authProvider(id);
    if (typeof provider.auth.sendCode !== 'function') {
      throw new AppError('该音源不支持验证码登录', 503);
    }
    return provider.auth.sendCode({ mobile });
  }

  /**
   * 手机号 + 验证码登录，返回与扫码登录同构的结果（cookie 交给客户端保存）。
   *
   * @param {{mobile: string, code: string, userid?: string|number, source?: string}} params
   */
  async function loginCellphone({ mobile, code, userid, source } = {}) {
    const provider = authProvider(source);
    if (typeof provider.auth.loginCellphone !== 'function') {
      throw new AppError('该音源不支持手机号登录', 503);
    }
    const result = await provider.auth.loginCellphone({ mobile, code, userid });
    // 与 loginCheck 同一兜底：确保一定有可交给客户端的 cookie 串
    if (result.account && !result.cookie && provider.session?.exportCookie) {
      return { ...result, cookie: provider.session.exportCookie() };
    }
    if (result.account && !result.cookie && provider.client?.exportCookie) {
      return { ...result, cookie: provider.client.exportCookie() };
    }
    return result;
  }

  /**
   * 账号密码登录（目前仅网易云网页通道）。
   *
   * 与 loginCellphone 的差别不是参数，而是**上游链路**：验证码登录走
   * `/login/cellphone`，会被网易云的账号风控（10004）拦；密码登录走
   * `/api/w/login`，实测不触发该风控，适合「App 在线导致并发登录被判定
   * 有风险」的场景。
   *
   * @param {{ username: string, password: string, source?: string }} params
   */
  async function loginPassword({ username, password, source } = {}) {
    const provider = authProvider(source);
    if (typeof provider.auth.loginPassword !== 'function') {
      throw new AppError('该音源不支持账号密码登录', 503);
    }
    const result = await provider.auth.loginPassword({ username, password });
    if (result.account && !result.cookie && provider.client?.exportCookie) {
      return { ...result, cookie: provider.client.exportCookie() };
    }
    return result;
  }

  /**
   * 轮询扫码结果。status=4 时返回可直接交给客户端保存的 cookie 串。
   * 服务端不落盘 —— 登录态归客户端所有。
   * @param {string} key
   * @param {string} [id]
   */
  async function loginCheck(key, id) {
    const provider = authProvider(id);
    const result = await provider.auth.check(key);
    if (Number(result.status) === 4 && !result.cookie && provider.session?.exportCookie) {
      return { ...result, cookie: provider.session.exportCookie() };
    }
    return result;
  }

  /**
   * 用客户端带来的 cookie 查会员状态，并可用指定曲目做一次真实取链探测。
   * @param {{cookie?: string, uid?: string, br?: number, source?: string}} params
   */
  function vipStatus({ cookie, uid, br, source } = {}) {
    if (!cookie) throw new AppError('缺少登录态 cookie，无法查询会员', 401);
    const provider = authProvider(source);
    if (typeof provider.auth.verify !== 'function') {
      throw new AppError('该音源不支持会员查询', 503);
    }
    return withContext(provider, { cookie }).auth.verify({ uid, br });
  }

  /** 取支持账号登录的音源（不传则取第一个支持的） */
  function authProvider(id) {
    const provider = id ? registry.get(id) : registry.list().find((p) => p.capabilities?.login);
    if (!provider || !provider.auth) throw new AppError('该音源不支持账号登录', 503);
    return provider;
  }

  // ---------------- 第三方完整音源（付费曲目兜底） ----------------

  /**
   * 按曲目检索第三方候选音源。
   * @param {string} uid
   */
  async function onlineSearch(uid, ctx) {
    const track = await ensureTrack(uid, ctx);
    const items = await onlineSource.searchSources(track);
    return { uid, title: track.title, artist: track.artist, sources: items };
  }

  /**
   * 落地第三方音源并返回播放/下载所需信息。
   * 宿主只需要把它给的文件路径喂给静态流式响应即可。
   *
   * @param {string} bvid
   * @param {string} [uid] 用于生成中文文件名，可省略
   * @returns {Promise<{bvid: string, file: string, ext: string, size: number, filename: string}>}
   */
  async function onlinePrepare(bvid, uid) {
    const file = await onlineSource.ensureFile(bvid);
    const ext = path.extname(file).slice(1) || 'mp3';
    const track = uid ? trackIndex.get(uid) : null;
    const audio = { ext, trial: false };
    return {
      bvid,
      file,
      ext,
      size: fs.statSync(file).size,
      filename: track ? filenameFor(track, audio) : `${bvid}.${ext}`,
    };
  }

  /** 与 resolver 内部保持同一套命名规则 */
  function filenameFor(track, audio) {
    return resolver.filenameOf(track, audio);
  }

  /** 服务状态快照（宿主健康检查直接转发） */
  function health() {
    const ne = registry.get('netease');
    let neteaseInfo = null;
    if (ne) {
      neteaseInfo = { mode: ne.capabilities?.mode };
      if (ne.capabilities?.mode === 'inprocess') {
        neteaseInfo.upstreamRoutes = neteaseCore()?.listRoutes?.().length ?? null;
      }
    }
    return {
      version: APP_VERSION,
      sources: registry.describe().map((s) => s.id),
      tracks: trackIndex.size,
      onlineCache: onlineSource.stats(),
      accounts: Object.fromEntries(registry.list().map((p) => [p.id, Boolean(p.auth?.status?.().account)])),
      netease: neteaseInfo,
    };
  }

  /** 网易云内置内核（仅 inprocess 模式可用），供宿主挂载上游全量接口 */
  function neteaseCore() {
    const ne = registry.get('netease');
    if (!ne || ne.capabilities?.mode !== 'inprocess') return null;
    return require('./providers/netease/core');
  }

  /** 启动时清理过期缓存 */
  function prune() {
    return onlineSource.prune();
  }

  return {
    version: APP_VERSION,
    config,
    // 业务能力
    search,
    resolve,
    resolveMany,
    lyric,
    loginQr,
    loginCheck,
    sendCode,
    loginCellphone,
    loginPassword,
    vipStatus,
    onlineSearch,
    onlinePrepare,
    // 辅助
    ensureTrack,
    findTrack,
    coverUrl,
    sources,
    providerOf,
    health,
    neteaseCore,
    prune,
  };
}

module.exports = { createMusicSdk, AppError, config: defaultConfig, APP_VERSION };

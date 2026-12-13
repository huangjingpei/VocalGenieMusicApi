'use strict';

/**
 * 音乐服务 SDK —— 公开入口（门面）。
 *
 * 这是唯一被宿主（web / CLI / 其他进程）require 的文件。
 * 宿主不需要知道 provider、service、vendor 的内部结构，只面对这一份契约。
 *
 *   const { createMusicSdk } = require('./sdk');
 *   const sdk = createMusicSdk();
 *   await sdk.search({ keywords: '晴天', source: 'all' });
 *
 * 设计要点：
 *   - 零 Express / 零 HTTP 依赖，可被任何运行时直接调用
 *   - 所有实现通过 Provider 契约 + 服务体系装配，宿主只做 I/O 适配
 *   - 门面暴露两类东西：语义化方法（search/resolve/lyric/login…）
 *     与资源引用（config/trackIndex/registry），后者供宿主做流式代理等深度集成
 */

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
const { createResolver } = require('./services/resolver');
const { AppError } = require('./core/errors');
const { coverUrl, parseLrc } = require('./core/text');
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

  // ---- 服务编排 ----
  const onlineSource = createOnlineSource({ config });
  const searchService = createSearchService({ registry, trackIndex });
  const resolver = createResolver({ registry, trackIndex });

  // ---------------- 语义化 API ----------------

  /**
   * 聚合搜索。
   * @param {object} params
   * @param {{cookie?: string}} [ctx] 客户端携带的登录态（无状态模式）
   */
  function search(params, ctx) {
    return searchService.search(params, ctx);
  }

  /**
   * 统一取链（含试听标记、同名免费替代版本）。
   * 带上 ctx.cookie 时，签名里的 userid 即真实会员，付费曲目可拿到完整音质。
   */
  function resolve(uid, br, ctx) {
    return resolver.resolve(uid, br, ctx);
  }

  /**
   * 批量取链：进入列表页时预热，点击即播。
   * 单曲失败不影响其他曲目，错误收集在 errors 里返回。
   *
   * @param {string[]} uids
   * @param {number} br
   * @param {{cookie?: string, concurrency?: number}} [ctx]
   */
  async function resolveMany(uids, br, ctx) {
    const list = [...new Set((uids || []).filter(Boolean))].slice(0, 50);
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
    return { br, items, errors, requested: list.length, ok: items.length };
  }

  /** 按 uid 取歌词（自动路由到所属音源） */
  async function lyric(uid, ctx) {
    const track = trackIndex.require(uid);
    const base = registry.forTrack(track);
    if (!base || typeof base.lyric !== 'function') {
      throw new AppError('该音源暂不提供歌词', 503);
    }
    const provider = withContext(base, ctx);
    const raw = await provider.lyric(track);

    // 统一在这里把 LRC 解析成结构化行，客户端不必各自写正则：
    // 上游 LRC 混着 [ti:] [ar:] [hash:] [offset:] 等元信息行，
    // 客户端若简单按行切会把它们当歌词显示。
    const parsed = raw?.lrc ? parseLrc(raw.lrc) : { synced: false, meta: {}, lines: [], plain: '' };
    const translated = raw?.translatedLrc ? parseLrc(raw.translatedLrc) : null;

    return {
      uid,
      ...raw,
      // synced 以解析结果为准（原字段只看正则，会把只有元信息的文件误判为同步）
      synced: parsed.synced,
      meta: parsed.meta,
      lines: parsed.lines,
      plain: parsed.plain,
      translatedLines: translated ? translated.lines : null,
    };
  }

  /** 按 uid 取曲目（宿主用于生成文件名等） */
  function getTrack(uid) {
    return trackIndex.require(uid);
  }

  /** 按 uid 查曲目，不存在返回 null（非抛错场景，如封面代理） */
  function findTrack(uid) {
    return trackIndex.get(uid) || null;
  }

  /** 音源清单 */
  function sources() {
    return registry.describe();
  }

  /** 取指定音源实现（宿主需要读 headers / capabilities 时用） */
  function providerOf(id) {
    return registry.get(id);
  }

  /**
   * 无状态扫码登录：取二维码（不创建任何服务端会话）。
   * @param {string} [id]
   */
  function loginQr(id) {
    return authProvider(id).auth.qr();
  }

  /**
   * 轮询扫码结果。成功时返回可直接交给客户端保存的 cookie 串。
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

  /** 第三方完整音源（B站）检索 */
  function searchOnlineSources(track) {
    return onlineSource.searchSources(track);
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
    // 资源引用：宿主做流式代理 / 深度集成时需要
    trackIndex,
    registry,
    searchService,
    resolver,
    onlineSource,
    // 语义化方法
    search,
    resolve,
    resolveMany,
    lyric,
    loginQr,
    loginCheck,
    vipStatus,
    getTrack,
    findTrack,
    coverUrl,
    sources,
    providerOf,
    authProvider,
    searchOnlineSources,
    health,
    neteaseCore,
    prune,
  };
}

module.exports = { createMusicSdk, AppError, config: defaultConfig, APP_VERSION };

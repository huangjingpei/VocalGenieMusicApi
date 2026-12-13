'use strict';

/**
 * 音源 Provider 注册表（策略模式）。
 *
 * 每个音源实现同一份契约，上层（路由 / 统一取链服务）只面向契约编程，
 * 新增音源时只需 register 一个新 provider，不改任何既有代码。
 *
 * Provider 契约：
 *   id           {string} 唯一标识，也会作为曲目 uid 前缀
 *   label        {string} 展示名
 *   enabled      {boolean}
 *   capabilities {object} 能力声明，供 UI 决定展示哪些入口
 *
 *   search({ keywords, page, limit })            → { total, items: Track[] }
 *   resolveAudio(track, br)                      → AudioSource
 *   lyric(track)                                 → { lrc, synced, title, artist }
 *   auth?({ ... })                               可选：登录/会员相关能力
 *   toTrack(raw)                                 可选：原始结构 → 统一曲目
 *
 * 统一曲目 Track：
 *   uid, provider, sourceId, title, artist, album, durationSec, cover, rawImage,
 *   payType, privilege, hasHQ, hasSQ, native(原样保留的原始字段)
 *
 * 统一取链 AudioSource：
 *   url, br, size, ext, trial?, trialSec?, alternatives?
 */
class ProviderRegistry {
  constructor() {
    this.providers = new Map();
  }

  /**
   * 注册一个音源实现。
   * @param {object} provider
   */
  register(provider) {
    if (!provider || !provider.id) throw new Error('provider 缺少 id');
    if (typeof provider.search !== 'function') throw new Error(`provider ${provider.id} 缺少 search`);
    if (typeof provider.resolveAudio !== 'function') {
      throw new Error(`provider ${provider.id} 缺少 resolveAudio`);
    }
    this.providers.set(provider.id, { enabled: true, capabilities: {}, ...provider });
    return this;
  }

  get(id) {
    return this.providers.get(id) || null;
  }

  /** 当前启用的音源列表 */
  list() {
    return [...this.providers.values()].filter((p) => p.enabled);
  }

  /** 简要清单，供 /api/sources 与前端选择器使用 */
  describe() {
    return this.list().map((p) => ({
      id: p.id,
      label: p.label,
      capabilities: p.capabilities || {},
    }));
  }

  /** 按曲目 uid 前缀（provider 段）定位实现 */
  forUid(uid) {
    const id = String(uid || '').split(':')[0];
    return this.get(id);
  }

  /** 按曲目对象定位实现 */
  forTrack(track) {
    return this.get(track?.provider) || this.forUid(track?.uid);
  }

  /**
   * 解析音源标识：'all' → 全部启用音源；未知标识 → 默认音源。
   * @param {string} [id]
   */
  resolveSelection(id) {
    if (id === 'all') return this.list();

    if (id) {
      const one = this.get(id);
      // 已知且启用：只走这一家
      if (one && one.enabled) return [one];
      // 未知标识：回退默认音源，避免把所有上游都打一遍
    }

    const all = this.list();
    const first = all.find((p) => p.capabilities?.default) || all[0];
    return first ? [first] : [];
  }
}

/**
 * 按请求上下文取 provider 视图。
 *
 * ctx 形态：`{ cookies: { kugou?: string, netease?: string } }`
 * —— 客户端按音源分别携带登录态，服务端不持有任何账号。
 *
 * provider 若支持无状态会话（有 withSession），返回绑定该会话的视图；
 * 否则原样返回，由 provider 决定忽略。
 *
 * @param {object} provider
 * @param {{cookies?: Record<string,string>, cookie?: string, provider?: string}} [ctx]
 */
function withContext(provider, ctx) {
  if (!provider || !ctx) return provider;

  const bag = ctx.cookies || {};
  let raw = bag[provider.id];

  // 兼容单值形态：调用方明确知道是哪个音源时可直接给 cookie
  if (!raw && ctx.cookie && (!ctx.provider || ctx.provider === provider.id)) {
    raw = ctx.cookie;
  }

  if (raw && typeof provider.withSession === 'function') {
    return provider.withSession(raw);
  }
  return provider;
}

module.exports = { ProviderRegistry, withContext };

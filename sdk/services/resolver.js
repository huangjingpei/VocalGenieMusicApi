'use strict';

/**
 * 统一取链服务。
 *
 * 职责边界：
 *  - 按曲目找到所属 Provider（策略分发）
 *  - 调用 Provider 取链
 *  - 若只拿到试听片段，补充「同名免费替代版本」（供前端一键切换）
 *
 * 上下文：`ctx.cookie` 是客户端带来的第三方登录态（无状态模式）。
 * 带上它取链，签名里的 userid 就是真实会员，上游会返回完整音质而不是试听。
 *
 * 注意：这里不关心具体是哪家音源，新增音源无需改动本文件。
 */

const { AppError } = require('../core/errors');
const { withContext } = require('../providers/registry');

function createResolver({ registry, trackIndex }) {
  /**
   * @param {string} uid 曲目 uid
   * @param {number} br 请求音质
   * @param {{cookie?: string}} [ctx]
   */
  async function resolve(uid, br, ctx) {
    const track = trackIndex.require(uid);
    const base = registry.forTrack(track);
    if (!base) throw new AppError('该曲目所属音源当前不可用', 503);

    const provider = withContext(base, ctx);
    const audio = await provider.resolveAudio(track, br);

    let alternatives = [];
    if (audio.trial && typeof provider.findFreeAlternatives === 'function') {
      try {
        alternatives = await provider.findFreeAlternatives(track);
        if (alternatives.length) trackIndex.remember(alternatives);
      } catch {
        alternatives = [];
      }
    }

    return {
      ...audio,
      provider: base.id,
      alternatives,
    };
  }

  return { resolve };
}

module.exports = { createResolver };

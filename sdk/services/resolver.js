'use strict';

/**
 * 统一取链服务（播放与下载的唯一入口）。
 *
 * 职责边界：
 *  - 按曲目找到所属 Provider（策略分发）
 *  - 调用 Provider 取链
 *  - 若只拿到试听片段，补充「同名免费替代版本」（供前端一键切换）
 *  - 补齐终端真正需要的东西：下载文件名、代理上游所需的请求头
 *
 * 为什么文件名放在这里而不是宿主：
 *   「试听 60 秒」这种命名规则是业务规则，属于服务；
 *   web 只是把它写进 Content-Disposition，CLI / App 也要用同一份。
 *
 * 上下文：`ctx.cookies` 是客户端带来的第三方登录态（无状态模式）。
 * 带上它取链，签名里的 userid 就是真实会员，上游会返回完整音质而不是试听。
 *
 * 注意：这里不关心具体是哪家音源，新增音源无需改动本文件。
 */

const { AppError } = require('../core/errors');
const { buildFilename } = require('../core/text');
const { withContext } = require('../providers/registry');

function createResolver({ registry, trackIndex, ensureTrack }) {
  /**
   * 生成保存/下载用的文件名（试听片段带时长标记）
   * @param {{title?: string, artist?: string}} track
   * @param {{trial?: boolean, trialSec?: number, ext?: string}} audio
   */
  function filenameOf(track, audio) {
    const title = audio.trial
      ? `${track.title}（试听${audio.trialSec || 60}秒）`
      : track.title;
    return buildFilename(track.artist, title, audio.ext);
  }

  /**
   * @param {string} uid 曲目 uid
   * @param {number} br 请求音质
   * @param {{cookies?: Record<string,string>, cookie?: string}} [ctx]
   */
  async function resolve(uid, br, ctx) {
    const track = ensureTrack ? await ensureTrack(uid, ctx) : trackIndex.require(uid);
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
      uid,
      provider: base.id,
      // 曲目展示信息：宿主/客户端不必再按 uid 反查
      title: track.title,
      artist: track.artist,
      cover: track.cover,
      filename: filenameOf(track, audio),
      // 直连 CDN 或服务端代理都要的防盗链头
      headers: base.headers || {},
      alternatives,
    };
  }

  return { resolve, filenameOf };
}

module.exports = { createResolver };

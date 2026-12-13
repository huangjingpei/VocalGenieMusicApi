'use strict';

/**
 * 登录态短令牌仓库（内存，不落盘）。
 *
 * 为什么需要它：
 *   播放器的 URL 塞不下几 KB 的 cookie（`react-native-track-player` 只能给字符串 URL，
 *   也加不了自定义 header）。所以客户端可以先把 cookie 换成一个短令牌，
 *   播放时只带这个令牌。
 *
 * 它不改变「服务端不持有账号」的约定：
 *   - 纯内存，进程重启即失效（客户端重换一次即可）
 *   - 只做 30 分钟转发缓存，不写磁盘、不写日志
 *   - 客户端永远保存的是完整 cookie，令牌只是可选的播放器便捷通道
 */

const crypto = require('node:crypto');

class LoginSessionStore {
  /**
   * @param {{ttlMs?: number, maxEntries?: number}} [options]
   */
  constructor({ ttlMs = 30 * 60_000, maxEntries = 500 } = {}) {
    this.ttlMs = ttlMs;
    this.maxEntries = maxEntries;
    this.map = new Map();
  }

  /**
   * 存入一组音源 cookie，返回短令牌。
   * @param {{kugou?: string, netease?: string}} cookies
   */
  put(cookies) {
    const token = crypto.randomBytes(18).toString('hex');
    this.map.delete(token);
    this.map.set(token, { cookies, expiresAt: Date.now() + this.ttlMs });
    while (this.map.size > this.maxEntries) {
      const oldest = this.map.keys().next().value;
      if (oldest === undefined) break;
      this.map.delete(oldest);
    }
    return token;
  }

  /** 取回 cookie；过期返回 null */
  get(token) {
    const hit = this.map.get(String(token || ''));
    if (!hit) return null;
    if (hit.expiresAt <= Date.now()) {
      this.map.delete(String(token));
      return null;
    }
    // 命中后续期，播放过程中不会突然失效
    hit.expiresAt = Date.now() + this.ttlMs;
    return hit.cookies;
  }

  drop(token) {
    return this.map.delete(String(token || ''));
  }

  get size() {
    return this.map.size;
  }
}

module.exports = { LoginSessionStore };

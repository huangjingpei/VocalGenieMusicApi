'use strict';

/**
 * LRU + TTL 缓存。
 *
 * 用于搜索 / 换链 / 歌词等上游结果缓存：命中后刷新 LRU 位置，
 * 超过容量淘汰最久未使用的条目。
 */
class TtlCache {
  /**
   * @param {number} ttlMs 条目有效期（毫秒）
   * @param {number} [maxEntries] 最大条目数
   */
  constructor(ttlMs, maxEntries = 500) {
    this.ttlMs = ttlMs;
    this.maxEntries = maxEntries;
    this.map = new Map();
  }

  get(key) {
    const hit = this.map.get(key);
    if (!hit) return undefined;
    if (hit.expiresAt <= Date.now()) {
      this.map.delete(key);
      return undefined;
    }
    // 命中后刷新 LRU 顺序
    this.map.delete(key);
    this.map.set(key, hit);
    return hit.value;
  }

  has(key) {
    return this.get(key) !== undefined;
  }

  set(key, value) {
    this.map.delete(key);
    this.map.set(key, { value, expiresAt: Date.now() + this.ttlMs });
    while (this.map.size > this.maxEntries) {
      const oldest = this.map.keys().next().value;
      if (oldest === undefined) break;
      this.map.delete(oldest);
    }
    return value;
  }

  delete(key) {
    return this.map.delete(key);
  }

  clear() {
    this.map.clear();
  }
}

module.exports = { TtlCache };

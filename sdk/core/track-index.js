'use strict';

const { AppError } = require('./errors');

/**
 * 曲目索引（内存 LRU）。
 *
 * 前端只拿到一个 uid，后续换链/歌词都靠它反查完整曲目信息。
 * 索引按插入顺序淘汰，容量可配置，避免长时间运行后内存膨胀。
 */
class TrackIndex {
  constructor(maxEntries = 2000) {
    this.maxEntries = maxEntries;
    this.map = new Map();
  }

  /**
   * 批量登记（搜索结果 / 替代版本 / 在线音源都可能调用）。
   * 已存在的 uid 会被刷新到队尾，避免热门曲目被过早淘汰。
   * @param {Array<{uid: string}>} tracks
   */
  remember(tracks) {
    for (const track of tracks || []) {
      if (!track || !track.uid) continue;
      this.map.delete(track.uid);
      this.map.set(track.uid, track);
      if (this.map.size > this.maxEntries) {
        const oldest = this.map.keys().next().value;
        if (oldest !== undefined) this.map.delete(oldest);
      }
    }
  }

  get(uid) {
    return this.map.get(uid);
  }

  require(uid, message = '曲目已过期，请重新搜索') {
    const track = this.map.get(uid);
    if (!track) {
      throw new AppError(message, 404, { code: 'TRACK_NOT_FOUND' });
    }
    return track;
  }

  get size() {
    return this.map.size;
  }
}

module.exports = { TrackIndex };

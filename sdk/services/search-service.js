'use strict';

/**
 * 搜索聚合服务。
 *
 * 单音源：直接转发。多音源（source=all）：并发请求后交错合并，
 * 保证首页结果的多样性，不出现某一源霸榜。
 */

const { AppError } = require('../core/errors');
const { withContext } = require('../providers/registry');

function createSearchService({ registry, trackIndex }) {
  /**
   * @param {{keywords: string, page?: number, limit?: number, source?: string}} params
   * @param {{cookie?: string}} [ctx] 客户端携带的登录态（无状态模式）
   */
  async function search({ keywords, page = 1, limit = 30, source }, ctx) {
    const keywordsTrim = String(keywords || '').trim();
    if (!keywordsTrim) {
      return { query: '', page, total: 0, items: [], sources: [], cached: false };
    }

    const providers = registry.resolveSelection(source).map((p) => withContext(p, ctx));
    if (!providers.length) throw new AppError('没有可用的音源', 503);

    // 单源：直接返回，保留其分页信息
    if (providers.length === 1) {
      const only = providers[0];
      const result = await only.search({ keywords: keywordsTrim, page, limit });
      trackIndex.remember(result.items);
      return { ...result, source: only.id, sources: [only.id] };
    }

    // 多源：并发后交错合并
    const settled = await Promise.allSettled(
      providers.map((p) => p.search({ keywords: keywordsTrim, page, limit }))
    );
    const buckets = settled
      .map((s, i) => ({ provider: providers[i], items: s.status === 'fulfilled' ? s.value.items || [] : [] }))
      .filter((b) => b.items.length);

    if (!buckets.length) {
      const firstError = settled.find((s) => s.status === 'rejected');
      throw new AppError(
        `所有音源均搜索失败${firstError ? '：' + firstError.reason?.message : ''}`,
        502
      );
    }

    const merged = [];
    const seen = new Set();
    const max = Math.max(...buckets.map((b) => b.items.length));
    for (let i = 0; i < max && merged.length < limit; i += 1) {
      for (const bucket of buckets) {
        if (merged.length >= limit) break;
        const item = bucket.items[i];
        if (!item || seen.has(item.uid)) continue;
        seen.add(item.uid);
        merged.push(item);
      }
    }

    trackIndex.remember(merged);
    return {
      query: keywordsTrim,
      page,
      total: settled.reduce((sum, s) => sum + (s.status === 'fulfilled' ? s.value.total || 0 : 0), 0),
      items: merged,
      sources: buckets.map((b) => b.provider.id),
      cached: false,
    };
  }

  return { search };
}

module.exports = { createSearchService };

'use strict';

/**
 * 搜索聚合服务。
 *
 * 单音源：直接转发。多音源（source=all）：并发请求后交错合并，
 * 保证首页结果的多样性，不出现某一源霸榜。
 *
 * 排序：合并后按 config.ranking 在聚合层统一重排（如付费曲目优先），
 * 只在本页结果内排序，不改变分页，也不增加上游请求。
 */

const { AppError } = require('../core/errors');
const { withContext } = require('../providers/registry');

function createSearchService({ registry, trackIndex, ranker }) {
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
      const items = ranker ? ranker.rank(result.items) : result.items;
      trackIndex.remember(items);
      return { ...result, items, source: only.id, sources: [only.id] };
    }

    // 多源：按每源配额并发拉取后交错合并，避免第 1 页截断丢弃后半批导致翻页跳歌
    const perProviderLimit = Math.max(1, Math.ceil(limit / providers.length));
    const settled = await Promise.allSettled(
      providers.map((p) => p.search({ keywords: keywordsTrim, page, limit: perProviderLimit }))
    );
    const fulfilledCount = settled.filter((s) => s.status === 'fulfilled').length;
    const buckets = settled
      .map((s, i) => ({ provider: providers[i], items: s.status === 'fulfilled' ? s.value.items || [] : [] }))
      .filter((b) => b.items.length);

    if (!buckets.length) {
      // 至少有一个音源正常返回空列表，说明确实无匹配曲目，不应误报 502 上游故障
      if (fulfilledCount > 0) {
        return {
          query: keywordsTrim,
          page,
          total: 0,
          items: [],
          sources: [],
          cached: false,
        };
      }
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

    const items = ranker ? ranker.rank(merged) : merged;
    trackIndex.remember(items);
    return {
      query: keywordsTrim,
      page,
      total: settled.reduce((sum, s) => sum + (s.status === 'fulfilled' ? s.value.total || 0 : 0), 0),
      items,
      sources: buckets.map((b) => b.provider.id),
      cached: false,
    };
  }

  return { search };
}

module.exports = { createSearchService };

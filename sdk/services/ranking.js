'use strict';

/**
 * 搜索结果排序（聚合层，纯本地、零额外请求）。
 *
 * 设计目标：
 *  - 只在「已拿到的这一页结果」内重排，不改变分页参数、不增加上游请求；
 *  - 策略可配置（见 config.ranking），当前实现 paid-first：付费/会员曲目优先；
 *  - 稳定排序：分数相同的曲目保持上游原始相对顺序，避免结果抖动。
 *
 * 未来扩展：新增策略只需在 scoreOf 里加分支 + 在 MODES 里登记，
 * 例如 popularity（网易云热度）/ comments（评论数，需额外请求）等。
 */

/** 支持的排序策略白名单 */
const MODES = new Set(['paid-first', 'none']);

/**
 * 计算单曲目的排序分，分值越高越靠前。
 *
 * paid-first：payType > 0（付费/会员曲目）得 1 分，免费得 0 分。
 * 说明：payType 由各家 provider 在 toTrack 时归一化——
 *   网易云 fee 0→0，其余→1；酷狗直接取 PayType。
 *
 * @param {object} item 统一 Track
 * @param {string} mode 策略名
 * @returns {number}
 */
function scoreOf(item, mode) {
  if (mode === 'paid-first') {
    return Number(item && item.payType) > 0 ? 1 : 0;
  }
  return 0;
}

/**
 * 创建排序器。
 * @param {{config: object}} deps
 */
function createRanker({ config }) {
  const cfg = (config && config.ranking) || {};
  const enabled = cfg.enabled !== false;
  const requestedMode = String(cfg.mode || 'paid-first');
  const mode = MODES.has(requestedMode) ? requestedMode : 'paid-first';
  const active = enabled && mode !== 'none';

  /**
   * 对本页结果重排。
   * @param {Array<object>} items
   * @returns {Array<object>} 新数组（不修改入参）；关闭策略时原样返回同一引用
   */
  function rank(items) {
    if (!active || !Array.isArray(items) || items.length < 2) return items;
    return items
      .map((item, i) => ({ item, i, score: scoreOf(item, mode) }))
      .sort((a, b) => b.score - a.score || a.i - b.i)
      .map((d) => d.item);
  }

  return { rank, mode, enabled: active };
}

module.exports = { createRanker, scoreOf, MODES };

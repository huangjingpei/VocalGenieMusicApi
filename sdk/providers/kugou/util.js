'use strict';

/** 酷狗模块内共享的小工具 */

/**
 * 上游 url 字段可能是字符串、字符串数组或空值，统一取第一个可用值。
 * @param {string|string[]|undefined|null} field
 */
function pickUrl(field) {
  if (Array.isArray(field)) return field.find((u) => typeof u === 'string' && u) || '';
  if (typeof field === 'string') return field;
  return '';
}

module.exports = { pickUrl };

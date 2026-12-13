'use strict';

/**
 * 统一错误类型（SDK 层，不感知 HTTP）。
 *
 * 约定：SDK 内部业务代码只抛 AppError，由宿主层（web/http/wrap.js）
 * 把错误映射成状态码与 JSON 响应，因此这里不含任何 req/res 概念。
 *
 * 错误只携带语义化字段：
 *   status  建议状态码（宿主可采信，也可改写）
 *   code    上游原始错误码（酷狗/网易云），便于排查
 *   expose  是否允许把 message 直接展示给终端用户
 */
class AppError extends Error {
  /**
   * @param {string} message 面向用户的错误文案
   * @param {number} [status] HTTP 状态码
   * @param {object} [options] { code, cause, expose }
   */
  constructor(message, status = 502, options = {}) {
    super(message);
    this.name = 'AppError';
    this.status = status;
    this.code = options.code ?? null;
    this.expose = options.expose !== false;
    if (options.cause) this.cause = options.cause;
  }
}

const errors = {
  badRequest: (msg) => new AppError(msg, 400),
  notFound: (msg) => new AppError(msg, 404),
  upstream: (msg, code) => new AppError(msg, 502, { code }),
  unavailable: (msg) => new AppError(msg, 503),
};

/** 从任意错误中提取可展示文案与上游错误码 */
function describeError(err) {
  const body = err && err.body;
  const message =
    (body && (body.errmsg || body.error_msg || body.message)) ||
    (err && err.message) ||
    '上游请求失败';
  const code = body ? (body.error_code ?? body.errcode) : null;
  return { message: String(message), code: code ?? null };
}

module.exports = { AppError, errors, describeError };

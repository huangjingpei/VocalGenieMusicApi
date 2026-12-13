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
 *   meta    结构化补充信息（上游原始字段摘录），宿主可按需下发
 *   risk    可执行的风险处置信息，见 buildRisk()
 *
 * `risk` 是「错误也能带上行动」的唯一例外，专门用于上游要求人机验证的
 * 场景：客户端拿到 verifyUrl 后在 WebView 内完成验证，再重试原请求即可。
 * 它不改变「SDK 不感知 HTTP」的约定——里面只有 URL 与枚举值。
 */
class AppError extends Error {
  /**
   * @param {string} message 面向用户的错误文案
   * @param {number} [status] HTTP 状态码
   * @param {object} [options] { code, cause, expose, meta, risk }
   */
  constructor(message, status = 502, options = {}) {
    super(message);
    this.name = 'AppError';
    this.status = status;
    this.code = options.code ?? null;
    this.expose = options.expose !== false;
    if (options.cause) this.cause = options.cause;
    if (options.meta) this.meta = options.meta;
    if (options.risk) this.risk = options.risk;
  }
}

/** 从任意错误中提取可展示文案与上游错误码 */
function describeError(err) {
  const body = err && err.body;
  const code = (body && (body.error_code ?? body.errcode ?? body.code)) ?? (err && err.code) ?? null;

  // 酷狗上游常把错误文案放在 body.error / body.data(字符串) / body.data.error / body.msg(字符串或 Error 实例)
  const msgFromBodyMsg =
    body && typeof body.msg === 'string'
      ? body.msg
      : body && body.msg && typeof body.msg.message === 'string'
        ? body.msg.message
        : '';
  const msgFromData =
    body && typeof body.data === 'string'
      ? body.data
      : body && body.data && typeof body.data === 'object'
        ? body.data.error || body.data.errmsg || body.data.msg || ''
        : '';

  const message =
    (body && (body.errmsg || body.error_msg || body.error || body.message)) ||
    msgFromData ||
    msgFromBodyMsg ||
    (err && err.message) ||
    (code != null ? `上游返回错误码 ${code}` : '上游请求失败');
  return { message: String(message), code: code ?? null };
}

/**
 * 从上游登录响应里提取「可执行的风险处置信息」。
 *
 * 网易云在拒绝登录时会返回 redirectUrl，指向 st.music.163.com 的安全验证页
 * （目前见过 phoneReuse 与滑块拼图两类）。这类错误是**可恢复的**：客户端在
 * WebView 里打开该地址、完成人机验证，再重试登录即可通过。如果把原始错误
 * 直接抛给 App，App 只能显示一句「登录失败」，用户无从操作。
 *
 * @param {any} upstream 上游原始响应体（需含 redirectUrl）
 * @returns {{type:string, failCode:number|null, verifyUrl:string, hint:string}|null}
 */
function buildRisk(upstream) {
  const url = upstream && (upstream.redirectUrl || upstream.redirect_url);
  if (!url || typeof url !== 'string') return null;

  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return null; // 非绝对地址一律忽略，避免把脏数据透给客户端
  }
  if (!/^https:$/.test(parsed.protocol)) return null;
  if (!/(^|\.)163\.com$|(^|\.)126\.net$/i.test(parsed.hostname)) return null;

  let type = 'human-verify';
  let hint = '该账号需要完成网易云的安全验证后才能登录';
  if (/phoneReuse/i.test(parsed.pathname)) {
    type = 'phone-reuse';
    hint = '该手机号被判定为二次放号（运营商回收后再放号），需先完成网易云的号码归属验证';
  } else if (/puzzle|captcha/i.test(url)) {
    type = 'puzzle';
    hint = '需要完成滑块验证后才能登录';
  }

  const failCodeRaw = parsed.searchParams.get('failCode');
  return {
    type,
    failCode: failCodeRaw === null ? null : Number(failCodeRaw),
    verifyUrl: url,
    hint,
  };
}

/** 上游错误体里对排查/处置有用的字段（其余丢弃，错误对象保持轻量） */
const UPSTREAM_KEYS = ['code', 'message', 'msg', 'redirectUrl', 'failCode', 'loginType', 'hitType'];

function pickUpstream(body) {
  if (!body || typeof body !== 'object') return null;
  const out = {};
  for (const k of UPSTREAM_KEYS) {
    if (body[k] !== undefined) out[k] = body[k];
  }
  return Object.keys(out).length ? out : null;
}

module.exports = { AppError, describeError, buildRisk, pickUpstream };

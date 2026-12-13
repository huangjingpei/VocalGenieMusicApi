'use strict';

/**
 * 从 HTTP 请求解析「客户端携带的登录态」，转成 SDK 的 ctx。
 *
 * 服务端不持有任何音源账号，登录态只在这几种载体里出现：
 *
 *   1. Header 直传（推荐给普通请求）
 *        X-Kugou-Cookie: userid=..; token=..
 *        X-Netease-Cookie: MUSIC_U=..; __csrf=..
 *
 *   2. Query 直传（base64，给播放器/下载这类只能拼 URL 的场景）
 *        ?kc=<base64 kugou cookie>&nc=<base64 netease cookie>
 *
 *   3. 短令牌（客户端先把 cookie 换成令牌，播放 URL 只带令牌）
 *        ?ks=<token> 或 Authorization: Bearer <token>
 *
 * 优先级：header > query 直传 > 短令牌。三者都没有就是匿名访问。
 */

function safeDecode(value) {
  const text = String(value || '').trim();
  if (!text) return '';
  try {
    // 兼容标准 Base64 与 URL-safe Base64
    const normalized = text.replace(/-/g, '+').replace(/_/g, '/');
    const pad = normalized.length % 4 === 0 ? '' : '='.repeat(4 - (normalized.length % 4));
    const decoded = Buffer.from(normalized + pad, 'base64').toString('utf8');
    if (decoded.includes('=') && !/[\x00-\x1f\x7f\uFFFD]/.test(decoded)) {
      return decoded.trim();
    }
  } catch {
    /* 继续尝试 */
  }
  try {
    return decodeURIComponent(text).replace(/[\r\n]+/g, '; ').trim();
  } catch {
    return text.replace(/[\r\n]+/g, '; ').trim();
  }
}

/**
 * @param {import('express').Request} req
 * @param {import('./session-store').LoginSessionStore} store
 * @returns {{cookies: {kugou?: string, netease?: string}, via: string}}
 */
function readLoginContext(req, store) {
  const cookies = {};
  const sourcesVia = new Set();

  const hk = req.get('x-kugou-cookie');
  const hn = req.get('x-netease-cookie');
  if (hk && String(hk).trim()) {
    cookies.kugou = String(hk).replace(/[\r\n]+/g, '; ').trim();
    sourcesVia.add('header');
  }
  if (hn && String(hn).trim()) {
    cookies.netease = String(hn).replace(/[\r\n]+/g, '; ').trim();
    sourcesVia.add('header');
  }

  if (!cookies.kugou && req.query.kc) {
    const val = safeDecode(req.query.kc);
    if (val) {
      cookies.kugou = val;
      sourcesVia.add('query');
    }
  }
  if (!cookies.netease && req.query.nc) {
    const val = safeDecode(req.query.nc);
    if (val) {
      cookies.netease = val;
      sourcesVia.add('query');
    }
  }

  // 按音源逐一用短令牌补齐（Header/Query 优先级更高，但不屏蔽另一个音源的短令牌）
  if (!cookies.kugou || !cookies.netease) {
    const auth = String(req.get('authorization') || '');
    const bearer = /^Bearer\s+(.+)$/i.exec(auth)?.[1];
    const token = req.query.ks || req.query.ns || bearer;
    if (token) {
      const hit = store.get(token);
      if (hit) {
        let used = false;
        for (const [k, v] of Object.entries(hit)) {
          if (!cookies[k] && v) {
            cookies[k] = v;
            used = true;
          }
        }
        if (used) sourcesVia.add('token');
      }
    }
  }

  for (const key of Object.keys(cookies)) {
    if (!cookies[key]) delete cookies[key];
  }
  const via = sourcesVia.size === 0 ? 'none' : [...sourcesVia].join('+');
  return { cookies, via };
}

module.exports = { readLoginContext, safeDecode };

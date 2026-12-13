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
  const text = String(value || '');
  if (!text) return '';
  try {
    const decoded = Buffer.from(text, 'base64').toString('utf8');
    // base64 解出可打印内容才认，否则按 URL 编码再试一次
    if (/^[\x20-\x7e\u4e00-\u9fa5;=_.\-]+$/.test(decoded) && decoded.includes('=')) return decoded;
  } catch {
    /* 继续尝试 */
  }
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

/**
 * @param {import('express').Request} req
 * @param {import('./session-store').LoginSessionStore} store
 * @returns {{cookies: {kugou?: string, netease?: string}, via: string}}
 */
function readLoginContext(req, store) {
  const cookies = {};
  let via = 'none';

  const hk = req.get('x-kugou-cookie');
  const hn = req.get('x-netease-cookie');
  if (hk) {
    cookies.kugou = String(hk).trim();
    via = 'header';
  }
  if (hn) {
    cookies.netease = String(hn).trim();
    via = 'header';
  }

  if (!cookies.kugou && req.query.kc) {
    cookies.kugou = safeDecode(req.query.kc);
    via = 'query';
  }
  if (!cookies.netease && req.query.nc) {
    cookies.netease = safeDecode(req.query.nc);
    via = 'query';
  }

  if (!cookies.kugou && !cookies.netease) {
    const auth = String(req.get('authorization') || '');
    const bearer = /^Bearer\s+(.+)$/i.exec(auth)?.[1];
    const token = req.query.ks || req.query.ns || bearer;
    if (token) {
      const hit = store.get(token);
      if (hit) {
        Object.assign(cookies, hit);
        via = 'token';
      }
    }
  }

  for (const key of Object.keys(cookies)) {
    if (!cookies[key]) delete cookies[key];
  }
  return { cookies, via };
}

module.exports = { readLoginContext, safeDecode };

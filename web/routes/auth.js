'use strict';

/**
 * 登录路由（无状态）。
 *
 * 核心约定：**服务端不持有任何音源账号**。
 * 扫码或手机号验证码登录成功后，登录态（cookie 串）原样返回给 App，由 App
 * 保存到 Keychain / Keystore，后续请求再带回来。
 *
 * 三种携带方式（由 /api/session 换短令牌是最省事的一种，适合播放器 URL）：
 *   X-Kugou-Cookie / X-Netease-Cookie   直接带完整 cookie
 *   ?kc= / ?nc=                           base64 后的 cookie（播放器只能拼 URL 时用）
 *   ?ks= / Bearer <token>                 短令牌（内存 30 分钟，重启即失效）
 *
 * 统一状态码：0 二维码过期 / 1 待扫码 / 2 待确认 / 4 登录成功
 * 手机号登录直接返回 status=4，客户端只需判断 account 字段。
 */

const express = require('express');
const { asyncRoute } = require('../http/wrap');
const { readLoginContext } = require('../http/login-ctx');
const { AppError } = require('../../sdk/core/errors');

/** 从音源清单里挑一个支持登录的实现 */
function pickSource(raw, sdk) {
  const list = sdk.sources().filter((s) => s.capabilities?.login);
  if (!list.length) throw new AppError('没有支持登录的音源', 503);
  const id = String(raw || '').trim();
  return list.find((s) => s.id === id)?.id || list[0].id;
}

function createAuthRoutes({ sdk, store }) {
  const router = express.Router();

  /**
   * 用客户端带来的 cookie 换一个短令牌。
   * 令牌只是「播放器 URL 放不下 cookie」的折中，服务端重启即失效。
   *
   * 优先级：body 显式给的 > 请求头/query 带的（body 更明确，不被旁路覆盖）
   */
  router.post(
    '/session',
    asyncRoute(async (req, res) => {
      const body = req.body || {};
      const cookies = {};
      for (const id of sdk.sources().map((s) => s.id)) {
        const raw = body[id] || (body.cookies && body.cookies[id]);
        if (raw && String(raw).trim()) cookies[id] = String(raw).trim();
      }
      for (const [id, raw] of Object.entries(readLoginContext(req, store).cookies)) {
        if (raw && !cookies[id]) cookies[id] = raw;
      }

      if (!Object.keys(cookies).length) {
        throw new AppError('缺少登录态（body.kugou / body.netease）', 400);
      }
      const token = store.put(cookies);
      res.json({
        token,
        expiresIn: Math.round(store.ttlMs / 1000),
        sources: Object.keys(cookies),
        hint: '客户端应同时保存完整 cookie；令牌仅用于播放器 URL',
      });
    })
  );

  /** 当前请求携带了哪些登录态（不代表上游仍然有效，有效性用 /login/verify） */
  router.get('/login/status', (req, res) => {
    const ctx = readLoginContext(req, store);
    const list = sdk.sources().filter((s) => s.capabilities?.login);
    res.json({
      via: ctx.via,
      sources: list.map((s) => ({
        id: s.id,
        label: s.label,
        carried: Boolean(ctx.cookies[s.id]),
      })),
      // 兼容旧前端：默认音源视角
      source: list[0]?.id || null,
      account: Boolean(ctx.cookies[list[0]?.id]),
    });
  });

  /** 取二维码（匿名请求，不创建任何服务端会话） */
  router.get(
    '/login/qr',
    asyncRoute(async (req, res) => {
      const source = pickSource(req.query.source, sdk);
      const result = await sdk.loginQr(source);
      res.json({ source, ...result });
    })
  );

  /**
   * 发送短信验证码（手机号登录第一步）。
   * body: { source?, mobile }
   */
  router.post(
    '/captcha/sent',
    asyncRoute(async (req, res) => {
      const body = req.body || {};
      const source = pickSource(body.source || req.query.source, sdk);
      const mobile = String(body.mobile || req.query.mobile || '');
      res.json({ source, ...(await sdk.sendCode(mobile, source)) });
    })
  );

  /**
   * 手机号 + 验证码登录。
   * body: { source?, mobile, code, userid? }
   * 成功时返回 cookie（客户端保存）与 token（可选，播放器 URL 用）。
   */
  router.post(
    '/login/cellphone',
    asyncRoute(async (req, res) => {
      const body = req.body || {};
      const source = pickSource(body.source || req.query.source, sdk);
      const result = await sdk.loginCellphone({
        mobile: String(body.mobile || req.query.mobile || ''),
        code: String(body.code || req.query.code || ''),
        userid: body.userid || req.query.userid || undefined,
        source,
      });
      if (result.account && result.cookie) {
        const token = store.put({ [source]: result.cookie });
        res.json({ source, ...result, token });
        return;
      }
      res.json({ source, ...result });
    })
  );

  /**
   * 账号密码登录（网易云网页通道）。
   *
   * 存在的理由：`/login/cellphone` 在网易云会被账号风控拦（10004），
   * 而 `/api/w/login` 不走那套风控。App 自己登录在线时用它更稳。
   */
  router.post(
    '/login/password',
    asyncRoute(async (req, res) => {
      const body = req.body || {};
      const source = pickSource(body.source || req.query.source, sdk);
      const result = await sdk.loginPassword({
        username: String(body.username || body.email || ''),
        password: String(body.password || ''),
        source,
      });
      if (result.account && result.cookie) {
        const token = store.put({ [source]: result.cookie });
        res.json({ source, ...result, token });
        return;
      }
      res.json({ source, ...result });
    })
  );

  /**
   * 轮询扫码结果。
   * status=4 时返回 `cookie`（客户端保存）与 `token`（可选，播放器用）。
   */
  router.get(
    '/login/check',
    asyncRoute(async (req, res) => {
      const source = pickSource(req.query.source, sdk);
      const result = await sdk.loginCheck(String(req.query.key || ''), source);
      if (Number(result.status) === 4 && result.cookie) {
        const token = store.put({ [source]: result.cookie });
        res.json({ source, ...result, token });
        return;
      }
      res.json({ source, ...result });
    })
  );

  /**
   * 校验登录态与会员权限。
   * 需要客户端带 cookie（header / query / 令牌任一），否则返回 401。
   */
  router.get(
    '/login/verify',
    asyncRoute(async (req, res) => {
      const ctx = readLoginContext(req, store);
      const source = pickSource(req.query.source, sdk);
      const cookie = ctx.cookies[source];
      if (!cookie) throw new AppError(`缺少 ${source} 登录态，请先扫码登录`, 401);

      const result = await sdk.vipStatus({
        cookie,
        uid: String(req.query.uid || ''),
        br: Number(req.query.br) || 128,
        source,
      });
      res.json({ source, ...result });
    })
  );

  /** 退出：服务端只丢弃短令牌，客户端需自行清除本地 cookie */
  router.post('/login/logout', (req, res) => {
    const auth = String(req.get('authorization') || '');
    const bearer = /^Bearer\s+(.+)$/i.exec(auth)?.[1] || '';
    const token = String(req.query.ks || req.query.ns || req.body?.token || bearer || '').trim();
    if (token) store.drop(token);
    res.json({ ok: true, account: false, hint: '请客户端同时清除本地保存的 cookie' });
  });

  return router;
}

module.exports = { createAuthRoutes, pickSource };

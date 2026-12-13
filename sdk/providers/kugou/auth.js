'use strict';

/**
 * 酷狗账号能力：扫码登录、会员状态、权限自检。
 *
 * 扫码登录流程：
 *   1) qr()     获取二维码 key + base64 图片
 *   2) check()  前端轮询；status=4 表示已确认，落盘 token/userid
 *   3) logout() 清除凭证
 */

const loginQrKeyMod = require('../../../module/login_qr_key');
const loginQrCheckMod = require('../../../module/login_qr_check');
const userVipDetailMod = require('../../../module/user_vip_detail');

const { AppError } = require('../../core/errors');

function createKugouAuth({ session, call, resolveAudio, trackIndex }) {
  function status() {
    return session.publicAccount;
  }

  async function qr() {
    const resp = await loginQrKeyMod({ type: 'web', cookie: session.cookie }, call);
    const key = resp?.body?.data?.qrcode;
    const img = resp?.body?.data?.qrcode_img;
    if (!key || !img) throw new AppError('二维码生成失败，请稍后重试', 502);
    return { key, qrImg: img, expireSec: 180 };
  }

  async function check(key) {
    if (!key) throw new AppError('缺少二维码 key', 400);
    const resp = await loginQrCheckMod({ key, cookie: session.cookie }, call);
    const data = resp?.body?.data || {};
    const code = Number(data.status);
    // 0 已过期 / 1 待扫码 / 2 待确认 / 4 登录成功
    if (code === 4) {
      const account = { token: data.token, userid: data.userid };
      const nickname = data.nickname || data.username || '';
      if (nickname) account.nickname = nickname;

      // 登录态归客户端所有：先预览导出 cookie 串，再决定是否落盘
      const cookie = session.previewCookie(account);
      if (account.token && session.persist) session.save(account);

      return {
        status: 4,
        account: true,
        userid: account.userid || null,
        nickname: account.nickname || null,
        cookie,
      };
    }
    return { status: Number.isFinite(code) ? code : 1, account: false };
  }

  function logout() {
    session.clear();
    return { ok: true, account: false };
  }

  /** 解析会员接口返回，字段命名各家不一，做宽松解析 */
  function parseVip(data) {
    const list = data.union_vip || data.vip_list || data.data || [];
    const first = Array.isArray(list) ? list[0] || {} : list;
    const vipType = Number(data.vip_type ?? first.vip_type ?? data.viptype ?? 0) || 0;
    const isVip = Boolean(
      data.is_vip ||
        first.is_vip ||
        vipType > 0 ||
        Number(data.is_vip_valid ?? 0) > 0 ||
        Number(first.is_vip_valid ?? 0) > 0
    );
    return {
      isVip,
      vipType: vipType || null,
      vipName: data.vip_name || first.vip_name || data.union_vip_name || null,
      endTime: data.end_time || first.end_time || data.vip_end_time || null,
      raw: JSON.stringify(data).slice(0, 600),
    };
  }

  /**
   * 登录后自检：查会员状态；给了 uid 就顺带做一次真实取链探测。
   */
  async function verify({ uid, br } = {}) {
    const result = {
      account: session.hasAccount,
      userid: session.account.userid || null,
      vip: null,
      vipError: null,
      probe: null,
    };
    if (!session.hasAccount) {
      return { ...result, hint: '尚未登录，无法验证会员权限' };
    }

    try {
      const resp = await userVipDetailMod({ cookie: session.cookie }, call);
      result.vip = parseVip(resp?.body?.data || {});
    } catch (err) {
      const code = err?.body?.error_code ?? err?.code ?? err?.status;
      result.vipError = `会员状态查询失败（${code ?? '未知'}）`;
      // 20017 = 登录态无效（token 过期 / 伪造）；此时账号实际不可用
      if (Number(code) === 20017) {
        result.account = false;
        result.expired = true;
        result.hint = '酷狗登录态已失效（token 无效或过期），请重新扫码登录';
      }
    }

    if (uid) {
      const track = trackIndex.get(uid);
      if (!track) {
        result.probe = { ok: false, reason: '曲目已过期，请重新搜索后再测' };
      } else {
        try {
          const got = await resolveAudio(track, Number(br) || 128);
          result.probe = {
            ok: true,
            title: track.title,
            br: got.br,
            size: got.size,
            trial: Boolean(got.trial),
            url: String(got.url).slice(0, 80),
          };
        } catch (err) {
          result.probe = { ok: false, title: track.title, reason: err.message, code: err.code || null };
        }
      }
    }
    return result;
  }

  return { status, qr, check, logout, verify };
}

module.exports = { createKugouAuth };

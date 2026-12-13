'use strict';

/**
 * 酷狗账号能力：扫码登录、手机号验证码登录、会员状态、权限自检。
 *
 * 两种登录方式产出完全相同的登录态（token + userid），客户端拿到 cookie 串即可：
 *
 *   扫码：  qr() -> check() 轮询 -> status=4 拿 cookie
 *   手机号：sendCode(mobile) -> loginCellphone({mobile, code}) 拿 cookie
 *
 * 服务端不保存任何账号（无状态部署下 persist=false）。
 */

const loginQrKeyMod = require('../../../module/login_qr_key');
const loginQrCheckMod = require('../../../module/login_qr_check');
const loginCellphoneMod = require('../../../module/login_cellphone');
const captchaSentMod = require('../../../module/captcha_sent');
const userDetailMod = require('../../../module/user_detail');
const userVipDetailMod = require('../../../module/user_vip_detail');

const { AppError, describeError } = require('../../core/errors');

/** 中国大陆手机号：11 位、1 开头 */
const MOBILE_RE = /^1\d{10}$/;

/**
 * 酷狗登录错误码 → 对 App 有意义的提示与状态码。
 *
 * 上游把「验证码失效」也放进 error_code，直接透传会变成 502，
 * App 只能提示「服务器错误」，用户不知道要重新收验证码。
 * 码值含义见 docs/ERRORCODES.md。
 */
const LOGIN_CODE_HINT = {
  20006: { status: 502, message: '酷狗接口签名验证失败，请稍后重试' },
  20010: { status: 400, message: '请求参数异常，请检查手机号或重试' },
  20014: { status: 429, message: '当前网络环境登录次数过多，请更换网络或稍后重试' },
  20015: { status: 429, message: '验证码发送次数过多，请明天重试' },
  20017: { status: 401, message: '登录态已失效，请重新登录' },
  20018: { status: 401, message: '登录态已失效，请重新登录' },
  20020: { status: 400, message: '验证码已失效，请重新获取' },
  20021: { status: 400, message: '验证码错误，请重新输入' },
  20028: { status: 403, message: '触发酷狗安全验证（操作频繁或风控），请稍后或更换网络重试' },
  30704: { status: 502, message: '酷狗提示当前网络环境不佳，请稍后再试' },
  30705: { status: 502, message: '酷狗提示当前网络环境不佳，请稍后再试' },
  30706: { status: 429, message: '登录失败次数过多，请明天重试' },
  30799: { status: 429, message: '该手机号今日操作次数已达上限，请明天再试' },
  34105: { status: 403, message: '该酷狗账号已被冻结' },
  34139: { status: 403, message: '触发酷狗安全验证，请稍后或更换网络重试' },
  34175: { status: 400, message: '该手机号绑定了多个酷狗账号，请在下方填写对应 UserID 后重新登录' },
  34182: { status: 400, message: '验证码错误或已失效，请重新获取' },
};

/** 酷狗 34175 一号多绑时，尝试从上游响应体摘出可选账号列表（userid / nickname） */
function extractMultiAccounts(err) {
  const raw = err?.body?.data;
  const list = Array.isArray(raw) ? raw : Array.isArray(raw?.info) ? raw.info : [];
  return list
    .map((item) => ({
      userid: item?.userid ?? item?.user_id ?? null,
      nickname: item?.nickname || item?.username || '',
    }))
    .filter((item) => item.userid != null);
}

/** 把上游抛出的原始 answer（含 body.error_code）翻译成 AppError */
function toLoginError(err, fallbackMessage) {
  // 上游 reject 的不是 Error 实例，用 describeError 统一取文案与码值
  const { message, code } = describeError(err);
  const numCode = Number(code);
  const hint = LOGIN_CODE_HINT[numCode];
  if (hint) {
    if (numCode === 34175) {
      const accounts = extractMultiAccounts(err);
      const suffix = accounts.length
        ? `（可选 UserID：${accounts.map((a) => (a.nickname ? `${a.userid}[${a.nickname}]` : String(a.userid))).join('、')}）`
        : '';
      return new AppError(`${hint.message}${suffix}`, hint.status, { code, meta: accounts.length ? { accounts } : undefined });
    }
    return new AppError(hint.message, hint.status, { code });
  }
  // 已经是业务错误（如手机号/验证码格式校验）时原样抛出，不要套两层前缀
  if (err instanceof AppError) return err;
  console.warn('[kugou/auth] upstream error:', {
    code,
    status: err?.status,
    bodyKeys: err?.body && typeof err.body === 'object' ? Object.keys(err.body) : typeof err?.body,
    message,
  });
  return new AppError(`${fallbackMessage}${message ? `：${message}` : ''}`, 502, { code });
}

function createKugouAuth({ session, call, resolveAudio, trackIndex }) {
  function status() {
    return session.publicAccount;
  }

  /** 校验手机号，避免把明显不合法的号码打到上游（会被风控计数） */
  function requireMobile(mobile) {
    const text = String(mobile || '').trim();
    if (!MOBILE_RE.test(text)) throw new AppError('手机号格式不正确（需 11 位大陆号码）', 400);
    return text;
  }

  /**
   * 发送短信验证码。
   *
   * 上游要求带设备 MID，否则同一 IP 会被判为异常设备；
   * 验证码有效期 5 分钟，60 秒内不可重复发送。
   */
  async function sendCode({ mobile }) {
    const text = requireMobile(mobile);
    let resp;
    try {
      resp = await captchaSentMod({ mobile: text, cookie: session.cookie }, call);
    } catch (err) {
      throw toLoginError(err, '验证码发送失败');
    }
    const body = resp?.body || {};
    const ok = Number(body.status) === 1 || Number(body.error_code) === 0;
    if (!ok) {
      throw new AppError(`验证码发送失败：${body.error || body.msg || body.error_code || '上游拒绝'}`, 502, {
        code: body.error_code || null,
      });
    }
    return {
      ok: true,
      // 日志/回显只给脱敏号：保持前 3 后 4，中间不落明文
      mobile: text.replace(/^(\d{3})\d{4}(\d{4})$/, '$1****$2'),
      expireSec: 300,
      resendAfterSec: 60,
    };
  }

  /**
   * 手机号 + 验证码登录。
   *
   * 成功时返回与扫码登录同构的结果：cookie 串交给客户端保存，服务端不留痕迹。
   * 注意：上游对该接口有频控，登录态还有效时不要重复调用。
   *
   * @param {{mobile: string, code: string, userid?: string|number}} params
   */
  async function loginCellphone({ mobile, code, userid } = {}) {
    const text = requireMobile(mobile);
    const captcha = String(code || '').trim();
    if (!/^\d{4,8}$/.test(captcha)) throw new AppError('验证码格式不正确', 400);

    // dfid 为空时不要传 '-'，否则上游会把它当成真实设备标识；
    // 留给 login_cellphone 自己生成随机值。
    const cookie = { ...session.cookie };
    if (!cookie.dfid || cookie.dfid === '-') delete cookie.dfid;

    const resp = await loginCellphoneMod({ mobile: text, code: captcha, userid, cookie }, call).catch(
      (err) => {
        throw toLoginError(err, '手机号登录失败');
      }
    );
    const body = resp?.body || {};
    const data = body.data || {};

    if (Number(body.status) !== 1) {
      // 常见：验证码错误 / 过期、账号被风控、需要额外验证
      const reason = body.error || body.msg || data.error || `上游返回 status=${body.status}`;
      throw new AppError(`手机号登录失败：${reason}`, 401, { code: body.error_code || null });
    }
    if (!data.token || !data.userid) {
      throw new AppError('手机号登录失败：上游未返回 token/userid', 502);
    }

    const account = { token: String(data.token), userid: Number(data.userid) };
    // 上游在 Set-Cookie 里回传 t1/vip_type 等，账号相关的只保留 token/userid（与扫码一致）

    // 用登录后的凭证查昵称；失败不影响登录结果
    try {
      const info = await userDetailMod({ cookie: { ...cookie, ...account } }, call);
      const detail = info?.body?.data || {};
      const nickname = detail.nickname || detail.nick_name || detail.username || '';
      if (nickname) account.nickname = String(nickname);
    } catch {
      /* 昵称拿不到不影响登录 */
    }

    // 登录态归客户端所有：先预览导出 cookie 串，再决定是否落盘
    const cookieString = session.previewCookie(account);
    if (session.persist) session.save(account);

    return {
      status: 4,
      account: true,
      userid: account.userid,
      nickname: account.nickname || null,
      cookie: cookieString,
    };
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

  return { status, sendCode, loginCellphone, qr, check, logout, verify };
}

module.exports = { createKugouAuth };

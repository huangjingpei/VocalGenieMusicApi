// 手机验证码发送
module.exports = (params, useAxios) => {
  const dataMap = {
    businessid: 5,
    mobile: `${params?.mobile}`,
    plat: 3,
  };

  return useAxios({
    baseURL: 'http://login.user.kugou.com',
    url: '/v7/send_mobile_code',
    method: 'POST',
    data: dataMap,
    encryptType: 'android',
    // 必须透传完整 cookie（含 KUGOU_API_MID / dfid），否则 util/request.js 读不到 KUGOU_API_MID 会发出 mid="undefined"，
    // 导致发码与 login_cellphone 校验的设备 MID 不一致而被上游拒登
    cookie: params?.cookie || {},
  });
};

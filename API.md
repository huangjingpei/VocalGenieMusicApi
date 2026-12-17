# API 契约（移动端对接）

> 服务端**不持有任何音源账号**。酷狗 / 网易云的登录态由 App 自己完成扫码或手机号
> 验证码登录并保存，每次请求带上来，服务端用它参与上游签名后立即丢弃（不落盘、不写日志）。
> 因此 VIP 权限天然跟随 App 用户，服务端不需要也不能替你管理会员。

## 一、登录态怎么带

三种方式，按优先级：header → query → 短令牌。

| 方式 | 写法 | 适用 |
|---|---|---|
| header | `X-Kugou-Cookie: userid=..; token=..`<br>`X-Netease-Cookie: MUSIC_U=..; __csrf=..` | 普通 JSON 请求（推荐） |
| query（base64） | `?kc=<base64 cookie>` / `?nc=<base64 cookie>` | 兼容老客户端 |
| 短令牌 | `?ks=<token>` 或 `Authorization: Bearer <token>` | **播放器 / 下载**，URL 放不下几 KB 的 cookie |

短令牌由 `POST /api/session` 用 cookie 换来，内存保存 30 分钟（可配 `SESSION_TOKEN_TTL`），
进程重启即失效——所以 **App 必须持久化完整 cookie**，令牌只是播放器的便捷通道。

## 二、扫码登录流程

```
App                         服务端                        酷狗/网易云
 |-- GET /api/login/qr ------>|                              |
|<-- { key, qrImg, expireSec }|  （匿名请求，服务端不留痕）    |
 |   展示 qrImg（base64 图片） |                              |
 |-- GET /api/login/check --->|-- 轮询上游 ------------------>|
 |   每 2 秒一次，key 不变     |                              |
|<-- { status: 1 }            |   1 待扫码 / 2 待确认         |
|<-- { status: 4, cookie, token, account:{userid,nickname} }  |
 |                                                           |
 |  保存 cookie 到 Keychain/Keystore；token 可丢弃（会过期）   |
```

`status` 统一为：`0` 二维码过期 / `1` 待扫码 / `2` 已扫待确认 / `4` 成功。

`source` 取值：`kugou` | `netease`，不传则取第一个支持登录的音源。

## 二之二、手机号登录流程

```
App                          服务端                       酷狗/网易云
 |-- POST /api/captcha/sent -->|                             |
 |   body:{source, mobile}     |-- 发短信（带设备 MID）------>|
 |<-- { ok, expireSec:300,     |                             |
 |      resendAfterSec:60 }    |                             |
 |   开始 60s 倒计时            |                             |
 |-- POST /api/login/cellphone>|                             |
 |   body:{source, mobile,     |-- 校验 手机号+验证码 ------->|
 |         code, userid?}      |                             |
 |<-- { status:4, account:true,|                             |
 |      userid, nickname,      |                             |
 |      cookie, token }        |                             |
 |                             |                             |
 |  与扫码登录一样：cookie 存 Keychain/Keystore，token 可丢   |
```

两种登录方式产出的 `cookie` **完全等价**，后续请求没有任何区别。
`loginModes: ["qr","cellphone"]` 由 `/api/sources` 下发，App 据此决定展示哪些入口。

## 三、接口

### 登录 / 会话

| 方法 | 路径 | 参数 | 返回要点 |
|---|---|---|---|
| `POST` | `/api/session` | body `{kugou?:cookie, netease?:cookie}` | `{ token, expiresIn, sources }` |
| `GET` | `/api/login/status` | — | `{ via, sources:[{id,label,carried}] }`；只表示"这次请求有没有带"，不代表上游仍有效 |
| `GET` | `/api/login/qr` | `source` | `{ key, qrImg, expireSec }` |
| `GET` | `/api/login/check` | `key`, `source` | 成功后含 `cookie` 与 `token` |
| `POST` | `/api/captcha/sent` | body `{source?, mobile}` | `{ ok, mobile(脱敏), expireSec, resendAfterSec }` |
| `POST` | `/api/login/cellphone` | body `{source?, mobile, code, userid?}` | 与扫码登录同构：`{ status:4, account:true, userid, nickname, cookie, token }` |
| `POST` | `/api/login/password` | body `{source?, username, password}` | 同上；**仅网易云**，走网页通道（`/api/w/login`），不触发短信登录的账号风控 |
| `GET` | `/api/login/verify` | `source`, `uid?`, `br?` | `{ account, expired, userid, vip:{isVip,…}, probe }`，无 cookie 返回 401 |
| `POST` | `/api/login/logout` | `token` | 仅丢弃服务端令牌，客户端需自行删本地 cookie |

`verify` 的 `expired: true` 表示 cookie 已失效（酷狗 20017 / 网易云 301），
App 应提示重新登录，而不是静默降级。

**手机号登录**：`sendCode` → 用户输入验证码 → `loginCellphone`，两步都走 POST
（含手机号，避免落进访问日志的 URL）。成功后拿到的 `cookie` 与扫码登录完全等价，
同样存 Keychain / Keystore；服务端不保存任何账号。

| 场景 | HTTP | `error` 文案 |
|---|---|---|
| 手机号/验证码格式不对 | `400` | `手机号格式不正确（需 11 位大陆号码）` / `验证码格式不正确` |
| 验证码错误或已过期 | `400` | 酷狗 `验证码已失效，请重新获取`；网易云 `验证码错误，请重新输入` |
| 发送过于频繁 | `429` | `操作过于频繁，请稍后再试` |
| 账号被风控/需人机验证 | `403` | 可读文案，`code` 保留原始错误码，并在 `risk` 里给出验证入口 |
| 验证码登录被限流 | `429` | 网易云 `-460` 网络环境风险，建议换网络 |

`userid` 仅在同一个手机号绑定多个账号时才需要传（酷狗）；返回 `code: 20020`
即验证码失效，App 应直接刷新倒计时让用户重新获取。

#### 需要人机验证时（网易云）

部分号码会命中上游风控，登录返回 `403` 并在 `risk` 里给出验证入口：

```json
{
  "error": "该手机号被判定为二次放号（运营商回收后再放号），需先完成网易云的号码归属验证",
  "code": 10004,
  "risk": {
    "type": "phone-reuse",
    "failCode": 10003,
    "verifyUrl": "https://st.music.163.com/st/user-new/phoneReuse/index.html?…",
    "hint": "该手机号被判定为二次放号…"
  }
}
```

处理流程（`risk.type` 取值 `phone-reuse` / `puzzle` / `human-verify`）：

1. 用 WebView 打开 `risk.verifyUrl`，让用户完成滑块或号码归属验证
2. 验证完成后**重新调用 `/api/captcha/sent` 发码**，再用新码登录
3. 如果仍然返回 `403` 且带 `risk`，说明验证未通过或已过期，重复第 1 步

> 不要试图用无效验证码去「探测」风控是否解除——网易云的判定顺序是
> **先校验验证码、再跑风控**，无效码只会得到 `503`，永远探不到风控状态。
> 唯一的判定信号是「用真实新码登录是否成功」。

`verifyUrl` 里的 `NMSCVT` / `ts` 是一次性参数，有效期很短，**不要缓存复用**，
每次登录失败后都要用响应里最新给的那一个。

### 搜索 / 曲目

| 方法 | 路径 | 参数 | 说明 |
|---|---|---|---|
| `GET` | `/api/sources` | — | 音源清单与能力声明 |
| `GET` | `/api/search` | `q`,`page`,`limit`,`source`,`fields=lite` | `lite` 只回 11 个字段，30 条约 25KB（默认约 101KB） |
| `GET` | `/api/resolve` | `uid`,`br` | `{ url, br, size, ext, trial?, trialSec?, alternatives[] }` |
| `GET` | `/api/resolve/batch` | `uids`(逗号分隔,≤50),`br`,`c`(并发≤8) | `{ items[], errors[], ok, requested }`，单曲失败不影响整体 |
| `GET` | `/api/stream` | `uid`,`br` + 登录态 | 音频流，支持 `Range`（206），响应头 `X-Trial-Sec` 标试听时长 |
| `GET` | `/api/download` | 同上 | 同上，`Content-Disposition: attachment` + 中文文件名 |
| `GET` | `/api/lyric` | `uid` | `{ lrc, synced, meta, lines[], plain, translatedLrc?, translatedLines? }`，见下 |
| `GET` | `/api/cover` | `uid` 或 `url`, `size`(300/480) | 图片代理（酷狗图床要 Referer） |

`br` 取值：`128` / `320` / `740`(flac)。非会员账号请求高音质会自动降级，
`trial: true` 时 `alternatives` 会附带同名免费版本供一键换源。

### 第三方完整音源（付费曲目兜底）

| 方法 | 路径 | 参数 |
|---|---|---|
| `GET` | `/api/online/search` | `uid` → 候选列表 |
| `GET` | `/api/online/prepare` | `bvid` → 首次落地（5~30s），之后秒开 |
| `GET` | `/api/online/stream` | `bvid`,`uid?` |
| `GET` | `/api/online/download` | `bvid`,`uid?` |

### 系统

| 方法 | 路径 | 说明 |
|---|---|---|
| `GET` | `/healthz` | 含 `loginMode: "client-side"`、`accounts`（正常应全 false） |
| `ALL` | `/api/ne/*` | 网易云上游 351 个接口（调试用，`NETEASE_GATEWAY=0` 可关） |

## 四、响应示例

**搜索（lite）**

```json
{
  "query": "晴天", "page": 1, "total": 480, "lite": true,
  "sources": ["kugou", "netease"],
  "items": [{
    "uid": "kugou:B3A52A7A958BF0AED0EBFBA2E9A818B7:20505418",
    "provider": "kugou", "sourceId": "B3A52A7A958BF0AED0EBFBA2E9A818B7",
    "title": "晴天", "artist": "周杰伦", "album": "叶惠美",
    "durationSec": 269, "cover": "https://imge.kugou.com/...{size}.jpg",
    "payType": 1, "hasHQ": true, "hasSQ": true
  }]
}
```

**取链（非会员 → 试听）**

```json
{
  "uid": "kugou:...", "provider": "kugou",
  "url": "http://fs.youthandroid2.kugou.com/.../p_0_960115/....mp3",
  "br": 128, "size": 960116, "ext": "mp3",
  "trial": true, "trialSec": 60,
  "alternatives": [ { "uid": "kugou:...", "title": "晴天", "artist": "..." } ],
  "filename": "周杰伦 - 晴天（试听60秒）.mp3"
}
```

**歌词（已解析，客户端不必自己写正则）**

```json
{
  "uid": "kugou:...", "provider": "kugou", "synced": true,
  "format": "krc", "wordSynced": true,
  "meta": { "ti": "晴天", "ar": "周杰伦", "al": "叶惠美", "offset": "0" },
  "lines": [
    { "t": 0, "dur": 2.25, "text": "晴天 - 周杰伦 (Jay Chou)",
      "words": [
        { "char": "晴", "t": 0,    "dur": 0.16 },
        { "char": "天", "t": 0.16, "dur": 0.16 },
        { "char": "周", "t": 0.8,  "dur": 0.16 }
      ] },
    { "t": 2.25, "dur": 2.25, "text": "词：周杰伦",
      "words": [ { "char": "词", "t": 2.25, "dur": 0.45 } ] }
  ],
  "plain": "晴天 - 周杰伦 (Jay Chou)\n词：周杰伦\n...",
  "lrc": "[00:00.00]晴天 - 周杰伦 (Jay Chou)\n[00:02.25]词：周杰伦\n...",
  "enhancedLrc": "[00:00.00]<00:00.00>晴<00:00.16>天...<00:02.24>\n[00:02.25]<00:02.25>词...<00:04.50>\n...",
  "krc": "[0,2250]<0,160,0>晴<160,160,0>天\n...",
  "yrc": null
}
```

`lines` 是**唯一推荐消费的字段**：`t` 为秒（浮点），无时间轴的歌词为 `null`。

- `format`：`krc`（酷狗逐字）、`yrc`（网易云逐字）或 `lrc`（逐行兜底）。酷狗优先拉 KRC，网易云优先调 `/lyric/new` 拉 YRC，上游无逐字版时自动回退 LRC。
- `wordSynced`：布尔值，表示当前歌词是否含逐字时间轴。
- `words[]`：逐字数据，`char` 为单字/词，`t` 为该字绝对开始秒，`dur` 为持续秒。前端据此做卡拉OK式逐字高亮；无逐字时间时该字段缺省，播放器应回退到整行高亮。
- `enhancedLrc`：标准增强型 LRC 字符串（`[mm:ss.xx]<mm:ss.xx>字...<end_ts>`，含词间停顿与行尾闭合时间戳），供原生 App / C++ 歌词引擎直接做逐字渲染；非逐字时为 `null`。
- `lrc`：始终为清洗后的标准逐行 LRC（不含 `<mm:ss.xx>`），保持对老播放器与旧版 App 的 100% 向后兼容。
- `dur`：行的持续秒数（可选）。
- `krc` / `yrc`：上游逐字原文，仅对应格式时返回，普通客户端忽略即可。

上游 LRC 里的 `[ti:]` `[ar:]` `[al:]` `[hash:]` `[offset:]` `[sign:]` `[total:]` `[id:]`
等元信息已从 `lrc` 中剔除并归入 `meta`；`[offset:]` 已折算进时间戳
（offset=500 时 `[00:01.00]` → `[00:00.50]`），因此 `lrc` 可直接交给播放器，
不会再出现「每行歌词前带标签」的现象。

三者的分工：`lines` 用于自绘歌词控件；`lrc` 用于需要标准 LRC 字符串的
播放器；`plain` 用于搜索预览、分享文案等纯文本场景。

**会员校验**

```json
{
  "source": "kugou", "account": true, "userid": 1000000001,
  "vip": { "isVip": false, "vipType": null, "vipName": null },
  "probe": { "ok": true, "br": 128, "trial": true }
}
```

## 五、错误码

| HTTP | 场景 | App 处理 |
|---|---|---|
| 400 | 参数缺失（如 `uids` 为空） | 修正请求 |
| 401 | 缺登录态 / cookie 失效 | 引导重新扫码（`verify.expired`） |
| 404 | 曲目索引过期 / 无播放权限 | 重新搜索；或转第三方音源 |
| 502 | 上游异常 | 提示重试，可降级到另一音源 |
| 503 | 音源不可用 / 不支持该能力 | 隐藏对应入口 |

业务字段 `code` 会带上上游原始错误码（如酷狗 `20017`、`35104`），便于排查。

## 六、App 端典型流程

```js
// 1. 登录（只需一次，cookie 存 Keychain）
const qr = await api.get('/api/login/qr?source=kugou');
showQrImage(qr.qrImg);
const timer = setInterval(async () => {
  const r = await api.get(`/api/login/check?source=kugou&key=${qr.key}`);
  if (r.status === 4) {
    clearInterval(timer);
    await Keychain.set('kugouCookie', r.cookie);   // 完整 cookie，长期保存
    await Keychain.set('kugouToken', r.token);     // 可选，30 分钟后失效
  }
}, 2000);

// 2. 搜索（列表页）
const res = await api.get(`/api/search?q=${kw}&fields=lite&limit=30`, {
  headers: { 'X-Kugou-Cookie': await Keychain.get('kugouCookie') },
});

// 3. 进列表就预热，点击即播
await api.get(`/api/resolve/batch?uids=${res.items.map(i => i.uid).join(',')}&br=320`, {
  headers: { 'X-Kugou-Cookie': await Keychain.get('kugouCookie') },
});

// 4. 播放：把短 token 拼进 URL（播放器加不了 header）
const token = await ensureSessionToken();     // POST /api/session
TrackPlayer.add({
  url: `${BASE}/api/stream?uid=${uid}&br=320&ks=${token}`,
  title, artist, artwork: `${BASE}/api/cover?uid=${uid}`,
});

// 5. 下载：走 206 断点续传
RNFS.downloadFile({
  fromUrl: `${BASE}/api/download?uid=${uid}&br=320&ks=${token}`,
  toFile: `${RNFS.DocumentDirectoryPath}/${filename}`,
});
```

## 七、安全要求

1. **HTTPS 必须**：cookie 是账号凭证，明文传输等于泄露。用 Caddy / Nginx 自动证书。
2. **存 Keychain / Keystore**，不要放 AsyncStorage 明文。
3. **服务端日志不要打印 cookie**（当前实现已脱敏，只在 `ctx.via` 里记录来源类型）。
4. **短令牌等同凭证**，泄露后 30 分钟内可播放，App 端不要写进日志或分享链接。
5. 上游直链是 `http` + 时效签名。iOS 需要在 `Info.plist` 用 `NSExceptionDomains`
   对 `kugou.com` / `music.126.net` 放开明文；否则一律走 `/api/stream` 代理。
6. 如需对外提供服务，在网关再加一层 App 用户鉴权与限流，避免被当成免费代理。

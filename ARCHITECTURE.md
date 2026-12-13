# 架构说明

## 一句话

**`sdk/` 是核心音乐服务（可独立作为库使用，零 Express），`web/` 只是把 SDK 暴露成 HTTP 的宿主。**
两个上游（酷狗、网易云）跑在同一个进程、同一个端口里。

## 为什么要分层

`web/` 天然带着 UI/BFF 的职责：路由、静态页面、音频流代理、错误响应格式。
如果把搜索、取链、歌词、签名、上游移植这些业务实现也塞进去，会出现两个问题：

1. **无法复用** —— CLI、桌面端、其他进程想用这套能力，只能起 HTTP 再绕回来
2. **职责混淆** —— 改一个路由参数，可能碰到签名逻辑；换一个前端框架，业务要跟着搬

所以按「能力」和「通道」切开：

```
sdk/   ← 能力：给定关键词/曲目，返回结果。不知道 HTTP 是什么
web/   ← 通道：把能力映射成 URL。不实现任何业务规则
```

依赖方向严格单向 `web → sdk`，**`sdk/` 里不出现 `require('express')`、不出现 `req` / `res`**。

## 目录结构

```
KuGouMusicApi/
├── sdk/                          ★ 核心音乐服务（零 HTTP 依赖）
│   ├── index.js                  门面：createMusicSdk() —— 宿主唯一需要 require 的文件
│   ├── config.js                 业务配置（数据目录、缓存策略、音源参数）
│   ├── core/                     与业务无关的基础设施
│   │   ├── cache.js              TtlCache（LRU + 过期）
│   │   ├── errors.js             AppError（只描述语义 status/code/expose，不写响应）
│   │   ├── text.js               标题归一化、文件名、LRC 元信息、相似度、封面 URL
│   │   └── track-index.js        曲目索引（uid → 完整曲目，LRU）
│   ├── providers/                音源适配（策略模式）
│   │   ├── registry.js           Provider 契约 + 注册表
│   │   ├── kugou/                主音源：session / search / audio / lyric / auth
│   │   └── netease/              辅音源：core（内核门面）/ client（双模式）/ provider
│   ├── services/                 跨音源编排，不认识具体音源
│   │   ├── search-service.js     单源直通 / 多源并发 + 交错合并
│   │   ├── resolver.js           找 provider → 取链 → 补同名免费替代版本
│   │   └── online-source.js      第三方完整音源（B站，可扩展其他源）
│   └── vendor/netease/           上游内核「逐字节原样副本」（禁止手改，363 文件 sha256）
│
├── web/                          ★ HTTP 宿主（UI + BFF）
│   ├── server.js                 入口：装配 + 启动
│   ├── app.js                    宿主装配：唯一知道「有哪些路由」的地方
│   ├── config.js                 宿主配置（端口、静态目录），展开合并 sdk/config
│   ├── http/                     Express 适配层
│   │   ├── wrap.js               asyncRoute：把 AppError 翻译成 JSON 响应
│   │   ├── media.js              本地文件 Range 流、上游音频代理
│   │   ├── login-ctx.js          从 header / query / 令牌解析客户端登录态
│   │   ├── session-store.js      登录态短令牌（纯内存 TTL，播放器 URL 用）
│   │   └── netease-gateway.js    把上游 351 接口挂到 /api/ne（可关）
│   ├── routes/                   只做参数校验与响应
│   │   ├── search.js  track.js  lyric.js  auth.js  online.js  system.js
│   └── public/index.html         前端页面
│
├── data/                         运行时数据（登录态 / 缓存 / 落地音源，已 gitignore）
├── tests/                        跨层测试：unit（离线）+ integration（装配 / 联机）
├── scripts/verify-vendor.js      vendor 哈希校验 / 升级后重建清单
├── module/ util/ public/         原有酷狗 OpenAPI 实现（未改动，被 sdk 依赖）
└── legacy/server.legacy.js       旧单文件实现备份（回滚用）
```

## 依赖方向

```
web/routes → web/http → sdk/index（门面）
                            ↓
                services → providers → core
                                ↓
                        vendor/netease（只有 providers/netease/core.js 能碰）
```

关键约束：

- **web 只能 require `sdk/index.js`**，不碰 `sdk/providers/*`、`sdk/services/*` 内部
- **sdk 不感知 HTTP**：无 express、无 req/res、无状态码语义（只用 AppError.status 作建议值）
- **services 不知道具体音源**，只面向 Provider 契约
- **provider 之间互不依赖**，共用能力下沉到 core
- **vendor 只能被 `providers/netease/core.js` 引用**
- **core 不 import 任何 provider**，保证可离线测试

## SDK 门面（`sdk/index.js`）

门面就是产品能力的全部清单 —— 宿主不需要知道 provider / vendor 的存在。

| 流程 | 方法 | 说明 |
|---|---|---|
| 登录 | `loginQr(id)` / `loginCheck(key, id)` / `sendCode(mobile, id)` / `loginCellphone({...})` / `vipStatus({cookie,...})` | 扫码或手机号验证码→拿 cookie→校验会员；两种方式产出等价 cookie，服务端不落盘 |
| 搜索 | `search({keywords,page,limit,source}, ctx)` | 多音源交错合并，单源失败降级 |
| 预热 | `resolveMany(uids, br, ctx)` | 并发≤8，结果按入参顺序返回 |
| 试听 | `resolve(uid, br, ctx)` | `trial:true` + `trialSec` + 同名免费替代 |
| 下载 | `resolve(...)` 的返回 | 同一份结果即含 `url / filename / headers`，直接落盘 |
| 歌词 | `lyric(uid, ctx)` | LRC 已解析为 `lines[{t,text}]`，元信息已剔除 |
| 兜底音源 | `onlineSearch(uid)` / `onlinePrepare(bvid, uid)` | 第三方完整音轨检索与落地 |

```js
const { createMusicSdk } = require('./sdk');
const sdk = createMusicSdk();            // 可传 { config } 注入测试配置

const found = await sdk.search({ keywords: '晴天', source: 'all' }, ctx);
const [item] = found.items;

const audio = await sdk.resolve(item.uid, 320, ctx);
// → { url, br, size, ext, trial, trialSec, filename, headers, alternatives }
//   url      给播放器直接播
//   filename 给 Content-Disposition / 本地落盘用（试听会带「（试听60秒）」）
//   headers  直连 CDN 要带的 Referer / UA

await fetch(audio.url, { headers: audio.headers });          // 下载
await sdk.lyric(item.uid, ctx);                              // 歌词
sdk.onlineSearch(item.uid); sdk.onlinePrepare('BV1xx', item.uid);
sdk.health(); sdk.sources(); sdk.neteaseCore(); sdk.prune();
```

**门面不暴露内部结构**：`trackIndex / registry / searchService / resolver / onlineSource`
都是私有实现，`web/` 里一处都没有引用（`grep sdk.trackIndex` 应为空）。
宿主需要的一切（文件名、请求头、曲目展示信息）都由语义化方法的返回值提供。

`web/app.js` 的全部装配代码只有：

```js
const sdk = createMusicSdk({ config });
app.use('/api', createSearchRoutes({ sdk, store }));   // 路由拿到的就是 sdk
app.use('/', createSystemRoutes({ sdk }));
```

## 网易云移植策略

### 为什么是「进程内」而不是再起一个服务

上游每个接口本质是一个纯函数：

```js
module(query, request) → Promise<{ status, body, cookie }>
```

唯一让它「必须是个 HTTP 服务」的，是 express 里做的三件准备工作：解析 cookie、
注入客户端 IP、把 Set-Cookie 写回。把这三件事自己做掉，就能直接 require 上游模块。

| 方案 | 进程 | 端口 | 开销 | 调试完整性 |
|---|---|---|---|---|
| 原方案（两个服务） | 2 | 2 | 每次调用一次本机 HTTP | 全量 351 接口 |
| **进程内调用（现在）** | 1 | 1 | 函数调用，无网络 | 全量 351 接口（另挂 `/api/ne`） |

### 三层隔离

1. **物理隔离**：上游代码全在 `sdk/vendor/netease/`，文件名与目录结构不改，升级时整目录替换
2. **调用隔离**：`sdk/providers/netease/core.js` 是唯一入口，负责补 `/tmp/anonymous_token`、
   按目录名现算「路由 → 模块」表、注入 IP、把上游 `throw answer` 的怪癖归一成 `AppError`
3. **HTTP 隔离**：`web/http/netease-gateway.js` 把 351 个接口挂到 `/api/ne` 独立命名空间，
   与 `/api/*` 完全分开，`NETEASE_GATEWAY=0` 可整体关掉

### 升级上游

```bash
# 1) 整目录替换（保持文件名与目录结构）
cp -r <新版本>/module <新版本>/util sdk/vendor/netease/
cp <新版本>/main.js <新版本>/generateConfig.js <新版本>/LICENSE sdk/vendor/netease/

# 2) 重建哈希清单 → 3) 校验 + 回归
npm run vendor:manifest && npm run vendor:check && npm run test:all
```

### 双模式

`NETEASE_MODE=inprocess`（默认）走内置内核；`NETEASE_MODE=http` 时指向一个独立的
NeteaseCloudMusicApi 进程，用于对比排查。`client.js` 对上层暴露同一个 `get()`，
Provider 不感知模式差异。

## 账号归属：无状态转发

**服务端不持有任何音源账号。** 酷狗 / 网易云的登录态由客户端扫码或手机号验证码登录
获得并长期保存，每次请求带上来，服务端用它参与上游签名后立即丢弃。

```
App ──扫码 / 手机号验证码──> 服务端代理 ──> 上游
      <───── cookie 串（客户端存 Keychain，两种登录方式等价）
App ──请求 + cookie──> 服务端 ──用该 cookie 签名──> 上游（返回该用户的音质权限）
```

手机号登录的实现要点（两个音源差异集中在这一层，宿主无感）：

- 酷狗：复用 `module/captcha_sent.js` + `module/login_cellphone.js`；登录请求必须带
  设备 MID/GUID/DEV，`dfid` 为占位符时应删除让上游自行生成，否则设备身份可疑
- 网易云：走内核 `/captcha/sent` + `/login/cellphone`，cookie 只出现在 `Set-Cookie`，
  因此 `NeteaseClient.request()` 保留响应头（`get()` 会丢掉）
- 上游把「验证码错误」当业务码返回（酷狗 20020 / 网易云 503），必须翻译成 400，
  否则 App 只能提示「服务器错误」，用户不知道该重收验证码

关键实现：

- `KugouSession.fromCookie(config, raw)` / `NeteaseClient.fromCookie(config, raw)`
  由 cookie 即时构造，`persist=false`、不读不写磁盘
- 设备 MID 由 cookie 串 MD5 派生，保证同一 cookie 恒定同一"设备"，避免风控
- `provider.withSession(cookie)` 返回绑定该会话的能力视图
- 缓存分层：**搜索/歌词跨会话共享**（与账号无关），**取链每会话独立**（防串链）
- `KUGOU_STATELESS=1`（默认）时宿主会话不读 `data/account.json`，`healthz.accounts` 应为全 false

为什么这样更合理：

| | 服务端持账号 | 客户端持账号（现在） |
|---|---|---|
| 谁开会员谁受益 | 一个账号全站共享，等于共享会员 | 每个 App 用户自己的权限 |
| 风控风险 | 多设备共用同一 mid，易被判定异常 | 每人一套设备指纹 |
| 账号过期 | 全站一起挂，需人工重扫 | 只有那个用户提示重登 |
| 合规 | 服务器存他人凭证 | 凭证不出用户设备 |

HTTP 层提供了三种携带方式（header / base64 query / 内存短令牌），
详见 `API.md`。短令牌只解决"播放器 URL 放不下几KB cookie"，不改变无状态语义。

## 请求链路

```
GET /api/search?q=&source=kugou|netease|all
  → web/routes/search.js  （参数校验）
  → sdk.search()          （聚合 / 交错合并 / 登记索引）

GET /api/stream?uid=&br=
  → sdk.getTrack() → sdk.resolve()   （provider 取链 + 替代版本）
  → web/http/media.js proxyUpstreamAudio()（带 provider.headers 代理）

GET /api/ne/<上游路由>?...
  → web/http/netease-gateway.js → sdk/providers/netease/core → vendor/module
```

## 统一契约

**Track（曲目）**

```js
{
  uid: 'kugou:HASH:AUDIOID' | 'netease:SONGID',  // 前缀即 provider id
  provider, sourceId,
  title, artist, album, durationSec, cover, rawImage,
  payType, privilege, hasHQ, hasSQ,
  native: { ...原始字段 }        // provider 私有，其他层不读
}
```

**AudioSource（取链）**

```js
{ url, br, size, ext, trial?, trialSec?, provider, alternatives: [Track] }
```

**Provider 契约**

```js
{
  id, label, enabled, capabilities, headers,
  search({ keywords, page, limit }) → { total, items },
  resolveAudio(track, br)           → AudioSource,
  lyric(track)                      → { lrc, synced, title, artist },
  findFreeAlternatives?(track)      → [Track],
  auth?: { status, qr, check, logout, verify }
}
```

## 新增一个音源

1. 写 `sdk/providers/qq/provider.js`，实现上面的契约
2. 在 `sdk/index.js` 的 `createMusicSdk()` 里 `registry.register(...)` 一行
3. `sdk/config.js` 补 `qq: {...}` 配置段

前端音源切换器读 `/api/sources`，自动出现新选项 —— `registry.describe()` 是动态生成的。

## 启动与自测

```bash
node web/server.js                  # → http://127.0.0.1:3200（API + 前端）
                                    # → http://127.0.0.1:3200/api/ne（上游全量接口）

npm test          # 单元（离线）：文本/缓存/注册表/搜索聚合/内核路由表/Provider 契约
npm run test:api  # 装配（离线）：路由挂载、命名空间隔离、网关、错误码
npm run test:live # 联机：双音源真实搜索/取链/歌词（SKIP_LIVE=1 跳过）
npm run test:all  # 全部 44 用例
npm run vendor:check
```

## 配置项

| 环境变量 | 默认值 | 归属 | 说明 |
|---|---|---|---|
| `WEB_PORT` | 3200 | web | 服务端口 |
| `WEB_HOST` | 127.0.0.1 | web | 监听地址 |
| `MUSIC_DATA_DIR` | `<项目>/data` | sdk | 缓存目录（无状态模式下不含账号） |
| `KUGOU_STATELESS` | `1` | sdk | 服务端不持有酷狗账号（客户端携带 cookie） |
| `NETEASE_STATELESS` | `1` | sdk | 服务端不持有网易云账号 |
| `SESSION_TOKEN_TTL` | `1800` | web | 播放器短令牌有效期（秒） |
| `NETEASE_MODE` | `inprocess` | sdk | `inprocess` 内置内核 / `http` 外部进程 |
| `NETEASE_API_BASE` | `http://127.0.0.1:3000` | sdk | 仅 `http` 模式使用 |
| `NETEASE_ENABLED` | `1` | sdk | 是否启用网易云音源 |
| `NETEASE_CALL_IP` | `116.25.146.177` | sdk | 透传给上游的客户端 IP |
| `NETEASE_GATEWAY` | `1` | web | 是否挂载 `/api/ne` 全量接口 |
| `NETEASE_GATEWAY_PATH` | `/api/ne` | web | 网关前缀 |
| `NETEASE_GATEWAY_CACHE` | `120` | web | 网关缓存秒数，`0` 关闭 |
| `ONLINE_SOURCE` | `1` | sdk | 是否启用第三方完整音源 |
| `ONLINE_TRANSCODE` | `0` | sdk | `1` 时转 mp3（依赖 ffmpeg） |
| `ONLINE_CACHE_DAYS` | `14` | sdk | 音源缓存保留天数 |
| `KUGOU_COOKIE` | 空 | sdk | 直接注入酷狗 cookie 串 |

## 回滚

- 旧单文件实现：`node legacy/server.legacy.js`（端口 3200，独立可用）
- 回到「服务端持账号」模式：`KUGOU_STATELESS=0 NETEASE_STATELESS=0`（读 `data/account.json`）
- 网易云回退独立进程：`NETEASE_MODE=http NETEASE_API_BASE=http://127.0.0.1:3999`
- 关闭网易云：`NETEASE_ENABLED=0`；关闭上游网关：`NETEASE_GATEWAY=0`

'use strict';

/**
 * SDK 配置（核心服务层，不含任何 HTTP 宿主概念）。
 *
 * 约定：所有可调项支持环境变量覆盖，代码里不出现散落的魔法数字。
 * 这里出现的都是「音乐服务本身」需要的东西：数据目录、缓存策略、
 * 各音源参数、第三方音源参数。
 *
 * HTTP 宿主（端口、静态目录、网关挂载路径）的配置在 web/config.js。
 */

const path = require('node:path');

// 统一在这里加载 .env，保证 SDK 与宿主读到的都是同一份配置
require('dotenv').config({ path: path.resolve(__dirname, '..', '.env') });

const SDK_DIR = __dirname;
const PROJECT_DIR = path.resolve(SDK_DIR, '..');
// 运行时数据：登录态、曲目缓存、第三方音源落地文件
const DATA_DIR = process.env.MUSIC_DATA_DIR
  ? path.resolve(process.env.MUSIC_DATA_DIR)
  : path.join(PROJECT_DIR, 'data');

const config = {
  paths: {
    data: DATA_DIR,
    cache: path.join(DATA_DIR, 'cache'),
    account: path.join(DATA_DIR, 'account.json'),
    cookie: path.join(DATA_DIR, 'cookie.txt'),
  },

  // 音质：数字 br → 各家质量标识，由 provider 自行映射
  quality: {
    byBr: { 128: '128', 192: '320', 320: '320', 740: 'flac', 999: 'flac' },
    order: {
      flac: ['flac', '320', '128'],
      320: ['320', '128'],
      128: ['128'],
    },
  },

  caches: {
    searchTtlMs: 5 * 60_000,
    urlTtlMs: 3 * 60_000,
    lyricTtlMs: 30 * 60_000,
    onlineSearchTtlMs: 10 * 60_000,
    maxEntries: 500,
  },

  library: {
    maxTracks: 2000,
  },

  // 搜索结果排序策略（聚合层，纯本地重排，不增加上游请求）
  ranking: {
    // 是否开启排序：0 关闭（保留上游/交错原始顺序）
    enabled: process.env.RANKING_ENABLED !== '0',
    // paid-first：付费(payType>0)曲目排前面；none：不排序
    mode: process.env.RANKING_MODE || 'paid-first',
  },

  kugou: {
    platform: process.env.platform || 'lite',
    webgl: process.env.KUGOU_API_WEBGL || '',
    dev: process.env.KUGOU_API_DEV || '',
    mac: process.env.KUGOU_API_MAC || '02:00:00:00:00:00',
    // 歌词候选最多验证几个，避免过多上游请求
    lyricCandidateLimit: 4,
    // 歌词格式优先级：krc 逐字（默认）→ lrc 逐行回退；设为 'lrc' 则只按行级优先
    lyricFormat: process.env.KUGOU_LYRIC_FORMAT === 'lrc' ? 'lrc' : 'krc',
    // 生成设备指纹用的「客户端 IP」，酷狗只是占位，不参与校验
    callIp: process.env.WEB_CALL_IP || '127.0.0.1',
    // 无状态模式：服务端不持有账号，登录态由客户端每次请求携带
    stateless: process.env.KUGOU_STATELESS !== '0',
  },

  netease: {
    // 接入方式：
    //   inprocess —— 直接调用 sdk/vendor/netease 里的上游内核（默认，单进程）
    //   http      —— 请求独立的 NeteaseCloudMusicApi 进程（兼容旧部署 / 对比排查）
    mode: process.env.NETEASE_MODE === 'http' ? 'http' : 'inprocess',
    // 仅 http 模式使用；compose 部署时指向服务名
    baseUrl: (process.env.NETEASE_API_BASE || 'http://127.0.0.1:3000').replace(/\/+$/, ''),
    timeoutMs: Number(process.env.NETEASE_TIMEOUT_MS || 12_000),
    enabled: process.env.NETEASE_ENABLED !== '0',
    // 上游要求透传客户端 IP（部分地区/接口会校验）；留空则自动生成随机国内 IP，避免共用公共示例 IP 触发 406 频控
    callIp: process.env.NETEASE_CALL_IP || '',
    // 无状态模式：服务端不持有账号，登录态由客户端携带
    stateless: process.env.NETEASE_STATELESS !== '0',
  },

  // 第三方完整音源（B站）
  online: {
    enabled: process.env.ONLINE_SOURCE !== '0',
    cacheDays: Number(process.env.ONLINE_CACHE_DAYS || 14),
    transcode: process.env.ONLINE_TRANSCODE === '1',
    maxCandidates: 4,
    // 时长容差：与原曲相差超过该秒数即判定不是同一首
    durationTolerance: 10,
    userAgent:
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  },
};

module.exports = config;

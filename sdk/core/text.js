'use strict';

/**
 * 文本处理工具：标题归一化、文件名生成、时长解析、LRC 元信息。
 *
 * 这些函数在搜索匹配、歌词校验、替代版本筛选中反复用到，
 * 统一放在这里保证口径一致（比如「括号内容一律忽略」）。
 */

/** 去掉括号类附加信息：(Live)（伴奏）[Remix]【纯音乐】 */
const BRACKET_RE = /[（(【\[〔<][^）)】\]〕>]*[）)】\]〕>]/g;
/** 标点与空白 */
const PUNCT_RE = /[\s\-_·、,，.。!！?？'"“”‘’/\\|｜~]+/g;

/**
 * 归一化用于匹配的键：小写、去括号内容、去标点空白。
 * 例："晴天 (Live)" → "晴天"
 */
function normalizeKey(input) {
  return String(input || '')
    .toLowerCase()
    .replace(BRACKET_RE, '')
    .replace(PUNCT_RE, '');
}

/** 封面 URL 规格化：把上游模板里的 {size} 占位替换为实际尺寸 */
function coverUrl(image, size = 480) {
  return String(image || '').replace('{size}', String(size));
}

/** 生成安全的下载文件名 */
function buildFilename(artist, title, ext) {
  const a = String(artist || '').trim();
  const t = String(title || '').trim();
  const base = a ? `${a} - ${t}` : t;
  const safe = base.replace(/[\\/:*?"<>|\r\n]+/g, '_').trim() || 'track';
  return `${safe}.${ext || 'mp3'}`;
}

/** 从 URL/文件名猜测扩展名 */
function guessExt(name, fallback = 'mp3') {
  const m = /\.([a-z0-9]{2,5})(?:\?|$)/i.exec(String(name || ''));
  return m ? m[1].toLowerCase() : fallback;
}

/** "4:30" / "1:02:30" → 秒 */
function parseClock(input) {
  const parts = String(input || '')
    .split(':')
    .map(Number);
  if (!parts.length || parts.some((n) => Number.isNaN(n))) return 0;
  return parts.reduce((acc, v) => acc * 60 + v, 0);
}

/** 去掉搜索高亮标签与 HTML 实体 */
function stripTags(input) {
  return String(input || '')
    .replace(/<[^>]+>/g, '')
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .trim();
}

/** 从 LRC 文本读取 [ti:] / [ar:] / [al:] 元信息 */
function parseLrcMeta(lrc) {
  const meta = {};
  const re = /\[(ti|ar|al|by):([^\]]*)\]/gi;
  let m;
  while ((m = re.exec(String(lrc || '')))) meta[m[1].toLowerCase()] = m[2].trim();
  return meta;
}

/**
 * LRC 里合法的元信息标签名（白名单）。
 *
 * 必须用白名单而非「任意 [xx:yy]」：歌词正文也可能以方括号开头
 * （如 `[和声]`、`[Rap]`），用通配会把真歌词一并删掉。
 */
const LRC_META_KEYS = new Set([
  'id', 'ar', 'ti', 'al', 'by', 'au', 're', 've', 'length', 'offset',
  'hash', 'sign', 'qq', 'total', 'kana', 'language', 'author', 'tool', 'encoding', 'lrclink', 'org',
]);

/** 时间轴标签：[mm:ss] / [mm:ss.xx] / [mm:ss.xxx] / [mm:ss:xx] */
const LRC_TIME_RE = /\[(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?\]/g;
/** 单个标签的通用形态，用于判断整行是否只有标签 */
const LRC_TAG_RE = /\[([^\]]*)\]/g;

/** 清掉不可见字符：BOM、零宽空格、方向控制符 */
function stripInvisible(input) {
  return String(input || '').replace(/[\uFEFF\u200B-\u200F\u202A-\u202E\u2060]/g, '');
}

/**
 * 解析 LRC 为结构化歌词行。
 *
 * 上游（酷狗 / 网易云）返回的 LRC 混着两类行：
 *  1) 元信息行 `[ti:xx] [ar:xx] [hash:xx] [offset:0] ...` —— 不是歌词
 *  2) 正文行 `[00:12.34]歌词` —— 时间标签还可能一行多个（合唱/循环段）
 *
 * 这里一次性处理干净，返回结构供 API 和客户端直接消费，
 * 免得每个客户端各写一套正则、各踩一遍坑。
 *
 * @param {string} lrc
 * @returns {{
 *   synced: boolean,
 *   meta: Record<string, string>,
 *   lines: Array<{ t: number|null, text: string }>,
 *   plain: string,
 * }}
 */
function parseLrc(lrc) {
  const text = stripInvisible(lrc).replace(/\r\n?/g, '\n').replace(/\n+$/, '');
  const meta = {};
  /** @type {Array<{t: number|null, text: string, i: number}>} */
  const rows = [];

  text.split('\n').forEach((rawLine, i) => {
    const line = rawLine.trim();
    if (!line) return;

    // 提取所有时间标签，并记下最后一个标签结束位置
    const times = [];
    let lastEnd = 0;
    LRC_TIME_RE.lastIndex = 0;
    let m;
    while ((m = LRC_TIME_RE.exec(line))) {
      const min = Number(m[1]);
      const sec = Number(m[2]);
      const frac = m[3] ? Number(m[3].padEnd(3, '0')) : 0;
      times.push(min * 60 + sec + frac / 1000);
      lastEnd = LRC_TIME_RE.lastIndex;
    }

    // 去掉时间标签后剩下的内容
    const body = line.slice(lastEnd).trim();

    // 判断这行是不是「只有元信息标签」
    const tags = line.match(LRC_TAG_RE) || [];
    const isMetaOnly =
      tags.length > 0 &&
      tags.every((tag) => {
        const inner = tag.slice(1, -1);
        const idx = inner.indexOf(':');
        if (idx < 0) return false;
        return LRC_META_KEYS.has(inner.slice(0, idx).trim().toLowerCase());
      }) &&
      // 正文里不能再有别的内容（`[ar:xx] 真歌词` 这种要保留正文）
      body.replace(LRC_TAG_RE, '').trim() === '';

    if (isMetaOnly) {
      for (const tag of tags) {
        const inner = tag.slice(1, -1);
        const idx = inner.indexOf(':');
        meta[inner.slice(0, idx).trim().toLowerCase()] = inner.slice(idx + 1).trim();
      }
      return;
    }

    if (!body) return; // 只有时间标签没有文字（纯时间轴占位）

    if (!times.length) {
      rows.push({ t: null, text: body, i });
      return;
    }
    for (const t of times) rows.push({ t, text: body, i });
  });

  // 排序：有时间的按时间升序（同一时刻保持原顺序），无时间的保持原顺序排在最后
  const timed = rows.filter((r) => r.t != null).sort((a, b) => a.t - b.t || a.i - b.i);
  const untimed = rows.filter((r) => r.t == null).sort((a, b) => a.i - b.i);
  const lines = [...timed, ...untimed].map(({ t, text: body }) => ({ t, text: body }));

  return {
    synced: timed.length > 0,
    meta,
    lines,
    plain: lines.map((l) => l.text).join('\n'),
    // 重建的干净 LRC：无元信息标签，[offset] 已折算进时间轴。
    // 老播放器/原生 App 的歌词控件只认 LRC 字符串，直接甩原始响应会把
    // [ti:] [hash:] 这类标签当歌词显示——那正是之前截图里的「乱码」。
    lrc: buildLrc(lines, meta.offset),
  };
}

/**
 * 把结构化歌词行重建为 LRC 字符串。
 *
 * - 元信息行不再输出（调用方已有 meta 对象）
 * - offset 折算进时间戳，避免丢掉 [offset:] 后歌词整体错位
 * - 时间戳按厘秒四舍五入后再拆分钟，杜绝 `[00:60.00]` 这种非法值
 *
 * @param {Array<{t: number|null, text: string}>} lines
 * @param {string|number} [offsetMs] LRC 规范中 offset 单位为毫秒，正值表示歌词提前
 * @returns {string}
 */
function buildLrc(lines, offsetMs) {
  const shift = (Number(offsetMs) || 0) / 1000;
  const stamp = (sec) => {
    const cs = Math.max(0, Math.round((sec - shift) * 100));
    const min = Math.floor(cs / 6000);
    const rest = ((cs % 6000) / 100).toFixed(2).padStart(5, '0');
    return `[${String(min).padStart(2, '0')}:${rest}]`;
  };
  return lines
    .map((l) => (l.t == null ? l.text : `${stamp(l.t)}${l.text}`))
    .join('\n');
}

/** 是否包含同步时间轴（逐行歌词） */
function isSyncedLrc(lrc) {
  return /\[\d{1,3}:\d{2}/.test(String(lrc || ''));
}

/** 字符串二元组集合，用于模糊相似度 */
function bigrams(str) {
  const set = new Set();
  for (let i = 0; i < str.length - 1; i += 1) set.add(str.slice(i, i + 2));
  return set;
}

/** 二元组重合率（Dice 系数），0~1 */
function similarity(a, b) {
  const sa = bigrams(a);
  const sb = bigrams(b);
  if (!sa.size || !sb.size) return 0;
  let inter = 0;
  for (const g of sa) if (sb.has(g)) inter += 1;
  return (2 * inter) / (sa.size + sb.size);
}

/**
 * 判断候选是否与曲目「像同一首」。
 *
 * 酷狗歌词候选的 song/singer 字段并不可靠（常互换），因此调用方传入的多个
 * 字段都会参与比对：任一字段与歌名互相包含、或相似度达标即算命中。
 *
 * @param {{title: string, artist?: string}} track
 * @param {{song?: string, singer?: string}} cand
 */
function matchesTrack(track, cand) {
  const tTitle = normalizeKey(track.title);
  const tArtist = normalizeKey(track.artist);
  const fields = [normalizeKey(cand.song), normalizeKey(cand.singer)].filter(Boolean);
  if (!fields.length) return false;

  const includesEither = (target) =>
    Boolean(target) && fields.some((f) => f.includes(target) || target.includes(f));

  if (includesEither(tTitle)) return true;
  if (tTitle && fields.some((f) => similarity(tTitle, f) >= 0.5)) return true;
  if (includesEither(tArtist)) return true;
  return false;
}

module.exports = {
  normalizeKey,
  buildFilename,
  guessExt,
  parseClock,
  stripTags,
  parseLrcMeta,
  parseLrc,
  buildLrc,
  isSyncedLrc,
  similarity,
  matchesTrack,
  coverUrl,
};

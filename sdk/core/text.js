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
  isSyncedLrc,
  similarity,
  matchesTrack,
  coverUrl,
};

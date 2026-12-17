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

/** 从 LRC / KRC 文本读取元信息标签（支持 [ti:] [ar:] [al:] [by:] [offset:] 等白名单标签） */
function parseLrcMeta(lrc) {
  const meta = {};
  const re = /\[([a-zA-Z]+):([^\]]*)\]/g;
  let m;
  while ((m = re.exec(String(lrc || '')))) {
    const key = m[1].toLowerCase();
    if (LRC_META_KEYS.has(key)) meta[key] = m[2].trim();
  }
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
/** 增强型 LRC 行内逐字标签：<mm:ss.xx> */
const ENHANCED_WORD_TAG_RE = /<\d{1,3}:\d{1,2}(?:[.:]\d{1,3})?>/g;
/** 单个标签的通用形态，用于判断整行是否只有标签 */
const LRC_TAG_RE = /\[([^\]]*)\]/g;

/** 浮点秒保留 3 位小数，避免 JSON 出现 0.16000000000000003 抖动 */
function roundSec(sec) {
  return Math.round(Math.max(0, Number(sec) || 0) * 1000) / 1000;
}

/**
 * 解析网易云新版歌词头部常见的 JSON 制作人员行：
 *   {"t":0,"c":[{"tx":"作曲: "},{"tx":"陈小霞","li":"..."}]}
 * 返回 { t: number|null, text: string }；不是 JSON 制作行时返回 null。
 */
function parseNeteaseJsonCreditLine(line) {
  if (!line || line[0] !== '{' || line[line.length - 1] !== '}') return null;
  let obj;
  try {
    obj = JSON.parse(line);
  } catch {
    return null;
  }
  if (!obj || typeof obj !== 'object' || !Array.isArray(obj.c)) return null;
  const text = obj.c
    .map((part) => (part && typeof part.tx === 'string' ? part.tx : ''))
    .join('')
    .trim();
  const t = typeof obj.t === 'number' && Number.isFinite(obj.t) ? roundSec(obj.t / 1000) : null;
  return { t, text };
}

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

    // 网易云 JSON 制作人员行（如 {"t":0,"c":[{"tx":"作曲: "},{"tx":"陈小霞"}]}）
    const neCredit = parseNeteaseJsonCreditLine(line);
    if (neCredit) {
      if (neCredit.text) rows.push({ t: neCredit.t, text: neCredit.text, i });
      return;
    }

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

    // 去掉时间标签后剩下的内容（若混有增强型 <mm:ss.xx> 标签，剥离后留干净正文）
    const body = line.slice(lastEnd).replace(ENHANCED_WORD_TAG_RE, '').trim();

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

  // 统一把 [offset:] 折算进 lines[].t，保证 lines / lrc 时间轴口径完全一致
  const shiftSec = (Number(meta.offset) || 0) / 1000;
  // 排序：有时间的按时间升序（同一时刻保持原顺序），无时间的保持原顺序排在最后
  const timed = rows
    .filter((r) => r.t != null)
    .sort((a, b) => a.t - b.t || a.i - b.i)
    .map((r) => ({ t: roundSec(r.t - shiftSec), text: r.text }));
  const untimed = rows
    .filter((r) => r.t == null)
    .sort((a, b) => a.i - b.i)
    .map((r) => ({ t: null, text: r.text }));
  const lines = [...timed, ...untimed];

  return {
    synced: timed.length > 0,
    meta,
    lines,
    plain: lines.map((l) => l.text).join('\n'),
    // 重建的干净 LRC：无元信息标签，[offset] 已折算进时间轴。
    // 老播放器/原生 App 的歌词控件只认 LRC 字符串，直接甩原始响应会把
    // [ti:] [hash:] 这类标签当歌词显示——那正是之前截图里的「乱码」。
    lrc: buildLrc(lines, 0),
  };
}

/** 格式化为 mm:ss.xx（按厘秒四舍五入后再拆分钟，杜绝 00:60.00） */
function formatLrcClock(sec, shiftSec = 0) {
  const cs = Math.max(0, Math.round((sec - shiftSec) * 100));
  const min = Math.floor(cs / 6000);
  const rest = ((cs % 6000) / 100).toFixed(2).padStart(5, '0');
  return `${String(min).padStart(2, '0')}:${rest}`;
}

/**
 * 把结构化歌词行重建为标准逐行 LRC 字符串（兼容所有老播放器）。
 *
 * - 元信息行不再输出（调用方已有 meta 对象）
 * - offset 可选折算进时间戳，避免丢掉 [offset:] 后歌词整体错位
 * - 时间戳按厘秒四舍五入后再拆分钟，杜绝 `[00:60.00]` 这种非法值
 *
 * @param {Array<{t: number|null, text: string}>} lines
 * @param {string|number} [offsetMs] LRC 规范中 offset 单位为毫秒，正值表示歌词提前
 * @returns {string}
 */
function buildLrc(lines, offsetMs = 0) {
  const shift = (Number(offsetMs) || 0) / 1000;
  return lines
    .map((l) => (l.t == null ? l.text : `[${formatLrcClock(l.t, shift)}]${l.text}`))
    .join('\n');
}

/**
 * 把带 words[] 的结构化逐字歌词重建为标准增强型 LRC（Enhanced LRC）：
 *   [00:15.00]<00:15.00>如<00:15.30>果<00:15.48>那...<00:18.76>
 *
 * 与 Android `EnhancedLrcParser` 及 C++ `lyrics_panel.cpp` 精确对齐：
 * - 每词前输出绝对开始时间 `<mm:ss.xx>`，词间存在 >= 50ms 停顿及行尾自动补闭合 `<end_ts>`，
 *   防止末字在长间奏期间拖慢爬行；
 * - 强制单调非递减时间戳，避免上游偶发重叠导致解析回退；
 * - 无 words[] 的行（如制作人信息行）自动退化为普通 `[mm:ss.xx]文本`。
 *
 * @param {Array<{t: number|null, text: string, words?: Array<{char: string, t: number, dur?: number}>}>} lines
 * @param {string|number} [offsetMs]
 * @returns {string}
 */
function buildEnhancedLrc(lines, offsetMs = 0) {
  const shift = (Number(offsetMs) || 0) / 1000;
  return lines
    .map((l) => {
      if (l.t == null) return l.text;
      const lineTag = `[${formatLrcClock(l.t, shift)}]`;
      if (!Array.isArray(l.words) || !l.words.length) {
        return `${lineTag}${l.text}`;
      }
      let out = lineTag;
      let cursorSec = Math.max(0, l.t - shift);
      for (let i = 0; i < l.words.length; i += 1) {
        const w = l.words[i];
        const rawStart = Math.max(0, (Number(w.t) || 0) - shift);
        const startSec = Math.max(cursorSec, rawStart);
        const durSec = Math.max(0, Number(w.dur) || 0);
        const endSec = startSec + durSec;
        out += `<${formatLrcClock(startSec, 0)}>${w.char}`;
        cursorSec = startSec;

        const next = l.words[i + 1];
        if (!next) {
          if (durSec > 0) {
            out += `<${formatLrcClock(endSec, 0)}>`;
          }
        } else {
          const nextStart = Math.max(0, (Number(next.t) || 0) - shift);
          // 词间存在明显停顿（>= 50ms）时输出闭合时间戳，精确截断前词尾音
          if (durSec > 0 && nextStart - endSec >= 0.05) {
            out += `<${formatLrcClock(endSec, 0)}>`;
            cursorSec = endSec;
          }
        }
      }
      return out;
    })
    .join('\n');
}

/** 是否包含同步时间轴（逐行歌词） */
function isSyncedLrc(lrc) {
  return /\[\d{1,3}:\d{2}/.test(String(lrc || ''));
}

/**
 * 酷狗 KRC 逐字歌词解析。
 *
 * KRC 与 LRC 的差异：LRC 只有行级 `[mm:ss.xx]`，KRC 每个字都带时间：
 *   [行开始ms,行持续ms]<字偏移ms,字持续ms,标记>字<字偏移ms,字持续ms,标记>字...
 * 其中「字偏移」是相对「行开始」的偏移，需相加得到绝对时间（秒）。
 *
 * 解析结果在 LRC 的结构基础上，给每行多加 `dur`（行持续秒）和
 * `words: [{ char, t, dur }]`（逐字：文字、绝对开始秒、持续秒），
 * 前端据此实现卡拉OK式逐字高亮。`[offset:]` 已统一折算进 lines[].t、words[].t、lrc 与 enhancedLrc。
 *
 * @param {string} krc
 * @returns {{synced: boolean, meta: object, lines: Array, plain: string, lrc: string, enhancedLrc: string, krc: string}}
 */
const KRC_LINE_RE = /^\[(\d+),(\d+)\](.*)$/;
const KRC_WORD_RE = /<(\d+),(\d+),(\d*)>((?:(?!<\d+,\d+,\d*>).)*)/g;

/** 提取 [offset:xxx]，酷狗KRC 的 offset 单位为毫秒，正值=歌词提前 */
function extractOffset(text) {
  const m = /\[offset:([+-]?\d+)\]/i.exec(String(text || ''));
  return m ? Number(m[1]) : 0;
}

/** 是否 KRC 逐字歌词（含 <ms,ms,标记>字 结构） */
function isKrc(text) {
  return /<\d+,\d+,\d*>[^<]/.test(String(text || ''));
}

function parseKrc(krc) {
  const text = stripInvisible(krc).replace(/\r\n?/g, '\n').replace(/\n+$/, '');
  const meta = parseLrcMeta(text);
  const offset = extractOffset(text);
  if (meta.offset == null && /\[offset:/i.test(text)) {
    meta.offset = String(offset);
  }
  const shiftSec = offset / 1000;
  /** @type {Array<{t:number,dur:number,text:string,words:Array<{char:string,t:number,dur:number}>}>} */
  const lines = [];

  text.split('\n').forEach((rawLine) => {
    const line = rawLine.trim();
    if (!line) return;
    const lm = KRC_LINE_RE.exec(line);
    if (!lm) return; // 元信息行或非时间行，跳过

    const rawLineStartSec = Number(lm[1]) / 1000;
    const lineDurSec = roundSec(Number(lm[2]) / 1000);
    const rest = lm[3];

    const words = [];
    KRC_WORD_RE.lastIndex = 0;
    let wm;
    while ((wm = KRC_WORD_RE.exec(rest))) {
      const char = wm[4];
      if (!char) continue; // 空字（占位/分隔符）跳过
      words.push({
        char,
        t: roundSec(rawLineStartSec + Number(wm[1]) / 1000 - shiftSec), // 字偏移相对行开始 → 绝对秒（已折算 offset）
        dur: roundSec(Number(wm[2]) / 1000),
      });
    }
    if (!words.length) return;

    lines.push({
      t: roundSec(rawLineStartSec - shiftSec),
      dur: lineDurSec,
      text: words.map((w) => w.char).join(''),
      words,
    });
  });

  lines.sort((a, b) => a.t - b.t);

  return {
    synced: lines.length > 0,
    meta,
    lines,
    plain: lines.map((l) => l.text).join('\n'),
    lrc: buildLrc(lines, 0),
    enhancedLrc: buildEnhancedLrc(lines, 0),
    krc: text,
  };
}

/**
 * 网易云 YRC 逐字歌词解析（来自 `/lyric/new` 的 `yrc.lyric`）。
 *
 * 与酷狗 KRC 的关键差异：
 *   [行开始ms,行持续ms](字绝对开始ms,字持续ms,标记)字(字绝对开始ms,字持续ms,标记)字...
 * 网易云的词时间戳是**绝对毫秒**（不是相对行开始的偏移），且头部通常混有
 * JSON 格式的制作人员信息行 `{"t":0,"c":[{"tx":"作曲: "},{"tx":"陈小霞"}]}`。
 */
const YRC_LINE_RE = /^\[(\d+),(\d+)\](.*)$/;
const YRC_WORD_RE = /\((\d+),(\d+)(?:,\d*)?\)((?:(?!\(\d+,\d+(?:,\d*)?\)).)*)/g;

/** 是否网易云 YRC 逐字歌词（含 [lineMs,durMs](wordAbsMs,wordDurMs,0)字 结构） */
function isYrc(text) {
  return /^\[\d+,\d+\]\s*\(\d+,\d+(?:,\d*)?\)/m.test(String(text || ''));
}

function parseYrc(yrc) {
  const text = stripInvisible(yrc).replace(/\r\n?/g, '\n').replace(/\n+$/, '');
  const meta = parseLrcMeta(text);
  const offset = extractOffset(text);
  const shiftSec = offset / 1000;
  /** @type {Array<{t:number|null,dur?:number,text:string,words?:Array<{char:string,t:number,dur:number}>,i:number}>} */
  const rows = [];

  text.split('\n').forEach((rawLine, i) => {
    const line = rawLine.trim();
    if (!line) return;

    // 网易云头部 JSON 制作人员行 → 保留为干净行级歌词，不漏原始 JSON
    const neCredit = parseNeteaseJsonCreditLine(line);
    if (neCredit) {
      if (neCredit.text) {
        rows.push({
          t: neCredit.t == null ? null : roundSec(neCredit.t - shiftSec),
          text: neCredit.text,
          i,
        });
      }
      return;
    }

    const lm = YRC_LINE_RE.exec(line);
    if (!lm) return;

    const lineStartSec = roundSec(Number(lm[1]) / 1000 - shiftSec);
    const lineDurSec = roundSec(Number(lm[2]) / 1000);
    const rest = lm[3];

    const words = [];
    YRC_WORD_RE.lastIndex = 0;
    let wm;
    while ((wm = YRC_WORD_RE.exec(rest))) {
      const char = wm[3];
      if (!char) continue;
      words.push({
        char,
        // 网易云 YRC 词时间戳为绝对毫秒
        t: roundSec(Number(wm[1]) / 1000 - shiftSec),
        dur: roundSec(Number(wm[2]) / 1000),
      });
    }
    if (!words.length) return;

    rows.push({
      t: lineStartSec,
      dur: lineDurSec,
      text: words.map((w) => w.char).join(''),
      words,
      i,
    });
  });

  const timed = rows
    .filter((r) => r.t != null)
    .sort((a, b) => a.t - b.t || a.i - b.i)
    .map(({ i: _i, ...rest }) => rest);
  const untimed = rows
    .filter((r) => r.t == null)
    .sort((a, b) => a.i - b.i)
    .map(({ i: _i, ...rest }) => rest);
  const lines = [...timed, ...untimed];

  return {
    synced: timed.length > 0,
    meta,
    lines,
    plain: lines.map((l) => l.text).join('\n'),
    lrc: buildLrc(lines, 0),
    enhancedLrc: buildEnhancedLrc(lines, 0),
    yrc: text,
  };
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
 * 判断两个归一化歌名是否匹配（防止单字/超短串误包含另一首完全不同的歌）。
 */
function titlesMatch(a, b) {
  if (!a || !b) return false;
  if (a === b) return true;
  const minLen = Math.min(a.length, b.length);
  const maxLen = Math.max(a.length, b.length);
  if (minLen >= 2 && minLen / maxLen >= 0.45 && (a.includes(b) || b.includes(a))) {
    return true;
  }
  return minLen >= 2 && similarity(a, b) >= 0.6;
}

/**
 * 判断两个歌手字段是否兼容（任一方为空则放行，双方均非空时要求至少命中一位共同歌手）。
 */
function artistsCompatible(trackArtist, candArtist) {
  const rawA = String(trackArtist || '').trim();
  const rawB = String(candArtist || '').trim();
  if (!rawA || !rawB) return true;

  const normA = normalizeKey(rawA);
  const normB = normalizeKey(rawB);
  if (!normA || !normB) return true;
  if (normA === normB || normA.includes(normB) || normB.includes(normA)) return true;

  const splitTokens = (s) =>
    s
      .split(/[/、,&，;；+]+/)
      .map((part) => normalizeKey(part))
      .filter((t) => t.length >= 2);

  const tokensA = splitTokens(rawA);
  const tokensB = splitTokens(rawB);
  for (const ta of tokensA) {
    for (const tb of tokensB) {
      if (ta === tb || ta.includes(tb) || tb.includes(ta)) return true;
    }
  }
  return similarity(normA, normB) >= 0.5;
}

/**
 * 判断候选是否与曲目「确为同一首歌」。
 *
 * 严禁仅凭歌手名相同就放行（否则会给 A 歌塞进同歌手 B 歌的歌词！）。
 * 兼容酷狗候选偶发 song/singer 字段互换：正向或互换方向满足「歌名匹配且歌手兼容」才算命中。
 *
 * @param {{title: string, artist?: string}} track
 * @param {{song?: string, singer?: string}} cand
 */
function matchesTrack(track, cand) {
  const tTitle = normalizeKey(track.title);
  if (!tTitle) return false;
  const cSong = normalizeKey(cand.song);
  const cSinger = normalizeKey(cand.singer);
  if (!cSong && !cSinger) return false;

  if (cSong && titlesMatch(tTitle, cSong) && artistsCompatible(track.artist, cand.singer)) {
    return true;
  }
  if (cSinger && titlesMatch(tTitle, cSinger) && artistsCompatible(track.artist, cand.song)) {
    return true;
  }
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
  parseKrc,
  parseYrc,
  buildLrc,
  buildEnhancedLrc,
  isSyncedLrc,
  isKrc,
  isYrc,
  similarity,
  matchesTrack,
  coverUrl,
};

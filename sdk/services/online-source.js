'use strict';

/**
 * 第三方完整音源服务（当前实现：B站）。
 *
 * 用途：付费曲目在无会员时只能拿到试听片段，这里从公开视频站取同一首歌的
 * 完整音轨，作为「完整收听」的兜底通道。
 *
 * 设计上刻意与音源 Provider 解耦：入参只是一个 { title, artist, durationSec }，
 * 任何音源搜索到的曲目都能复用它。
 *
 * 流程：搜索 → 按时长/标题/热度打分 → 取最高码率音轨直链 → 本地缓存。
 */

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

const { TtlCache } = require('../core/cache');
const { AppError } = require('../core/errors');
const { normalizeKey, parseClock, stripTags } = require('../core/text');

const BVID_RE = /^BV[0-9A-Za-z]{8,}$/;

function createOnlineSource({ config }) {
  const cfg = config.online;
  const cacheDir = config.paths.cache;
  const searchCache = new TtlCache(config.caches.onlineSearchTtlMs, 200);
  const jobs = new Map();
  let finger = { b3: '', at: 0 };
  let ffmpegAvailable = null;

  // ---------------- B站 Web API ----------------

  async function biliFinger() {
    if (finger.b3 && Date.now() - finger.at < 6 * 3600_000) return finger.b3;
    try {
      const r = await fetch('https://api.bilibili.com/x/frontend/finger/spi', {
        headers: { 'User-Agent': cfg.userAgent },
      });
      const j = await r.json();
      const b3 = j?.data?.b_3 || '';
      if (b3) finger = { b3, at: Date.now() };
      return b3;
    } catch {
      return '';
    }
  }

  async function biliJson(url, timeoutMs = 15_000) {
    const b3 = await biliFinger();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const resp = await fetch(url, {
        signal: controller.signal,
        headers: {
          'User-Agent': cfg.userAgent,
          Referer: 'https://www.bilibili.com/',
          Cookie: b3 ? `buvid3=${b3}` : '',
        },
      });
      return await resp.json();
    } finally {
      clearTimeout(timer);
    }
  }

  /** 候选打分：标题必须含歌名；时长越接近越高；伴奏/翻唱降权 */
  function scoreCandidate(cand, track) {
    const title = normalizeKey(cand.title);
    const target = normalizeKey(track.title);
    if (!target || !title.includes(target)) return -1;

    let score = 10;
    const artist = normalizeKey(track.artist);
    if (artist && title.includes(artist)) score += 5;

    if (track.durationSec && cand.dur) {
      const diff = Math.abs(cand.dur - track.durationSec);
      if (diff > cfg.durationTolerance) return -1;
      score += Math.max(0, 6 - diff);
    }
    if (/伴奏|remix|dj版|翻唱|cover|钢琴版|吉他版|utau|ai/i.test(cand.title)) score -= 6;
    if (/mv|官方|无损|hi-?res|4k/i.test(cand.title)) score += 1;
    return score;
  }

  /**
   * 检索完整音源候选。
   * @param {{title: string, artist?: string, durationSec?: number, uid: string}} track
   */
  async function searchSources(track) {
    if (!cfg.enabled) return [];
    const cacheKey = `online|${track.uid || track.title}`;
    const cached = searchCache.get(cacheKey);
    if (cached) return cached;

    const keyword = `${track.artist || ''} ${track.title || ''}`.trim();
    if (!keyword) return [];

    let out = [];
    try {
      const b3 = await biliFinger();
      const url =
        'https://api.bilibili.com/x/web-interface/search/type?search_type=video&page=1&page_size=20&keyword=' +
        encodeURIComponent(keyword);
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 20_000);
      let json;
      try {
        const resp = await fetch(url, {
          signal: controller.signal,
          headers: {
            'User-Agent': cfg.userAgent,
            Referer: 'https://search.bilibili.com/',
            Cookie: b3 ? `buvid3=${b3}` : '',
          },
        });
        json = await resp.json();
      } finally {
        clearTimeout(timer);
      }

      if (json?.code === 0) {
        out = (json?.data?.result || [])
          .map((v) => {
            const bvid = String(v.bvid || '').trim();
            if (!BVID_RE.test(bvid)) return null;
            const dur = parseClock(v.duration);
            const cand = {
              id: bvid,
              title: stripTags(v.title),
              dur,
              uploader: String(v.author || '').trim(),
              play: Number(v.play) || 0,
              source: 'bilibili',
            };
            return { ...cand, score: scoreCandidate(cand, track) };
          })
          .filter((c) => c && c.score >= 0)
          .map((c) => {
            // 播放量作为次一级信号
            const bonus = c.play > 1_000_000 ? 2 : c.play > 100_000 ? 1 : 0;
            return { ...c, score: c.score + bonus };
          })
          .sort((a, b) => b.score - a.score)
          .slice(0, cfg.maxCandidates)
          .map(({ score, play, ...rest }) => rest);
      }
    } catch {
      out = [];
    }
    searchCache.set(cacheKey, out);
    return out;
  }

  /** 取某视频最高码率音轨直链 */
  async function audioSource(bvid) {
    const view = await biliJson(`https://api.bilibili.com/x/web-interface/view?bvid=${bvid}`);
    if (view?.code !== 0) throw new AppError('获取视频信息失败', 502);
    const cid = view?.data?.cid;
    if (!cid) throw new AppError('该视频未找到音轨', 404);

    const play = await biliJson(
      `https://api.bilibili.com/x/player/playurl?bvid=${bvid}&cid=${cid}&fnval=16&fourk=1`
    );
    if (play?.code !== 0) throw new AppError('获取播放地址失败', 502);

    const audios = (play?.data?.dash?.audio || [])
      .slice()
      .sort((a, b) => (b.bandwidth || 0) - (a.bandwidth || 0));
    const best = audios[0];
    const url = best?.baseUrl || best?.base_url;
    if (!url) throw new AppError('该视频无独立音轨', 404);

    return {
      url,
      bandwidth: Number(best.bandwidth) || 0,
      duration: Math.round((Number(play?.data?.timelength) || 0) / 1000),
      title: String(view?.data?.title || ''),
      owner: String(view?.data?.owner?.name || ''),
    };
  }

  /** 下载音轨（CDN 校验 Referer） */
  async function downloadAudio(url, dest, referer) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 180_000);
    try {
      const resp = await fetch(url, {
        signal: controller.signal,
        headers: {
          'User-Agent': cfg.userAgent,
          Referer: referer,
          Origin: 'https://www.bilibili.com',
        },
      });
      if (!resp.ok) throw new AppError(`音轨 CDN 响应 ${resp.status}`, 502);
      const buf = Buffer.from(await resp.arrayBuffer());
      if (buf.length < 20_000) throw new AppError('音轨数据不完整', 502);
      fs.writeFileSync(dest, buf);
      return buf.length;
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * 可选：AAC → MP3 转码。
   * 默认关闭（保留原始 AAC 音轨，音质更好；且部分环境会限制子进程）。
   */
  function tryConvertToMp3(src, dst) {
    return new Promise((resolve) => {
      if (ffmpegAvailable === false) {
        resolve(false);
        return;
      }
      let proc;
      try {
        proc = spawn('ffmpeg', ['-y', '-v', 'error', '-i', src, '-vn', '-c:a', 'libmp3lame', '-q:a', '0', dst], {
          windowsHide: true,
        });
      } catch {
        ffmpegAvailable = false;
        resolve(false);
        return;
      }
      let errText = '';
      proc.stdout.on('data', () => {});
      proc.stderr.on('data', (d) => {
        errText += d.toString();
      });
      const timer = setTimeout(() => {
        try {
          proc.kill('SIGKILL');
        } catch {
          /* ignore */
        }
        resolve(false);
      }, 120_000);
      proc.on('error', () => {
        clearTimeout(timer);
        ffmpegAvailable = false;
        resolve(false);
      });
      proc.on('close', (code) => {
        clearTimeout(timer);
        if (code === 0 && fs.existsSync(dst)) {
          ffmpegAvailable = true;
          resolve(true);
        } else {
          console.warn('[ffmpeg] 转码失败 exit=%s %s', code, errText.trim().slice(-200));
          resolve(false);
        }
      });
    });
  }

  function fileOf(bvid) {
    const mp3 = path.join(cacheDir, `${bvid}.mp3`);
    if (fs.existsSync(mp3)) return mp3;
    const m4a = path.join(cacheDir, `${bvid}.m4a`);
    if (fs.existsSync(m4a)) return m4a;
    return mp3;
  }

  /** 确保音源已落地（并发请求共用同一任务） */
  async function ensureFile(bvid) {
    if (!BVID_RE.test(bvid)) throw new AppError('无效的音源 ID', 400);

    for (const ext of ['mp3', 'm4a']) {
      const f = path.join(cacheDir, `${bvid}.${ext}`);
      try {
        if (fs.statSync(f).size > 4096) return f;
      } catch {
        /* 未缓存 */
      }
    }
    if (jobs.has(bvid)) return jobs.get(bvid);

    const job = (async () => {
      fs.mkdirSync(cacheDir, { recursive: true });
      const src = await audioSource(bvid);
      const tmp = path.join(cacheDir, `${bvid}.part.m4a`);
      await downloadAudio(src.url, tmp, `https://www.bilibili.com/video/${bvid}`);

      if (cfg.transcode) {
        const mp3 = path.join(cacheDir, `${bvid}.mp3`);
        const ok = await tryConvertToMp3(tmp, mp3);
        if (ok) {
          try {
            fs.unlinkSync(tmp);
          } catch {
            /* ignore */
          }
          return mp3;
        }
      }
      const m4a = path.join(cacheDir, `${bvid}.m4a`);
      fs.renameSync(tmp, m4a);
      return m4a;
    })();

    jobs.set(bvid, job);
    try {
      return await job;
    } finally {
      jobs.delete(bvid);
    }
  }

  /** 启动时清理过期缓存 */
  function prune() {
    const ttl = cfg.cacheDays * 24 * 3600_000;
    let removed = 0;
    try {
      for (const f of fs.readdirSync(cacheDir)) {
        if (!/\.(mp3|m4a)$/i.test(f)) continue;
        const full = path.join(cacheDir, f);
        try {
          if (Date.now() - fs.statSync(full).mtimeMs > ttl) {
            fs.unlinkSync(full);
            removed += 1;
          }
        } catch {
          /* ignore */
        }
      }
    } catch {
      /* 目录不存在 */
    }
    if (removed) console.log(`[online] 已清理 ${removed} 个过期音源`);
    return removed;
  }

  function stats() {
    try {
      return fs.readdirSync(cacheDir).filter((f) => /\.(mp3|m4a)$/.test(f)).length;
    } catch {
      return 0;
    }
  }

  return { searchSources, ensureFile, fileOf, prune, stats, audioSource };
}

module.exports = { createOnlineSource };

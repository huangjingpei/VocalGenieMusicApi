'use strict';

/**
 * 音频/文件流响应工具。
 *
 * 两种场景：
 *   1) 本地文件（第三方音源缓存）→ 支持 Range，可直接拖动进度条
 *   2) 上游 CDN 直链（酷狗/网易云）→ 服务端代理，解决跨域与防盗链
 *
 * 两者都要处理「客户端中途断开」：拖进度条时浏览器会主动掐掉上一个请求，
 * 若不跟着中止，上游连接和内存会一直挂到自然超时，几个人同时拖就能把
 * 服务端的连接池占满。
 */

const fs = require('node:fs');

const MIME_BY_EXT = {
  mp3: 'audio/mpeg',
  m4a: 'audio/mp4',
  mp4: 'audio/mp4',
  aac: 'audio/aac',
  flac: 'audio/flac',
  wav: 'audio/wav',
  ogg: 'audio/ogg',
};

function mimeOf(ext) {
  return MIME_BY_EXT[String(ext || '').toLowerCase()] || 'application/octet-stream';
}

/** 客户端断开时销毁本地读流 */
function pipeWithAbort(stream, res) {
  res.on('close', () => {
    if (!stream.destroyed) stream.destroy();
  });
  stream.on('error', () => {
    if (!res.headersSent) res.status(500).end();
    else res.destroy();
  });
  stream.pipe(res);
}

/**
 * 输出本地音频文件，支持 Range。
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @param {string} file 绝对路径
 * @param {{filename?: string, disposition?: 'inline'|'attachment', mime?: string}} [opts]
 */
function serveLocalFile(req, res, file, opts = {}) {
  const { filename = '', disposition = 'inline' } = opts;
  let stat;
  try {
    stat = fs.statSync(file);
  } catch {
    res.status(404).json({ error: '音源文件不存在' });
    return;
  }
  const total = stat.size;
  const mime = opts.mime || mimeOf(file.split('.').pop());
  res.setHeader('Content-Type', mime);
  res.setHeader('Accept-Ranges', 'bytes');
  if (filename) {
    res.setHeader(
      'Content-Disposition',
      `${disposition === 'attachment' ? 'attachment' : 'inline'}; filename*=UTF-8''${encodeURIComponent(filename)}`
    );
  }

  const range = req.headers.range;
  if (range) {
    const m = /bytes=(\d*)-(\d*)/.exec(range);
    let start = m && m[1] ? Number(m[1]) : 0;
    let end = m && m[2] ? Number(m[2]) : total - 1;
    if (!Number.isFinite(start) || start < 0) start = 0;
    if (!Number.isFinite(end) || end >= total) end = total - 1;
    if (start > end) {
      res.status(416).setHeader('Content-Range', `bytes */${total}`);
      res.end();
      return;
    }
    res.status(206);
    res.setHeader('Content-Range', `bytes ${start}-${end}/${total}`);
    res.setHeader('Content-Length', String(end - start + 1));
    pipeWithAbort(fs.createReadStream(file, { start, end }), res);
    return;
  }
  res.setHeader('Content-Length', String(total));
  pipeWithAbort(fs.createReadStream(file), res);
}

/**
 * 代理上游音频流（透传 Range 与关键响应头）。
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @param {{url: string, headers?: Record<string,string>, mime?: string, filename?: string, disposition?: 'inline'|'attachment', extraHeaders?: Record<string,string>}} opts
 */
async function proxyUpstreamAudio(req, res, opts) {
  const { url, headers = {}, mime, filename = '', disposition = 'inline', extraHeaders = {} } = opts;
  const upstreamHeaders = { ...headers };
  if (req.headers.range) upstreamHeaders.Range = req.headers.range;

  // 客户端断开（拖进度条 / 关页面）时同步中止上游下载
  const controller = new AbortController();
  res.on('close', () => {
    if (!res.writableEnded) controller.abort();
  });

  let upstream;
  try {
    upstream = await fetch(url, {
      headers: upstreamHeaders,
      redirect: 'follow',
      signal: controller.signal,
    });
  } catch (err) {
    if (controller.signal.aborted) return; // 客户端已走，无需响应
    if (!res.headersSent) res.status(502).json({ error: '音频代理失败，请稍后重试' });
    else res.destroy();
    return;
  }

  res.status(upstream.status);
  for (const h of ['content-type', 'content-length', 'accept-ranges', 'content-range']) {
    const v = upstream.headers.get(h);
    if (v) res.setHeader(h, v);
  }
  if (!res.getHeader('content-type') && mime) res.setHeader('Content-Type', mime);
  for (const [k, v] of Object.entries(extraHeaders)) {
    if (v != null) res.setHeader(k, v);
  }
  if (filename) {
    res.setHeader(
      'Content-Disposition',
      `${disposition === 'attachment' ? 'attachment' : 'inline'}; filename*=UTF-8''${encodeURIComponent(filename)}`
    );
  }
  if (disposition !== 'attachment') res.setHeader('Cache-Control', 'no-store');

  if (!upstream.body) {
    res.end();
    return;
  }

  const reader = upstream.body.getReader();
  const waitDrain = () =>
    new Promise((resolve) => {
      if (controller.signal.aborted || res.destroyed || res.writableEnded) {
        resolve();
        return;
      }
      const done = () => {
        res.off('drain', done);
        res.off('close', done);
        res.off('error', done);
        resolve();
      };
      res.once('drain', done);
      res.once('close', done);
      res.once('error', done);
    });
  try {
    for (;;) {
      if (controller.signal.aborted || res.destroyed) break;
      // eslint-disable-next-line no-await-in-loop
      const { done, value } = await reader.read();
      if (done || controller.signal.aborted || res.destroyed) break;
      if (!res.write(Buffer.from(value))) {
        // eslint-disable-next-line no-await-in-loop
        await waitDrain();
      }
    }
    if (!res.destroyed && !res.writableEnded) res.end();
  } catch {
    // 上游中断或我们主动 abort：都不该是 500
    if (!res.writableEnded) res.destroy();
  } finally {
    reader.cancel().catch(() => {});
  }
}

module.exports = { serveLocalFile, proxyUpstreamAudio, mimeOf, MIME_BY_EXT };

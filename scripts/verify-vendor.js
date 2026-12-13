'use strict';

/**
 * vendor 完整性校验。
 *
 * `sdk/vendor/netease` 是上游 NeteaseCloudMusicApi 的**原样副本**，不许手改。
 * 本脚本对比当前文件与 `VENDOR.json` 里记录的 sha256：
 *
 *   node scripts/verify-vendor.js           # 校验（CI / 升级后跑）
 *   node scripts/verify-vendor.js --write   # 升级上游后重建清单
 *
 * 退出码：0 一致 / 1 有漂移。
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const VENDOR_DIR = path.join(__dirname, '..', 'sdk', 'vendor', 'netease');
const MANIFEST = path.join(VENDOR_DIR, 'VENDOR.json');
const IGNORE = new Set(['VENDOR.json']);

function walk(dir, base = dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(full, base));
    else {
      const rel = path.relative(base, full).split(path.sep).join('/');
      if (!IGNORE.has(rel)) out.push(rel);
    }
  }
  return out.sort();
}

function sha256(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function buildManifest() {
  const files = {};
  for (const rel of walk(VENDOR_DIR)) files[rel] = sha256(path.join(VENDOR_DIR, rel));
  const upstreamPkg = JSON.parse(fs.readFileSync(path.join(VENDOR_DIR, 'upstream-package.json'), 'utf8'));
  return {
    upstream: 'https://github.com/nooblong/NeteaseCloudMusicApiBackup.git',
    upstreamName: upstreamPkg.name,
    upstreamVersion: upstreamPkg.version,
    note: '逐字节原样复制，禁止手改；升级时整目录替换后执行 --write 重建清单',
    generatedAt: new Date().toISOString(),
    files,
  };
}

function main() {
  const write = process.argv.includes('--write');
  if (write) {
    const manifest = buildManifest();
    fs.writeFileSync(MANIFEST, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
    console.log(`清单已写入 ${path.relative(process.cwd(), MANIFEST)}（${Object.keys(manifest.files).length} 个文件）`);
    return;
  }

  if (!fs.existsSync(MANIFEST)) {
    console.error('缺少 VENDOR.json，请先执行：node scripts/verify-vendor.js --write');
    process.exit(1);
  }
  const manifest = JSON.parse(fs.readFileSync(MANIFEST, 'utf8'));
  const current = walk(VENDOR_DIR);

  const missing = [];
  const changed = [];
  const added = [];
  for (const [rel, hash] of Object.entries(manifest.files)) {
    const full = path.join(VENDOR_DIR, rel);
    if (!fs.existsSync(full)) missing.push(rel);
    else if (sha256(full) !== hash) changed.push(rel);
  }
  for (const rel of current) if (!(rel in manifest.files)) added.push(rel);

  const total = Object.keys(manifest.files).length;
  if (!missing.length && !changed.length && !added.length) {
    console.log(`vendor 一致性 OK：${total} 个文件与上游副本哈希完全一致`);
    return;
  }
  console.error(`vendor 出现漂移（基准 ${total} 个文件）`);
  if (missing.length) console.error(`  缺失 ${missing.length}: ${missing.slice(0, 10).join(', ')}`);
  if (changed.length) console.error(`  被改 ${changed.length}: ${changed.slice(0, 10).join(', ')}`);
  if (added.length) console.error(`  新增 ${added.length}: ${added.slice(0, 10).join(', ')}`);
  process.exit(1);
}

main();

#!/usr/bin/env node
/* ============================================================
   微课工坊 · 一键发版工具（建议 4：版本号 + 更新日志规范）
   ------------------------------------------------------------
   node tools/release.js                     同步各打包副本 + 生成 dist-ota 升级包
   node tools/release.js 1.4.1 "修复A；新增B"  升版本、写 changelog、同步、生成升级包
   node tools/release.js --check            只做一致性校验
   node tools/release.js --build            同步后调用 tools/build.sh 重新编译两个 APP

   version.json 是唯一版本真相源；boot.js 的 BUNDLED_VERSION、index.html 的
   版本文案、sw.js 的缓存版本、四处打包副本都由本脚本统一改写，避免漏改。
   ============================================================ */
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.resolve(__dirname, '..');
const SRC = path.join(ROOT, 'app');
const OTA = path.join(ROOT, 'dist-ota');
const VERSION_FILE = path.join(SRC, 'version.json');
const COPY_TARGETS = [
  path.join(ROOT, 'desktop/app'),
  path.join(ROOT, 'android/www'),
  path.join(ROOT, 'android/android/app/src/main/assets/public')
];
const SYNC_FILES = ['index.html', 'assets/style.css', 'assets/app.js', 'assets/boot.js',
  'version.json', 'sw.js', 'manifest.json', 'icons/icon-192.png', 'icons/icon-512.png'];

const sha = (p) => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex').slice(0, 16);
const read = (p) => fs.readFileSync(p, 'utf8');
const write = (p, s) => fs.writeFileSync(p, s);
const ok = (s) => console.log('  ✔ ' + s);

function loadVersion() { return JSON.parse(read(VERSION_FILE)); }
function bumpVersion(newVer, note) {
  const v = loadVersion();
  const cur = v.version;
  if (!/^\d+\.\d+\.\d+$/.test(newVer)) throw new Error('版本号格式应为 x.y.z');
  const cmp = (a, b) => {
    const x = a.split('.').map(Number), y = b.split('.').map(Number);
    for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] - y[i];
    return 0;
  };
  if (cmp(newVer, cur) <= 0) throw new Error(`新版本 ${newVer} 必须高于当前 ${cur}`);
  const date = new Date().toISOString().slice(0, 10);
  v.version = newVer; v.date = date;
  v.notes = note || '功能优化与问题修复';
  v.changelog = v.changelog || [];
  v.changelog.unshift({ version: newVer, date, items: String(note || '功能优化与问题修复').split(/[；;]/).map(s => s.trim()).filter(Boolean) });
  write(VERSION_FILE, JSON.stringify(v, null, 2) + '\n');
  ok(`版本 ${cur} → ${newVer}，changelog 已追加`);

  // 随包版本常量
  const boot = path.join(SRC, 'assets/boot.js');
  const b = read(boot).replace(/const BUNDLED_VERSION = '[^']+';/, `const BUNDLED_VERSION = '${newVer}';`);
  if (!b.includes(`'${newVer}'`)) throw new Error('boot.js 版本常量替换失败');
  write(boot, b); ok('boot.js BUNDLED_VERSION 已同步');

  const html = path.join(SRC, 'index.html');
  write(html, read(html).replace(/v\d+\.\d+\.\d+/g, 'v' + newVer));
  ok('index.html 版本文案已同步');

  const sw = path.join(SRC, 'sw.js');
  const sws = read(sw);
  const m = /const CACHE = 'microclass-v(\d+)'/.exec(sws);
  if (!m) throw new Error('sw.js 缓存版本格式异常');
  write(sw, sws.replace(/const CACHE = 'microclass-v\d+'/, `const CACHE = 'microclass-v${Number(m[1]) + 1}'`));
  ok(`sw.js 缓存版本 microclass-v${m[1]} → v${Number(m[1]) + 1}`);
  return v;
}
function syncCopies() {
  for (const target of COPY_TARGETS) {
    if (!fs.existsSync(target)) { console.log('  · 跳过不存在的目录 ' + path.relative(ROOT, target)); continue; }
    for (const rel of SYNC_FILES) {
      const from = path.join(SRC, rel), to = path.join(target, rel);
      if (!fs.existsSync(from)) continue;
      fs.mkdirSync(path.dirname(to), { recursive: true });
      fs.copyFileSync(from, to);
    }
    ok('已同步 ' + path.relative(ROOT, target));
  }
}
function buildOta(v) {
  fs.mkdirSync(OTA, { recursive: true });
  const files = v.files || ['index.html', 'assets/style.css', 'assets/app.js', 'assets/boot.js'];
  for (const rel of files) {
    const from = path.join(SRC, rel), to = path.join(OTA, rel);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.copyFileSync(from, to);
  }
  fs.copyFileSync(VERSION_FILE, path.join(OTA, 'version.json'));
  const lines = [`微课工坊在线升级包 v${v.version}（${v.date}）`, '', '文件 SHA256 前 16 位：'];
  for (const rel of ['version.json', ...files]) lines.push(`  ${rel}  ${sha(path.join(OTA, rel))}`);
  lines.push('', '把本目录整体放到静态服务器（或 server/synth.js 的 /ota/ 路径）下，', 'APP「在线升级 → 升级地址」填 .../version.json 即可。');
  write(path.join(OTA, '校验与发布说明.txt'), lines.join('\n') + '\n');
  ok(`dist-ota 升级包已生成（${files.length + 1} 个文件）`);
}
function check(v) {
  console.log(`当前版本 v${v.version} · ${v.date} · ${v.channel || 'stable'}`);
  const boot = read(path.join(SRC, 'assets/boot.js'));
  if (!boot.includes(`const BUNDLED_VERSION = '${v.version}';`)) throw new Error('boot.js 与 version.json 版本不一致');
  const html = read(path.join(SRC, 'index.html'));
  if (!html.includes('v' + v.version)) throw new Error('index.html 与 version.json 版本不一致');
  if (!Array.isArray(v.changelog) || v.changelog[0].version !== v.version) throw new Error('changelog 首条应与当前版本一致');
  for (const rel of ['index.html', 'assets/app.js', 'assets/boot.js', 'assets/style.css']) {
    for (const t of COPY_TARGETS) {
      const p = path.join(t, rel);
      if (!fs.existsSync(p)) { console.log('  ! 缺少 ' + path.relative(ROOT, p)); continue; }
      if (sha(p) !== sha(path.join(SRC, rel))) throw new Error('副本内容不一致：' + path.relative(ROOT, p));
    }
  }
  ok('版本常量、changelog、四处打包副本全部一致');
}

const args = process.argv.slice(2);
const doBuild = args.includes('--build');
const onlyCheck = args.includes('--check');
const positional = args.filter(a => !a.startsWith('--'));
let v;
if (positional.length) v = bumpVersion(positional[0], positional.slice(1).join(' '));
else v = loadVersion();
if (!onlyCheck) { syncCopies(); buildOta(v); }
check(v);
if (doBuild) {
  const { spawnSync } = require('child_process');
  console.log('\n开始重新编译两个 APP…');
  const r = spawnSync('bash', [path.join(__dirname, 'build.sh')], { cwd: ROOT, stdio: 'inherit' });
  if (r.status !== 0) { console.error('编译失败'); process.exit(r.status || 1); }
}
console.log('\n完成。');

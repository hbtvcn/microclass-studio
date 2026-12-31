#!/usr/bin/env node
/**
 * 微课工坊 · GitHub Release 一键发布脚本
 * 用法：
 *   export GITHUB_TOKEN=你的Token
 *   node tools/publish-github.mjs <OWNER> <REPO> <版本号> <安装包目录>
 * 说明：把安装包目录里当前版本的 APK / EXE / deb / tar.gz 上传到对应 tag 的 Release。
 *       同名文件会先删除再上传，便于重复发布与增量更新。
 */
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';

const [owner, repo, version, distDir] = process.argv.slice(2);
const token = process.env.GITHUB_TOKEN;
if (!owner || !repo || !version || !distDir || !token) {
  console.error('用法: GITHUB_TOKEN=xxx node tools/publish-github.mjs <OWNER> <REPO> <版本号> <安装包目录>');
  process.exit(1);
}
if (!fs.existsSync(distDir)) { console.error('安装包目录不存在: ' + distDir); process.exit(1); }

const API = 'https://api.github.com';
const tag = 'v' + version;
const headers = {
  Authorization: `Bearer ${token}`,
  Accept: 'application/vnd.github+json',
  'X-GitHub-Api-Version': '2022-11-28',
  'User-Agent': 'microclass-studio-publisher'
};
const req = async (url, opts = {}) => {
  const r = await fetch(url, { ...opts, headers: { ...headers, ...(opts.headers || {}) } });
  const text = await r.text();
  let data = {};
  try { data = text ? JSON.parse(text) : {}; } catch { data = { raw: text }; }
  if (!r.ok) throw new Error(`${opts.method || 'GET'} ${url} -> ${r.status}: ${data.message || text.slice(0, 300)}`);
  return data;
};

// 1. 找或建 Release
let rel;
try {
  rel = await req(`${API}/repos/${owner}/${repo}/releases/tags/${tag}`);
  console.log(`找到已有 Release ${tag}，将更新附件`);
} catch (e) {
  if (!String(e.message).includes('404')) throw e;
  const ver = JSON.parse(fs.readFileSync(path.resolve('app/version.json'), 'utf8'));
  const notes = (ver.changelog?.[0]?.items || [ver.notes || '功能更新']).map(s => '- ' + s).join('\n');
  rel = await req(`${API}/repos/${owner}/${repo}/releases`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ tag_name: tag, name: `微课工坊 v${version}`, body: notes, draft: false, prerelease: false })
  });
  console.log(`已创建 Release ${tag}`);
}

// 2. 选择当前版本安装包（Release 附件统一用 ASCII 文件名，避免中文在部分环境下载乱码）
const asciiName = (f) => f
  .replace('微课工坊-安卓版-', 'microclass-studio-android-')
  .replace('微课工坊-Windows版-', 'microclass-studio-windows-x64-')
  .replace('微课工坊-Linux-x64-', 'microclass-studio-linux-x64-')
  .replace('微课工坊-Linux-arm64-', 'microclass-studio-linux-arm64-');
const files = fs.readdirSync(distDir)
  .filter(f => f.includes(version) && /\.(apk|exe|deb|tar\.gz)$/i.test(f))
  .sort();
if (!files.length) { console.error(`未在 ${distDir} 找到版本 ${version} 的安装包`); process.exit(1); }

const existing = await req(`${API}/repos/${owner}/${repo}/releases/${rel.id}/assets`);
for (const old of existing) {
  await req(`${API}/repos/${owner}/${repo}/releases/assets/${old.id}`, { method: 'DELETE' });
  console.log(`  · 删除旧附件 ${old.name}`);
}
for (const local of files) {
  const name = asciiName(local);
  const fp = path.join(distDir, local);
  const size = fs.statSync(fp).size;
  console.log(`  ↑ 上传 ${name} (${(size / 1048576).toFixed(1)} MB) ...`);
  const uploadUrl = rel.upload_url.replace(/\{.*$/, '') + `?name=${encodeURIComponent(name)}`;
  const body = Readable.toWeb(fs.createReadStream(fp));
  await req(uploadUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': String(size) },
    body,
    duplex: 'half'
  });
  console.log(`    ✔ ${name}`);
}

const final = await req(`${API}/repos/${owner}/${repo}/releases/${rel.id}`);
console.log(`\n发布完成：${final.html_url}`);
console.log('下载直链：');
for (const a of final.assets || []) console.log(`  ${a.name} -> ${a.browser_download_url}`);

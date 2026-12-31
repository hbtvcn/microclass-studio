#!/usr/bin/env node
/**
 * 微课工坊 · 无需 git 命令行、直接通过 GitHub REST API 推送源码仓库
 * 用法：
 *   export GITHUB_TOKEN=...      # 或把 Token 放到 ~/.github_token
 *   node tools/push-github.mjs <OWNER> <REPO> <本地目录> [提交信息]
 * 说明：公开仓库不存在时自动创建；存在则基于现有 main 分支提交新版本。
 *       安装包不进 Git，用 tools/publish-github.mjs 上传到 Release。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

const [owner, repo, dir, msg = 'feat: 微课工坊 v1.5.8 三端发布与完整文档'] = process.argv.slice(2);
const token = (process.env.GITHUB_TOKEN || (() => {
  const p = path.join(os.homedir(), '.github_token');
  return fs.existsSync(p) ? fs.readFileSync(p, 'utf8').trim() : '';
})());
if (!owner || !repo || !dir || !token) {
  console.error('用法: GITHUB_TOKEN=xxx node tools/push-github.mjs <OWNER> <REPO> <本地目录> [提交信息]');
  process.exit(1);
}
if (!fs.existsSync(dir)) { console.error('目录不存在: ' + dir); process.exit(1); }

const API = 'https://api.github.com';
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

// 1. 仓库存在则复用，不存在则创建公开仓库
let created = false, defaultBranch = 'main';
try {
  const info = await req(`${API}/repos/${owner}/${repo}`);
  defaultBranch = info.default_branch || 'main';
  console.log(`仓库 ${owner}/${repo} 已存在，将提交新版本（默认分支 ${defaultBranch}）`);
} catch (e) {
  if (!String(e.message).includes('404')) throw e;
  const info = await req(`${API}/user/repos`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: repo,
      description: '微课工坊 MicroClass Studio：老师录好课上传即自动剪辑，课件与绿幕老师头像同步、去停顿、导出 MP4、投屏，支持 Android / Windows / Linux',
      homepage: `https://github.com/${owner}/${repo}`,
      public: true,
      auto_init: true
    })
  });
  created = true;
  defaultBranch = info.default_branch || 'main';
  console.log(`✔ 已创建公开仓库 ${owner}/${repo}（默认分支 ${defaultBranch}）`);
}

// 空仓库（无论新建还是已有但没有提交）需要先有初始提交，Git Data API 的 blobs / releases 才可用
let parent = null, initOnly = false;
try {
  const ref = await req(`${API}/repos/${owner}/${repo}/git/ref/heads/${defaultBranch}`);
  parent = ref.object.sha;
} catch (e) {
  const msg = String(e.message);
  if (!msg.includes('404') && !msg.includes('409')) throw e;
  await req(`${API}/repos/${owner}/${repo}/contents/.gitkeep`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ message: 'chore: init repository', content: '' })
  });
  const ref = await req(`${API}/repos/${owner}/${repo}/git/ref/heads/${defaultBranch}`);
  parent = ref.object.sha;
  initOnly = true;
  console.log('  · 空仓库已初始化初始提交');
}

// 2. 收集文件（跳过 .git 等无关目录）
const skip = new Set(['.git', 'node_modules', 'dist', 'dist-apps', '.DS_Store', 'data']);
const files = [];
(function walk(base, rel = '') {
  for (const ent of fs.readdirSync(base, { withFileTypes: true })) {
    if (skip.has(ent.name)) continue;
    const full = path.join(base, ent.name);
    const r = rel ? `${rel}/${ent.name}` : ent.name;
    if (ent.isDirectory()) walk(full, r);
    else if (ent.isFile() && !/\.aar$/i.test(ent.name)) files.push({ full, rel: r });
  }
})(path.resolve(dir));
console.log(`收集到 ${files.length} 个文件，逐个上传 blob ...`);

// 3. 创建 blobs
const tree = [];
for (let i = 0; i < files.length; i++) {
  const { full, rel } = files[i];
  const buf = fs.readFileSync(full);
  if (buf.length > 100 * 1024 * 1024) throw new Error('单文件超过 GitHub Blob 100MB 限制: ' + rel);
  const isText = /\.(md|txt|js|mjs|json|html|css|sh|bat|py|gradle|properties|xml|yml|yaml|gitignore|LICENSE)$/i.test(rel) || path.basename(rel) === 'LICENSE';
  const blob = await req(`${API}/repos/${owner}/${repo}/git/blobs`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      content: isText ? buf.toString('utf8') : buf.toString('base64'),
      encoding: isText ? 'utf-8' : 'base64'
    })
  });
  tree.push({ path: rel, mode: '100644', type: 'blob', sha: blob.sha });
  if ((i + 1) % 20 === 0 || i + 1 === files.length) console.log(`  ${i + 1}/${files.length}`);
}

// 4. 创建树与提交
const treeObj = await req(`${API}/repos/${owner}/${repo}/git/trees`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ tree })
});
const commitObj = await req(`${API}/repos/${owner}/${repo}/git/commits`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({
    message: msg,
    tree: treeObj.sha,
    parents: parent ? [parent] : []
  })
});
await req(`${API}/repos/${owner}/${repo}/git/refs/heads/${defaultBranch}`, {
  method: 'PATCH',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ sha: commitObj.sha, force: false })
});
console.log(`\n✔ 源码已推送：https://github.com/${owner}/${repo}`);
console.log(`  commit: ${commitObj.sha.slice(0, 12)} · ${files.length} 个文件`);

/* ============================================================
   微课工坊 · 在线升级（OTA）引导器
   设计要点：
   1) 不切换页面 origin（仍为本地 file:// 或 capacitor https://localhost），
      因此已保存的课程、笔记、视频不会因升级而丢失。
   2) 启动时读取 IndexedDB 中已下载的新版本资源包，若版本号更高则整包应用
      （把 CSS/JS 内联进 HTML 后通过 blob 地址加载，避免相对路径失效）。
   3) 应用内可随时「检查更新」：拉取线上 version.json → 下载新文件 → 存入本地
      → 一键重启生效。今后改功能只需更新线上文件，无需重新编译安装包。
   ============================================================ */
(function () {
  const BUNDLED_VERSION = '1.5.8';
  // 线上升级源地址：发布后填入；也可在应用内「在线升级」里修改并持久化
  const DEFAULT_MANIFEST_URL = '';
  const LS_OTA_URL = 'microclass_ota_url';
  const DB = 'microclass_ota_db';
  const STORE = 'bundle';

  function manifestUrl() {
    try { return localStorage.getItem(LS_OTA_URL) || DEFAULT_MANIFEST_URL; } catch (e) { return DEFAULT_MANIFEST_URL; }
  }
  function setManifestUrl(url) {
    try { url ? localStorage.setItem(LS_OTA_URL, url) : localStorage.removeItem(LS_OTA_URL); } catch (e) {}
  }
  function cmpVer(a, b) {
    const pa = String(a || '0').split('.').map(Number), pb = String(b || '0').split('.').map(Number);
    for (let i = 0; i < 3; i++) { const x = pa[i] || 0, y = pb[i] || 0; if (x !== y) return x - y; }
    return 0;
  }
  function openDB() {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(DB, 1);
      req.onupgradeneeded = () => { if (!req.result.objectStoreNames.contains(STORE)) req.result.createObjectStore(STORE); };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }
  async function getBundle() {
    try {
      const db = await openDB();
      return await new Promise((resolve) => {
        const r = db.transaction(STORE, 'readonly').objectStore(STORE).get('latest');
        r.onsuccess = () => resolve(r.result || null);
        r.onerror = () => resolve(null);
      });
    } catch (e) { return null; }
  }
  async function saveBundle(bundle) {
    const db = await openDB();
    return await new Promise((resolve, reject) => {
      const r = db.transaction(STORE, 'readwrite').objectStore(STORE).put(bundle, 'latest');
      r.onsuccess = () => resolve();
      r.onerror = () => reject(r.error);
    });
  }
  async function clearBundle() {
    try {
      const db = await openDB();
      await new Promise((resolve) => { const r = db.transaction(STORE, 'readwrite').objectStore(STORE).delete('latest'); r.onsuccess = resolve; r.onerror = resolve; });
    } catch (e) {}
  }

  // 把已下载的新版资源整包应用：内联 CSS/JS 到 HTML，重写相对资源路径为绝对地址，
  // 再跳转到 blob 页面。这样 origin 不变、数据不丢，且不需要服务端支持 SPA 重写。
  const APPLIED_MARK = '__OTA_APPLIED__';
  async function applyBundle(bundle) {
    let html = bundle.files['index.html'];
    const css = bundle.files['assets/style.css'] || '';
    const js = (bundle.files['assets/app.js'] || '').replace(/<\/script/gi, '<\\/script');
    if (!html) return false;
    // 1) 先在纯 HTML 上把相对资源路径改为绝对地址（必须在内联 JS 前做，避免误改脚本字符串）
    const base = location.href;
    html = html.replace(/(href|src)=["'](?!https?:|data:|blob:|\/)([^"']+)["']/gi, (m, attr, p) => {
      try { return `${attr}="${new URL(p, base).href}"`; } catch (e) { return m; }
    });
    // 2) 再内联 CSS 与 JS。必须用函数式替换：字符串替换会把内容里的 $$ / $& / $'
    //    当成替换特殊符展开（app.js 的 const $$ 会被吞掉一个 $，升级后脚本直接语法错误）。
    html = html.replace(/<link[^>]*href=["'][^"']*assets\/style\.css["'][^>]*>/i, () => `<style>${css}</style>`);
    html = html.replace(/<script[^>]*src=["'][^"']*assets\/boot\.js["'][^>]*>\s*<\/script>/i,
      () => `<script>window.${APPLIED_MARK}=${JSON.stringify(bundle.version)};window.__OTA_CHANGELOG__=${JSON.stringify(bundle.changelog || []).replace(/<\/script/gi, '<\\/script')};</script><script>${js}</script>`);
    const url = URL.createObjectURL(new Blob([html], { type: 'text/html;charset=utf-8' }));
    location.replace(url);
    return true;
  }

  // 供应用内调用的升级 API
  async function checkUpdate(silent) {
    const url = manifestUrl();
    if (!url) return { ok: false, reason: '未配置线上升级地址', silent: !!silent };
    const sep = url.includes('?') ? '&' : '?';
    const resp = await fetch(url + sep + 't=' + Date.now(), { cache: 'no-store' });
    if (!resp.ok) throw new Error('读取版本信息失败（HTTP ' + resp.status + '）');
    const info = await resp.json();
    if (!info || !info.version) throw new Error('版本信息格式不正确');
    const cur = window.__OTA_APPLIED__ || BUNDLED_VERSION;
    // 低于最低支持版本时，热更新包可能不兼容，提示改用完整安装包
    const tooOld = info.minSupportedVersion && cmpVer(cur, info.minSupportedVersion) < 0;
    return { ok: true, hasUpdate: cmpVer(info.version, cur) > 0, current: cur, info: info,
      manifest: url, tooOld: !!tooOld };
  }

  async function downloadAndApply(info, onProgress) {
    const files = info.files || ['index.html', 'assets/style.css', 'assets/app.js'];
    const bundle = { version: info.version, date: info.date, notes: info.notes || '',
      changelog: Array.isArray(info.changelog) ? info.changelog : [], files: {} };
    const base = info.baseUrl || (info.manifest ? new URL('.', info.manifest).href : manifestUrl().replace(/[^/]*$/, ''));
    let done = 0;
    for (const rel of files) {
      const u = /^https?:/i.test(rel) ? rel : new URL(rel, base).href;
      const r = await fetch(u + (u.includes('?') ? '&' : '?') + 't=' + Date.now(), { cache: 'no-store' });
      if (!r.ok) throw new Error('下载资源失败：' + rel);
      bundle.files[rel] = await r.text();
      done++;
      if (onProgress) onProgress(done, files.length, rel);
    }
    await saveBundle(bundle);
    return bundle;
  }

  window.OTA = {
    BUNDLED_VERSION,
    get currentVersion() { return window.__OTA_APPLIED__ || BUNDLED_VERSION; },
    manifestUrl, setManifestUrl, cmpVer,
    getBundle, saveBundle, clearBundle, applyBundle,
    checkUpdate, downloadAndApply
  };

  // 启动引导：优先应用已缓存的新版；否则加载随包发布的 app.js
  async function boot() {
    if (window.__OTA_APPLIED__) return;
    const bundle = await getBundle();
    if (bundle && bundle.files && cmpVer(bundle.version, BUNDLED_VERSION) > 0) {
      try { if (await applyBundle(bundle)) return; } catch (e) { console.warn('应用在线升级包失败，回退本地版本', e); }
    }
    const s = document.createElement('script');
    s.src = 'assets/app.js';
    document.body.appendChild(s);
  }
  boot();
})();

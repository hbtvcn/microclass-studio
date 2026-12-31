/* ============================================================
   微课工坊 MicroClass Studio
   上传录好的视频 -> 本地自动检测静音 -> 剪掉停顿 -> 导出 + 入库
   数据：localStorage（课程元数据） + IndexedDB（剪辑后视频）
   ============================================================ */

const SUBJECTS = ['语文', '数学', '英语', '物理', '化学', '生物', '科学', '历史', '道德与法治', '信息技术', '音乐', '美术', '其他'];
const GRADES = ['一年级', '二年级', '三年级', '四年级', '五年级', '六年级', '七年级', '八年级', '九年级', '高一', '高二', '高三', '通用'];
const COLORS = ['indigo', 'teal', 'amber', 'rose', 'violet'];
const LS_KEY = 'microclass_courses_v2';
const DB_NAME = 'microclass_studio_db';
const DB_STORE = 'videos';

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));
const uid = () => 'id_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 7);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmtTime = (sec) => {
  sec = Math.max(0, Math.floor(sec || 0));
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
  return h ? `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
};
const fmtDate = (ts) => {
  const d = new Date(ts);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};
const colorOf = (c) => c.color || COLORS[Math.abs(SUBJECTS.indexOf(c.subject)) % COLORS.length] || 'indigo';

// Capacitor 安卓 WebView 加载的是 https://localhost，且未注册原生下载监听，
// 需要把文件托管到局域网后交给系统浏览器下载。
function isAndroidWebView() {
  try {
    if (window.Capacitor && window.Capacitor.getPlatform && window.Capacitor.getPlatform() === 'android') return true;
  } catch (e) {}
  return location.protocol === 'https:' && location.hostname === 'localhost';
}
/* ========== 安卓原生合成引擎（ffmpeg-kit，本地离线合成 HEVC 原片） ========== */
function nativeComposer() {
  try {
    const p = window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.NativeComposer;
    return p && p.engineInfo ? p : null;
  } catch (e) { return null; }
}
let nativeEngineChecked = false, nativeEngineReady = false;
async function checkNativeComposer() {
  const p = nativeComposer();
  if (!p) return false;
  if (nativeEngineChecked) return nativeEngineReady;
  nativeEngineChecked = true;
  try {
    const info = await p.engineInfo();
    if (info && info.crash) showCrashReport(info.crash);
    nativeEngineReady = !!(info && info.available && !info.nativeError);
    if (info && info.nativeError) {
      toast('原生合成引擎加载失败：' + info.nativeError + '（可改用浏览器上传 H.264 视频或云端合成）', 'error', 9000);
    }
  } catch (e) { nativeEngineReady = false; }
  return nativeEngineReady;
}
// 显示上次闪退的真实堆栈，方便用户直接截图反馈
function showCrashReport(text) {
  try {
    const old = $('#mc-crash-report'); if (old) old.remove();
    const mask = document.createElement('div');
    mask.id = 'mc-crash-report';
    mask.style.cssText = 'position:fixed;inset:0;z-index:99999;background:rgba(0,0,0,.6);display:flex;align-items:center;justify-content:center;padding:16px;';
    const box = document.createElement('div');
    box.style.cssText = 'background:#fff;color:#222;border-radius:12px;max-width:520px;width:100%;max-height:80vh;display:flex;flex-direction:column;overflow:hidden;font:14px/1.5 system-ui,sans-serif;';
    const head = document.createElement('div');
    head.style.cssText = 'padding:12px 16px;font-weight:700;border-bottom:1px solid #eee;';
    head.textContent = '上次闪退原因（请截图发我）';
    const pre = document.createElement('pre');
    pre.style.cssText = 'margin:0;padding:12px 16px;overflow:auto;white-space:pre-wrap;word-break:break-all;font:12px/1.45 monospace;color:#b00;flex:1;';
    pre.textContent = String(text || '').slice(0, 3000);
    const foot = document.createElement('div');
    foot.style.cssText = 'padding:10px 16px;border-top:1px solid #eee;display:flex;gap:10px;justify-content:flex-end;';
    const b1 = document.createElement('button');
    b1.textContent = '复制日志'; b1.style.cssText = 'padding:8px 14px;border:1px solid #ddd;border-radius:8px;background:#fff;cursor:pointer;';
    b1.onclick = () => { try { navigator.clipboard.writeText(pre.textContent); b1.textContent = '已复制'; } catch (e) {} };
    const b2 = document.createElement('button');
    b2.textContent = '关闭'; b2.style.cssText = 'padding:8px 14px;border:0;border-radius:8px;background:#2563eb;color:#fff;cursor:pointer;';
    b2.onclick = () => mask.remove();
    foot.appendChild(b1); foot.appendChild(b2);
    box.appendChild(head); box.appendChild(pre); box.appendChild(foot);
    mask.appendChild(box);
    document.body.appendChild(mask);
  } catch (e) {}
}
function nativePick(kind, multiple) {
  const p = nativeComposer();
  if (!p) return Promise.reject(new Error('原生合成引擎不可用'));
  return p.pickMedia({ kind, multiple: !!multiple });
}
function nativePreparePreview(uri, kind) {
  return nativeComposer().preparePreview({ uri, kind });
}
// 常驻进度浮层：预览代理转码需要一点时间，必须让用户看到真实进度而不是「没反应」
let previewBarEl = null, previewListenerBound = false;
function showPreviewProgress(label = '正在生成预览画面…') {
  hidePreviewProgress();
  const el = document.createElement('div');
  el.className = 'preview-progress';
  el.innerHTML = `<div class="pp-title">${esc(label)}</div><div class="pp-track"><div class="pp-fill" style="width:0%"></div></div><div class="pp-pct">0% · 请保持页面前台</div>`;
  $('#toast-container').appendChild(el);
  previewBarEl = el;
  const p = nativeComposer();
  if (p && p.addListener && !previewListenerBound) {
    previewListenerBound = true;
    try {
      p.addListener('previewProgress', (ev) => setPreviewProgress(ev && ev.percent));
    } catch (e) {}
  }
}
function setPreviewProgress(pct) {
  if (!previewBarEl) return;
  const n = Math.max(0, Math.min(99, Math.round(Number(pct) || 0)));
  const fill = previewBarEl.querySelector('.pp-fill');
  const txt = previewBarEl.querySelector('.pp-pct');
  if (fill) fill.style.width = n + '%';
  if (txt) txt.textContent = n + '% · 请保持页面前台';
}
function hidePreviewProgress() {
  if (previewBarEl) { previewBarEl.remove(); previewBarEl = null; }
}
// 原生环境下改用系统文件选择器（能拿到 content:// URI，且不依赖 WebView 解 HEVC）
async function nativeChooseTeacher() {
  const r = await nativePick('teacher', false);
  const f = r.files && r.files[0];
  if (!f) return;
  showPreviewProgress('正在生成老师视频预览…');
  try {
    const pv = await nativePreparePreview(f.uri, 'teacher');
    // 用预览代理 URL 构造一个 video 元素；合成仍用原始 content:// URI
    COMPOSE.nativeTeacherUri = f.uri;
    await setTeacherFromUrl(pv.url, f.name, pv.duration, f.size);
  } finally { hidePreviewProgress(); }
}
async function nativeChooseSlides() {
  const r = await nativePick('slides', true);
  const files = r.files || [];
  if (!files.length) return;
  const items = [];
  try {
    for (let i = 0; i < files.length; i++) {
      const f = files[i];
      showPreviewProgress(`正在准备课件（${i + 1}/${files.length}）…`);
      const pv = await nativePreparePreview(f.uri, 'slides');
      items.push({ uri: f.uri, name: f.name, url: pv.url, duration: pv.duration, size: f.size });
    }
    hidePreviewProgress();
    COMPOSE.nativeSlideUris = items.map(x => x.uri);
    await setSlidesFromUrls(items);
  } finally { hidePreviewProgress(); }
}
// 预览代理加载：老师视频（带音轨，供 Web Audio 分析讲解停顿）
async function setTeacherFromUrl(url, name, durationHint, sizeHint) {
  if (COMPOSE.teacherVideo) { COMPOSE.teacherVideo.pause(); closeVideoAudio(COMPOSE.teacherVideo); COMPOSE.teacherVideo.remove(); COMPOSE.teacherVideo = null; }
  if (COMPOSE.teacherUrl) URL.revokeObjectURL(COMPOSE.teacherUrl);
  COMPOSE.chroma.headTopRatio = null; COMPOSE.chroma._probeFrame = null;
  COMPOSE.chroma.subjectBox = null; COMPOSE.chroma.wallRatio = 0;
  COMPOSE.teacherFile = { name: name || '老师视频.mp4', size: sizeHint || 0, type: 'video/mp4' };
  COMPOSE.teacherUrl = url;
  COMPOSE.teacherVideo = makeHiddenVideo(url, false);
  try {
    await waitEvent(COMPOSE.teacherVideo, 'loadedmetadata', 15000);
    COMPOSE.teacherDuration = COMPOSE.teacherVideo.duration || durationHint || 0;
    if (!COMPOSE.teacherDuration) throw new Error('无法读取时长');
    await ensureVideoFrame(COMPOSE.teacherVideo, 4000);
    const detected = detectGreenScreen(COMPOSE.teacherVideo);
    if (detected) {
      COMPOSE.chroma.keyRgb = detected; COMPOSE.chroma.enabled = true;
      $('#opt-chroma').checked = true; syncChromaUI();
      toast('已自动识别绿幕背景，将抠掉绿色只保留老师上半身', 'success');
    } else {
      toast('未自动识别到绿幕，可在「绿幕抠图」里点「自动检测绿幕」或关闭抠图', '');
    }
    $('#teacher-info').innerHTML = `<span>老师视频：${esc(name)} · ${fmtTime(COMPOSE.teacherDuration)}（含声音，本地合成）</span><button class="slot-change" id="btn-reset-teacher">更换</button>`;
    $('#teacher-info').classList.remove('hidden');
    updateComposeReady();
  } catch (err) { toast('老师视频读取失败：' + err.message, 'error'); }
}
// 预览代理加载：课件（视频或图片）
async function setSlidesFromUrls(items) {
  if (COMPOSE.slidesVideo) { COMPOSE.slidesVideo.pause(); COMPOSE.slidesVideo.remove(); COMPOSE.slidesVideo = null; }
  if (COMPOSE.slidesUrl) URL.revokeObjectURL(COMPOSE.slidesUrl);
  COMPOSE.slidesImages.forEach(im => URL.revokeObjectURL(im.url));
  COMPOSE.slidesImages = []; COMPOSE.slidesFiles = [];
  try {
    const vids = items.filter(x => /\.(mp4|mov|webm|mkv|m4v|3gp)$/i.test(x.name));
    const imgs = items.filter(x => !/\.(mp4|mov|webm|mkv|m4v|3gp)$/i.test(x.name));
    if (vids.length) {
      const it = vids[0];
      COMPOSE.slidesType = 'video';
      COMPOSE.slidesUrl = it.url;
      COMPOSE.slidesVideo = makeHiddenVideo(it.url, true);
      await waitEvent(COMPOSE.slidesVideo, 'loadedmetadata', 15000);
      await ensureVideoFrame(COMPOSE.slidesVideo, 4000);
      COMPOSE.slidesDuration = COMPOSE.slidesVideo.duration || it.duration || 0;
      $('#slides-info').innerHTML = `<span>课件视频：${esc(it.name)} · ${fmtTime(COMPOSE.slidesDuration)}</span><button class="slot-change" id="btn-reset-slides">更换</button>`;
    } else if (imgs.length) {
      COMPOSE.slidesType = 'images'; COMPOSE.slidesDuration = 0;
      imgs.sort((a, b) => (a.name || '').localeCompare(b.name || '', 'zh-CN', { numeric: true }));
      const loaded = imgs.map(x => ({ url: x.url, img: null, name: x.name, file: { name: x.name } }));
      // 图片用原生代理 URL 交给 Image 解码
      await Promise.all(loaded.map(x => new Promise((res, rej) => {
        const im = new Image();
        im.onload = () => { x.img = im; res(); };
        im.onerror = () => rej(new Error('图片读取失败'));
        im.src = x.url;
      })));
      COMPOSE.slidesImages = loaded;
      $('#slides-info').innerHTML = `<span>课件图片：${loaded.length} 页（按文件名排序）</span><button class="slot-change" id="btn-reset-slides">更换</button>`;
    } else { toast('请选择课件视频或课件页图片', 'error'); return; }
    $('#slides-info').classList.remove('hidden');
    updateComposeReady();
  } catch (err) { toast('课件读取失败：' + err.message, 'error'); }
}

let saveLinkBound = false;
function bindSaveLinkOnce() {
  if (saveLinkBound) return;
  saveLinkBound = true;
  const mask = $('#save-modal-mask');
  if (!mask) return;
  mask.addEventListener('click', (e) => { if (e.target === mask) mask.classList.add('hidden'); });
  $('#btn-save-close').addEventListener('click', () => mask.classList.add('hidden'));
  $('#btn-save-copy').addEventListener('click', async () => {
    const inp = $('#save-link-input');
    try { await navigator.clipboard.writeText(inp.value); toast('链接已复制', 'success'); }
    catch (e) { inp.select(); try { document.execCommand('copy'); toast('链接已复制', 'success'); } catch (_) { toast('请长按输入框手动复制', ''); } }
  });
  $('#btn-save-open').addEventListener('click', () => {
    const a = document.createElement('a');
    a.href = $('#save-link-input').value; a.target = '_blank'; a.rel = 'noopener';
    document.body.appendChild(a); a.click(); a.remove();
  });
}
function showSaveLink(url) {
  bindSaveLinkOnce();
  const mask = $('#save-modal-mask');
  if (!mask) return;
  $('#save-link-input').value = url;
  mask.classList.remove('hidden');
}

// 统一下载：安卓 WebView 下 <a download> 常失效，优先调用系统分享/保存
async function downloadBlob(blob, filename) {
  if (!blob) return;
  const file = new File([blob], filename, { type: blob.type || 'video/webm' });
  // 手机端优先用系统分享面板（可保存到相册/文件）
  if (navigator.share && navigator.canShare) {
    try {
      if (navigator.canShare({ files: [file] })) {
        await navigator.share({ files: [file], title: filename });
        return;
      }
    } catch (e) {
      if (e && e.name === 'AbortError') return; // 用户主动取消
    }
  }
  // 安卓 WebView：借助云端服务把文件托管成局域网下载链接
  if (isAndroidWebView()) {
    const base = syncBase();
    if (!base) { toast('安卓上保存文件需先在「数据与备份 → 云服务设置」连接云端服务', 'error'); return; }
    try {
      toast('正在准备下载链接…', '');
      const r = await fetch(`${base}/api/download?name=${encodeURIComponent(filename)}`, {
        method: 'POST', headers: { 'Content-Type': blob.type || 'application/octet-stream' }, body: blob
      });
      const j = await r.json().catch(() => null);
      if (!r.ok || !j || !j.url) throw new Error((j && j.error) || ('服务返回 HTTP ' + r.status));
      showSaveLink(j.url);
      return;
    } catch (e) {
      toast('保存失败：' + e.message + '，请确认云端服务已启动', 'error');
      return;
    }
  }
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = filename; a.rel = 'noopener';
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
  toast('已开始下载；若手机未弹出保存，可长按预览视频保存', '');
}

function toast(msg, type = '', ms = 3400) {
  const el = document.createElement('div');
  el.className = 'toast ' + type;
  el.textContent = msg;
  $('#toast-container').appendChild(el);
  setTimeout(() => el.remove(), ms);
}

/* ---------- IndexedDB ---------- */
let dbPromise = null;
function openDB() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(DB_STORE)) db.createObjectStore(DB_STORE);
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}
async function saveVideo(blob) {
  const db = await openDB();
  const id = uid();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(DB_STORE, 'readwrite');
    tx.objectStore(DB_STORE).put(blob, id);
    tx.oncomplete = () => resolve(id);
    tx.onerror = () => reject(tx.error);
  });
}
async function getVideo(id) {
  if (!id) return null;
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(DB_STORE, 'readonly');
    const req = tx.objectStore(DB_STORE).get(id);
    req.onsuccess = () => resolve(req.result || null);
    req.onerror = () => reject(req.error);
  });
}
async function deleteVideo(id) {
  if (!id) return;
  const db = await openDB();
  return new Promise((resolve) => {
    const tx = db.transaction(DB_STORE, 'readwrite');
    tx.objectStore(DB_STORE).delete(id);
    tx.oncomplete = resolve;
    tx.onerror = resolve;
  });
}

/* ---------- Sample courses ---------- */
function sampleCourses() {
  const now = Date.now();
  return [
    {
      id: 'sample_pythagoras', title: '勾股定理的证明与应用', subject: '数学', grade: '八年级', color: 'indigo',
      description: '从拼图直观理解勾股定理，掌握常见证明思路与实际应用题解法（示例课程）。',
      status: 'published', duration: 750, createdAt: now - 86400000 * 2, videoId: null, progress: 60, quizScore: null,
      chapters: [{ title: '情境导入', time: 0 }, { title: '拼图法证明', time: 180 }, { title: '经典例题', time: 420 }, { title: '课堂小结', time: 630 }],
      notes: [{ id: uid(), time: 45, text: '直角三角形中，斜边永远是直角所对的最长边。' }, { id: uid(), time: 210, text: '拼图法的核心是：大正方形面积用两种方式表示后相等。' }],
      quiz: [
        { id: uid(), question: '直角三角形两直角边分别为 3 和 4，斜边长为？', options: ['5', '6', '7', '√7'], answer: 0, explain: '3² + 4² = 25，故斜边为 5。' },
        { id: uid(), question: '下列各组数中，能构成直角三角形三边的是？', options: ['2, 3, 4', '5, 12, 13', '6, 7, 8', '1, 1, 3'], answer: 1, explain: '5² + 12² = 13²，满足勾股定理。' }
      ]
    },
    {
      id: 'sample_english', title: '一般现在时：从结构到表达', subject: '英语', grade: '七年级', color: 'teal',
      description: '讲清第三人称单数变化规则，结合日常作息话题完成句子转换（示例课程）。',
      status: 'published', duration: 525, createdAt: now - 86400000, videoId: null, progress: 25, quizScore: null,
      chapters: [{ title: '什么是一般现在时', time: 0 }, { title: '动词三单变化', time: 140 }, { title: '否定句与疑问句', time: 320 }, { title: '情景练习', time: 440 }],
      notes: [{ id: uid(), time: 150, text: '以 s / x / ch / sh / o 结尾的动词通常加 -es。' }, { id: uid(), time: 330, text: '否定和疑问借助 do / does，后面动词必须还原为原形。' }],
      quiz: [
        { id: uid(), question: 'She ___ to school by bus every day.', options: ['go', 'goes', 'going', 'went'], answer: 1, explain: '主语 She 为第三人称单数，动词用 goes。' },
        { id: uid(), question: 'Does he ___ football after school?', options: ['plays', 'play', 'playing', 'played'], answer: 1, explain: '助动词 Does 后接动词原形 play。' }
      ]
    },
    {
      id: 'sample_water', title: '水的三态变化与物态转换', subject: '科学', grade: '五年级', color: 'amber',
      description: '用生活中的冰、水、水蒸气现象，理解熔化、凝固、汽化与液化（示例课程）。',
      status: 'published', duration: 620, createdAt: now - 86400000 * 3, videoId: null, progress: 100, quizScore: 100,
      chapters: [{ title: '观察：冰块去哪了', time: 0 }, { title: '三态对比', time: 170 }, { title: '吸热与放热', time: 380 }, { title: '生活中的变化', time: 510 }],
      notes: [{ id: uid(), time: 190, text: '固体有固定形状与体积；液体有固定体积但无固定形状。' }, { id: uid(), time: 395, text: '熔化、汽化吸热；凝固、液化放热。' }],
      quiz: [
        { id: uid(), question: '冰块变成水，属于哪种物态变化？', options: ['凝固', '熔化', '液化', '汽化'], answer: 1, explain: '固态变为液态叫熔化，需要吸收热量。' }
      ]
    }
  ];
}

/* ---------- State ---------- */
let courses = [];
let currentView = 'dashboard';
let currentCourseId = null;
let editingCourseId = null;
let quizAnswers = {};
let currentVideoUrl = null;

function loadCourses() {
  try {
    const raw = localStorage.getItem(LS_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) { courses = parsed; return; }
    }
  } catch (e) { console.warn('读取课程失败', e); }
  courses = sampleCourses();
  saveCourses();
}
function saveCourses() {
  try { localStorage.setItem(LS_KEY, JSON.stringify(courses)); }
  catch (e) { toast('本地存储空间不足，保存失败', 'error'); }
}
const getCourse = (id) => courses.find(c => c.id === id);

/* ---------- Navigation ---------- */
const VIEW_META = {
  dashboard: ['工作台', '课件配头像，按讲解自动翻页同步'],
  compose: ['课件 + 头像同步', '分别上传课件与老师视频，讲解驱动自动翻页'],
  upload: ['上传去停顿剪辑', '上传视频 → 自动去停顿 → 导出与入库'],
  courses: ['课程管理', '整理、编辑、下载与发布你的全部微课'],
  learn: ['播放学习', '倍速回看、进度记忆与时间戳笔记']
};
function switchView(view) {
  if (!VIEW_META[view]) return;
  currentView = view;
  $$('.nav-item').forEach(b => b.classList.toggle('active', b.dataset.view === view));
  $$('.view').forEach(v => v.classList.toggle('active', v.id === 'view-' + view));
  $('#page-title').textContent = VIEW_META[view][0];
  $('#page-subtitle').textContent = VIEW_META[view][1];
  $('#sidebar').classList.remove('open');
  if (view === 'dashboard') renderDashboard();
  if (view === 'courses') renderCourses();
  if (view === 'learn') renderLearnSidebar();
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

/* ---------- Dashboard ---------- */
function renderDashboard() {
  const total = courses.length;
  const published = courses.filter(c => c.status === 'published').length;
  const trimmed = courses.filter(c => c.trimmed).length;
  const totalMinutes = Math.round(courses.reduce((s, c) => s + (c.duration || 0), 0) / 60);
  const savedMinutes = Math.round(courses.reduce((s, c) => s + (c.savedSeconds || 0), 0) / 60);
  const avgProgress = total ? Math.round(courses.reduce((s, c) => s + (c.progress || 0), 0) / total) : 0;
  const stats = [
    { icon: '<rect x="3" y="4" width="18" height="14" rx="2"/><path d="M10 8l5 3-5 3z"/>', cls: 'indigo', val: total, label: `微课总数 · ${published} 节已发布` },
    { icon: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>', cls: 'teal', val: totalMinutes + '′', label: '精剪后累计时长' },
    { icon: '<path d="M6 9l6 6 6-6"/><path d="M4 4h16v5"/><path d="M4 15v5h16v-5"/>', cls: 'amber', val: trimmed, label: '已自动去停顿' },
    { icon: '<path d="M22 12h-4l-3 9L9 3l-3 9H2"/>', cls: 'violet', val: savedMinutes + '′', label: '累计剪掉空白' }
  ];
  $('#stats-grid').innerHTML = stats.map(s => `
    <div class="stat-card"><div class="stat-icon ${s.cls}"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">${s.icon}</svg></div>
    <div><strong>${s.val}</strong><span>${s.label}</span></div></div>`).join('');

  const recent = [...courses].sort((a, b) => b.createdAt - a.createdAt).slice(0, 4);
  $('#recent-list').innerHTML = recent.length ? recent.map(c => `
    <div class="recent-item" data-open-course="${c.id}">
      <div class="recent-thumb cover-${colorOf(c)}">${esc(c.subject)}</div>
      <div class="recent-info">
        <div class="recent-title">${esc(c.title)}</div>
        <div class="recent-meta">${esc(c.grade)} · ${fmtTime(c.duration)} · ${fmtDate(c.createdAt)}${c.trimmed ? ' · 已去停顿' : ''}</div>
      </div>
      <span class="recent-progress">${c.progress || 0}%</span>
    </div>`).join('') : '<p style="color:var(--text-3);text-align:center">还没有课程，上传一段录好的视频试试吧</p>';
}

/* ---------- Courses ---------- */
function renderCourses() {
  const q = ($('#course-search').value || '').trim().toLowerCase();
  const subject = $('#filter-subject').value;
  const list = courses.filter(c => {
    if (subject && c.subject !== subject) return false;
    if (q && !(c.title + ' ' + (c.description || '') + ' ' + c.subject).toLowerCase().includes(q)) return false;
    return true;
  }).sort((a, b) => b.createdAt - a.createdAt);

  $('#course-grid').innerHTML = list.length ? list.map(c => `
    <div class="course-card">
      <div class="course-cover cover-${colorOf(c)}" data-open-course="${c.id}">
        <div class="cover-top">
          <span class="cover-subject">${esc(c.subject)} · ${esc(c.grade)}</span>
          <span class="cover-status">${c.trimmed ? '已自动剪辑' : (c.status === 'published' ? '已发布' : '草稿')}</span>
        </div>
        <div class="cover-title">${esc(c.title)}</div>
        <span class="cover-play"><svg viewBox="0 0 24 24" fill="currentColor"><polygon points="7 4 20 12 7 20 7 4"/></svg></span>
      </div>
      <div class="course-body">
        <p>${esc(c.description || '暂无简介')}</p>
        <div class="course-meta">
          <span><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg>${fmtTime(c.duration)}</span>
          <span><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"/><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z"/></svg>${(c.chapters || []).length} 章节</span>
          <span><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>${(c.notes || []).length} 笔记</span>
        </div>
        <div class="course-footer">
          <span class="mini-progress">进度 ${c.progress || 0}%${c.savedSeconds ? ' · 省时 ' + fmtTime(c.savedSeconds) : ''}</span>
          <div class="course-actions">
            ${c.videoId ? `<button class="btn btn-outline btn-sm" data-download-course="${c.id}">下载</button>` : ''}
            <button class="btn btn-outline btn-sm" data-edit-course="${c.id}">编辑</button>
            <button class="btn btn-primary btn-sm" data-open-course="${c.id}">学习</button>
          </div>
        </div>
      </div>
    </div>`).join('') : `<div class="empty-state"><h4>没有找到匹配的课程</h4><p>换个关键词试试，或者上传一段录好的视频</p></div>`;
}

/* ============================================================
   上传 + 静音检测 + 自动剪辑导出
   ============================================================ */
const TRIM = {
  file: null,
  url: null,
  duration: 0,
  cuts: [],          // { id, start, end, kept }  实际将被剪掉的区间（不含两端余量）
  sensitivity: 'medium',
  minSilence: 0.8,
  padding: 0.2,
  analyzing: false,
  exporting: false,
  cancel: false,
  painting: false,
  resultUrl: null,
  resultCourseId: null,
  resultBlob: null,
  resultExt: 'webm'
};

// 灵敏度倍率叠加在「自适应底噪阈值」上：low 少剪、high 多剪
// （旧的固定 dB 映射方向是反的，且低音量录音会被大量误判静音）
const SENSITIVITY_MUL = { low: 0.8, medium: 1.0, high: 1.5 };

function resetUploadView() {
  if (TRIM.url) URL.revokeObjectURL(TRIM.url);
  TRIM.file = null; TRIM.url = null; TRIM.duration = 0; TRIM.cuts = [];
  $('#source-video').removeAttribute('src');
  $('#source-video').load();
  $('#chk-preview-skip').checked = false;
  $('#analysis-card').classList.add('hidden');
  $('#result-card').classList.add('hidden');
  $('#upload-card').classList.remove('hidden');
}

async function handleVideoFile(file) {
  if (!file) return;
  if (!file.type.startsWith('video/') && !/\.(mp4|webm|mov|mkv|m4v|ogv)$/i.test(file.name)) {
    toast('请选择视频文件', 'error'); return;
  }
  resetUploadView();
  TRIM.file = file;
  TRIM.url = URL.createObjectURL(file);
  const video = $('#source-video');
  video.src = TRIM.url;
  video.load();
  $('#analysis-filename').textContent = file.name;
  $('#analysis-meta').textContent = `${(file.size / 1024 / 1024).toFixed(1)} MB · 正在读取视频信息…`;
  $('#analysis-badge').textContent = '分析中…';
  $('#upload-card').classList.add('hidden');
  $('#result-card').classList.add('hidden');
  $('#analysis-card').classList.remove('hidden');

  try {
    await new Promise((resolve, reject) => {
      if (video.readyState >= 1) return resolve();
      video.onloadedmetadata = resolve;
      video.onerror = () => reject(new Error('无法播放此视频格式'));
      setTimeout(() => reject(new Error('读取视频超时')), 15000);
    });
    TRIM.duration = isFinite(video.duration) ? video.duration : 0;
    if (!TRIM.duration) throw new Error('无法获取视频时长');
    await analyzeSilence();
  } catch (err) {
    $('#analysis-meta').textContent = err.message + '；建议先用格式工厂/剪映转成 MP4 再上传。';
    $('#analysis-badge').textContent = '解析失败';
    toast(err.message, 'error');
  }
}

async function analyzeSilence() {
  TRIM.analyzing = true;
  $('#analysis-badge').textContent = '分析中…';
  $('#analysis-meta').textContent = `${(TRIM.file.size / 1024 / 1024).toFixed(1)} MB · 原时长 ${fmtTime(TRIM.duration)} · 正在检测语音停顿…`;
  try {
    const buf = await TRIM.file.arrayBuffer();
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    const ctx = new AudioCtx();
    let audioBuffer;
    try {
      audioBuffer = await ctx.decodeAudioData(buf);
    } finally {
      ctx.close().catch(() => {});
    }
    const winSec = 0.05;
    const sr = audioBuffer.sampleRate;
    const win = Math.max(1, Math.floor(sr * winSec));
    const ch0 = audioBuffer.getChannelData(0);
    const ch1 = audioBuffer.numberOfChannels > 1 ? audioBuffer.getChannelData(1) : null;
    const rms = [];
    for (let i = 0; i < ch0.length; i += win) {
      let sum = 0, n = 0;
      const end = Math.min(i + win, ch0.length);
      for (let j = i; j < end; j++) {
        const v = ch1 ? (ch0[j] + ch1[j]) * 0.5 : ch0[j];
        sum += v * v; n++;
      }
      rms.push(Math.sqrt(sum / Math.max(1, n)));
    }
    // 自适应阈值：以整段音频 20% 分位（底噪）为基准，不再写死 -38dB。
    // 手机/远距离录音整体音量偏低时，固定阈值会把正常讲解判成静音，
    // 导致 11 分钟素材被剪成 4 分钟。
    const sorted = rms.slice().sort((a, b) => a - b);
    // 取低 10% 分位作底噪（全程都是讲解时 20% 分位会落在讲解音量上，
    // 乘系数后反而把讲解判成静音），且阈值不得高于中位数的一半，
    // 保证至少一半窗口被判为有声。
    const noiseFloor = sorted.length ? sorted[Math.floor(sorted.length * 0.1)] : 0;
    const median = sorted.length ? sorted[Math.floor(sorted.length * 0.5)] : 0;
    const mul = SENSITIVITY_MUL[TRIM.sensitivity] || 1;
    const threshold = Math.max(Math.pow(10, -60 / 20),
      Math.min(noiseFloor * 2.0 * mul, median * 0.5));
    const dbText = (20 * Math.log10(threshold)).toFixed(1);
    const minSilence = TRIM.minSilence;
    const pad = TRIM.padding;
    const scale = Math.min(1, TRIM.duration / audioBuffer.duration || 1);
    const rawCuts = [];
    let start = null;
    for (let i = 0; i <= rms.length; i++) {
      const isSilent = i < rms.length && rms[i] < threshold;
      const t = i * winSec * scale;
      if (isSilent) {
        if (start === null) start = t;
      } else if (start !== null) {
        const s = start, e = Math.min(t, TRIM.duration);
        if (e - s >= minSilence) {
          const cs = s + pad, ce = e - pad;
          if (ce - cs >= 0.15) rawCuts.push({ id: uid(), start: cs, end: ce, kept: false });
        }
        start = null;
      }
    }
    // 安全阀：累计裁剪不超过总时长 25%，超出的段自动保留。
    // 正常讲课停顿一般 <10%，超过 25% 基本可判定是阈值误判，宁可不剪。
    const maxCut = TRIM.duration * 0.25;
    let cutTotal = 0;
    rawCuts.sort((a, b) => (b.end - b.start) - (a.end - a.start));
    for (const c of rawCuts) {
      const len = c.end - c.start;
      if (cutTotal + len > maxCut) c.kept = true;
      else cutTotal += len;
    }
    rawCuts.sort((a, b) => a.start - b.start);
    TRIM.cuts = rawCuts;
    renderTrimUI();
    $('#analysis-meta').textContent = `${(TRIM.file.size / 1024 / 1024).toFixed(1)} MB · 原时长 ${fmtTime(TRIM.duration)} · 检测到 ${rawCuts.length} 段长停顿 · 自适应阈值 ${dbText} dB（最多剪 25%）`;
    $('#analysis-badge').textContent = '分析完成';
    if (!rawCuts.length) toast('未检测到明显的长停顿，可直接导出原视频', 'success');
  } catch (err) {
    console.warn('音频解码失败', err);
    TRIM.cuts = [];
    renderTrimUI();
    $('#analysis-meta').textContent = '无法解析该视频的音轨（可能是 MOV/MKV 编码），仍可直接导出完整视频；建议转换为 MP4 后重试以获得自动去停顿。';
    $('#analysis-badge').textContent = '仅支持导出';
    toast('音轨解析失败，建议转换为 MP4 再上传', 'error');
  } finally {
    TRIM.analyzing = false;
  }
}

function getActiveCuts() {
  return TRIM.cuts.filter(c => !c.kept).sort((a, b) => a.start - b.start);
}
function computeKeepSegments() {
  const cuts = getActiveCuts();
  const keeps = [];
  let cursor = 0;
  for (const c of cuts) {
    if (c.start > cursor + 0.05) keeps.push({ start: cursor, end: c.start });
    cursor = Math.max(cursor, c.end);
  }
  if (cursor < TRIM.duration - 0.05) keeps.push({ start: cursor, end: TRIM.duration });
  return keeps;
}

function renderTrimUI() {
  const active = getActiveCuts();
  const cutSec = active.reduce((s, c) => s + (c.end - c.start), 0);
  const keepSec = Math.max(0, TRIM.duration - cutSec);
  const pct = TRIM.duration ? Math.round(cutSec / TRIM.duration * 100) : 0;

  $('#trim-stats').innerHTML = `
    <div class="trim-stat"><span>原视频时长</span><strong>${fmtTime(TRIM.duration)}</strong></div>
    <div class="trim-stat cut-stat"><span>将剪掉停顿</span><strong>${fmtTime(cutSec)}</strong></div>
    <div class="trim-stat accent"><span>精剪后时长</span><strong>${fmtTime(keepSec)}</strong></div>
    <div class="trim-stat"><span>压缩比例</span><strong>${pct}%</strong></div>`;

  // Timeline blocks
  const keeps = computeKeepSegments();
  const blocks = [];
  keeps.forEach(k => blocks.push({ type: 'keep', start: k.start, end: k.end }));
  active.forEach(c => blocks.push({ type: 'cut', cut: c, start: c.start, end: c.end }));
  blocks.sort((a, b) => a.start - b.start);
  $('#timeline').innerHTML = blocks.map(b => {
    const w = TRIM.duration ? Math.max(0.6, (b.end - b.start) / TRIM.duration * 100) : 1;
    return `<button class="tl-block ${b.type}" style="--w:${w}%" data-cut-id="${b.cut ? b.cut.id : ''}" title="${fmtTime(b.start)} - ${fmtTime(b.end)} · ${b.type === 'keep' ? '保留' : '将剪掉的停顿（点击可保留）'}"></button>`;
  }).join('');

  $('#silence-list').innerHTML = TRIM.cuts.length ? TRIM.cuts.map((c, i) => `
    <label class="silence-item ${c.kept ? 'kept' : ''}" data-cut-toggle="${c.id}">
      <input type="checkbox" ${c.kept ? 'checked' : ''} />
      <span>停顿 ${i + 1}</span>
      <span class="s-time">${fmtTime(c.start)} – ${fmtTime(c.end)}</span>
      <span class="s-dur">${(c.end - c.start).toFixed(1)} 秒${c.kept ? ' · 保留' : ' · 剪掉'}</span>
    </label>`).join('') : '<p style="font-size:11.5px;color:var(--text-3);margin:0">没有检测到超过设定时长的停顿，可适当提高灵敏度或缩短最短静音时长。</p>';

  $('#export-summary').innerHTML = active.length
    ? `将自动剪掉 <strong>${active.length}</strong> 段停顿，精剪后约 <strong>${fmtTime(keepSec)}</strong>`
    : `没有需要剪掉的停顿，将导出完整视频（${fmtTime(TRIM.duration)}）`;
}

function toggleCut(id) {
  const c = TRIM.cuts.find(x => x.id === id);
  if (!c) return;
  c.kept = !c.kept;
  renderTrimUI();
}

const isMobileDevice = () => /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent) || Math.min(screen.width, screen.height) <= 560;
const hasRVFC = typeof HTMLVideoElement !== 'undefined' && 'requestVideoFrameCallback' in HTMLVideoElement.prototype;

// 以视频「真实解码帧」为时钟驱动绘制。相比 requestAnimationFrame 空转，
// 能避免重复帧/丢帧导致的画面抖动，并让画面时间戳与音轨严格对齐。
function onVideoFrames(video, draw, isActive) {
  let rafId = null, rvfcId = null, stopped = false;
  const schedule = () => {
    if (hasRVFC && typeof video.requestVideoFrameCallback === 'function') {
      rvfcId = video.requestVideoFrameCallback(tick);
    } else {
      rafId = requestAnimationFrame(tick);
    }
  };
  const tick = (now, metadata) => {
    if (stopped || (isActive && !isActive())) return;
    try {
      draw(metadata && typeof metadata.mediaTime === 'number' ? metadata.mediaTime : video.currentTime);
    } catch (e) {
      // 单帧绘制异常不能让回调链断掉：旧实现会在此直接抛出，RVFC 不再续订，
      // 之后永远不再推帧，导出成片就只剩第一帧（声音却完整录完）。
      console.warn('合成帧绘制异常（已跳过该帧）', e);
    }
    schedule();
  };
  if (hasRVFC && typeof video.requestVideoFrameCallback === 'function') {
    rvfcId = video.requestVideoFrameCallback(tick);
  } else {
    rafId = requestAnimationFrame(tick);
  }
  return () => {
    stopped = true;
    if (rvfcId != null && typeof video.cancelVideoFrameCallback === 'function') video.cancelVideoFrameCallback(rvfcId);
    if (rafId != null) cancelAnimationFrame(rafId);
  };
}

// 画布采集：优先「手动按需出帧 captureStream(0)+requestFrame」，让每一帧与视频解码帧一一对应，
// 避免固定 24fps 重采样产生的拍频抖动；不支持时降级为固定帧率。
function captureCanvasFrames(canvas, fps = 24) {
  try {
    const probe = canvas.captureStream(0);
    const track = probe.getVideoTracks()[0];
    if (track && typeof track.requestFrame === 'function') {
      const cap = { stream: probe, manual: true, frames: 0, lastAt: 0 };
      cap.requestFrame = () => {
        try { track.requestFrame(); cap.frames++; cap.lastAt = performance.now(); } catch (e) {}
      };
      return cap;
    }
    probe.getTracks().forEach(t => t.stop());
  } catch (e) {}
  const stream = canvas.captureStream(fps);
  // 固定帧率轨由浏览器自动出帧，frames 用一个可信的占位值，避免误判为「没画面」
  return { stream, requestFrame: () => {}, manual: false, frames: Infinity, lastAt: 0 };
}

// 确定性出帧时钟：本机导出不再依赖 requestVideoFrameCallback / rAF 驱动画布。
// 浏览器在切后台、锁屏、隐藏标签页、甚至某些省电策略下会停掉这两者，而 <video>
// 仍在播放、音轨仍在录制，结果就是「完整声音 + 一张静止图」。setInterval 在前台
// 稳定出帧；真被节流时由结束时的帧数自检明确报错，绝不静默交付坏文件。
function startFrameClock(push, shouldRun, fps = 24) {
  const st = { frames: 0, errors: 0, firstError: null, stopped: false, timer: null };
  st.timer = setInterval(() => {
    if (st.stopped || !shouldRun()) return;
    try { push(); st.frames++; }
    catch (e) {
      st.errors++;
      if (!st.firstError) st.firstError = e;
      console.warn('出帧绘制异常（已跳过该帧）', e);
    }
  }, Math.max(16, Math.round(1000 / fps)));
  st.stop = () => { st.stopped = true; clearInterval(st.timer); };
  return st;
}

// 开录前检查画布是否只有底色：素材没解码出来时 drawCompositeFrame 只画了 #eef1ff，
// 这种情况录 11 分钟也只是空白，必须提前拦住。
function canvasIsBlank(canvas) {
  try {
    const ctx = canvas.getContext('2d');
    const pts = [[.5, .5], [.2, .3], [.8, .7], [.12, .15], [.88, .85], [.5, .12]];
    for (const [px, py] of pts) {
      const d = ctx.getImageData(Math.floor(canvas.width * px), Math.floor(canvas.height * py), 1, 1).data;
      if (!(d[0] === 238 && d[1] === 241 && d[2] === 255)) return false;
    }
    return true;
  } catch (e) { return false; }
}

// 编码优先级：H.264/AAC（最通用） > VP8/WebM（轻量实时） > VP9（重，仅兜底）
// 注意：不能放裸 'video/mp4'。Chrome 会接受它却自行挑 VP9+Opus 塞进 MP4 容器，
// 产出的 .mp4 在微信/系统播放器/剪辑软件里都打不开。宁可退回 WebM 并保证
// 容器与扩展名一致。
function pickMimeType() {
  const list = [
    'video/mp4;codecs=avc1.42E01E,mp4a.40.2',
    'video/mp4;codecs=avc1.4D401E,mp4a.40.2',
    'video/mp4;codecs=avc1.640028,mp4a.40.2',
    'video/mp4;codecs=avc1,mp4a.40.2',
    'video/mp4;codecs=avc1.42E01E,opus',
    'video/webm;codecs=vp8,opus',
    'video/webm;codecs=vp9,opus',
    'video/webm'
  ];
  return list.find(t => window.MediaRecorder && MediaRecorder.isTypeSupported(t)) || '';
}

// 兼容安卓 WebView：video.captureStream() 常缺失或不含音轨，改用 AudioContext 提取音频轨
const AUDIO_NODE_CACHE = new WeakMap();
function getVideoAudioTracks(video, monitor = false) {
  // 1) 优先 captureStream（桌面 Chrome/Edge），不会接管元素音频
  if (typeof video.captureStream === 'function') {
    try {
      const tracks = video.captureStream().getAudioTracks();
      if (tracks && tracks.length) return tracks;
    } catch (e) { /* 继续降级 */ }
  }
  // 2) 降级：AudioContext.createMediaElementSource -> MediaStreamDestination
  //    注意：一个 video 元素只能 createMediaElementSource 一次，用 WeakMap 缓存
  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return [];
    let entry = AUDIO_NODE_CACHE.get(video);
    if (!entry) {
      const ctx = new AudioCtx();
      const src = ctx.createMediaElementSource(video);
      const dest = ctx.createMediaStreamDestination();
      src.connect(dest);
      if (monitor) src.connect(ctx.destination); // 保证预览/试听仍能听到老师声音
      entry = { ctx, src, dest };
      AUDIO_NODE_CACHE.set(video, entry);
    } else if (monitor) {
      try { entry.src.connect(entry.ctx.destination); } catch (e) {}
    }
    if (entry.ctx.state === 'suspended') entry.ctx.resume().catch(() => {});
    return entry.dest.stream.getAudioTracks();
  } catch (e) {
    console.warn('提取视频音轨失败', e);
    return [];
  }
}
function closeVideoAudio(video) {
  const entry = AUDIO_NODE_CACHE.get(video);
  if (entry) {
    try { entry.src.disconnect(); } catch (e) {}
    entry.ctx.close().catch(() => {});
    AUDIO_NODE_CACHE.delete(video);
  }
}

// 手机端切后台/锁屏会暂停 rAF，这里给出提示并监听可见性
function warnBackgroundExport(onHide) {
  const handler = () => { if (document.hidden && onHide()) toast('请勿切到后台或锁屏，否则合成会中断', 'error'); };
  document.addEventListener('visibilitychange', handler);
  return () => document.removeEventListener('visibilitychange', handler);
}

function waitEvent(el, event, timeout = 8000) {
  return new Promise((resolve) => {
    let done = false;
    const finish = () => { if (done) return; done = true; el.removeEventListener(event, finish); clearTimeout(timer); resolve(); };
    const timer = setTimeout(finish, timeout);
    el.addEventListener(event, finish, { once: true });
  });
}

async function exportEditedVideo() {
  if (TRIM.exporting || !TRIM.file) return;
  if (typeof MediaRecorder === 'undefined') { toast('当前浏览器不支持视频合成，请使用 Chrome 或 Edge', 'error'); return; }
  const keeps = computeKeepSegments();
  if (!keeps.length) { toast('没有可导出的画面', 'error'); return; }

  TRIM.exporting = true; TRIM.cancel = false;
  $('#btn-export').disabled = true;
  $('#btn-export-cancel').classList.remove('hidden');
  $('#export-progress').classList.remove('hidden');
  $('#export-progress-fill').style.width = '0%';
  $('#export-progress-text').textContent = '准备合成…';
  $('#export-note').textContent = '正在浏览器本地逐段合成精简视频，请保持页面打开…';

  let workVideo = null, stream = null, recorder = null, workUrl = null, unbindBg = null, frameClock = null;
  try {
    workUrl = URL.createObjectURL(TRIM.file);
    workVideo = document.createElement('video');
    workVideo.src = workUrl;
    workVideo.playsInline = true;
    workVideo.setAttribute('webkit-playsinline', '');
    workVideo.setAttribute('playsinline', '');
    workVideo.preload = 'auto';
    workVideo.className = 'export-hidden-video';
    workVideo.muted = false;
    document.body.appendChild(workVideo);
    await waitEvent(workVideo, 'loadedmetadata', 15000);
    if (!isFinite(workVideo.duration) || !workVideo.videoWidth) throw new Error('视频无法解码');

    const canvas = document.createElement('canvas');
    const maxSide = isMobileDevice() ? 720 : 1280;
    const scale = Math.min(1, maxSide / Math.max(workVideo.videoWidth, workVideo.videoHeight));
    canvas.width = Math.max(2, Math.round(workVideo.videoWidth * scale / 2) * 2);
    canvas.height = Math.max(2, Math.round(workVideo.videoHeight * scale / 2) * 2);
    const ctx = canvas.getContext('2d');
    TRIM.painting = true;
    const cap = captureCanvasFrames(canvas, 24);
    const drawFrame = () => {
      if (!TRIM.painting || workVideo.paused) return;
      if (workVideo.readyState >= 2) {
        ctx.drawImage(workVideo, 0, 0, canvas.width, canvas.height);
        cap.requestFrame();
      }
    };
    // 固定 24fps 确定性出帧：与合成页一样不依赖解码帧回调，前台稳定、后台被节流时由帧数自检拦住
    frameClock = startFrameClock(drawFrame, () => TRIM.painting && !TRIM.cancel && !workVideo.paused && !workVideo.ended, 24);
    const tracks = [...cap.stream.getVideoTracks()];
    const aTracks = getVideoAudioTracks(workVideo);
    if (aTracks.length) tracks.push(...aTracks);
    stream = new MediaStream(tracks);
    unbindBg = warnBackgroundExport(() => TRIM.exporting);
    const mime = pickMimeType();
    TRIM.resultExt = (mime && mime.includes('mp4')) ? 'mp4' : 'webm';
    recorder = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined);
    const chunks = [];
    recorder.ondataavailable = (e) => { if (e.data && e.data.size > 0) chunks.push(e.data); };
    const stopped = new Promise((resolve) => { recorder.onstop = resolve; });
    recorder.start(1000);
    drawFrame();

    const totalKeep = keeps.reduce((s, k) => s + (k.end - k.start), 0);
    let doneSec = 0;
    const startWall = Date.now();

    for (let i = 0; i < keeps.length; i++) {
      if (TRIM.cancel) break;
      const seg = keeps[i];
      // 跳转前暂停录制器，避免把跳转时的静音/冻结帧录进成片造成卡顿
      if (i > 0 && recorder.state === 'recording' && typeof recorder.pause === 'function') {
        try { recorder.pause(); } catch (e) {}
      }
      const target = Math.min(seg.start, Math.max(0, workVideo.duration - 0.05));
      if (Math.abs(workVideo.currentTime - target) > 0.03) {
        const seeked = waitEvent(workVideo, 'seeked', 6000);
        workVideo.currentTime = target;
        await seeked;
      }
      try { await workVideo.play(); }
      catch (playErr) { throw new Error('浏览器阻止了自动播放，请再次点击开始并允许播放声音'); }
      if (recorder.state === 'paused' && typeof recorder.resume === 'function') {
        try { recorder.resume(); } catch (e) {}
      }
      await new Promise((resolve) => {
        let lastPos = -1, stall = 0;
        const check = () => {
          if (TRIM.cancel || workVideo.ended || workVideo.currentTime >= seg.end - 0.04) return resolve();
          // 卡帧检测：连续 8 秒无推进则放弃等待，避免手机端无限挂起
          if (Math.abs(workVideo.currentTime - lastPos) < 0.005) stall++; else stall = 0;
          lastPos = workVideo.currentTime;
          if (stall > 320) return resolve();
          setTimeout(check, 120);   // 后台标签页 rAF 停摆会挂死进度等待
        };
        check();
      });
      workVideo.pause();
      doneSec += seg.end - seg.start;
      const pct = Math.min(99, Math.round(doneSec / Math.max(1, totalKeep) * 100));
      $('#export-progress-fill').style.width = pct + '%';
      const used = (Date.now() - startWall) / 1000;
      const eta = pct > 5 ? Math.round(used / pct * (100 - pct)) : 0;
      $('#export-progress-text').textContent = `合成中 ${pct}% · 预计剩余 ${fmtTime(eta)}`;
    }
    if (frameClock) frameClock.stop();
    if (recorder.state !== 'inactive') recorder.stop();
    await stopped;
    tracks.forEach(t => t.stop());

    if (frameClock && frameClock.errors > 0) {
      throw new Error(`剪辑过程中有 ${frameClock.errors} 帧绘制失败：${frameClock.firstError && frameClock.firstError.message}`);
    }
    if (cap.manual && cap.frames < totalKeep * 24 * 0.15) {
      throw new Error(`画面只更新了 ${cap.frames} 帧（预期约 ${Math.round(totalKeep * 24)} 帧）；通常是页面被切到后台/锁屏或浏览器限制了定时器，请保持页面在前台后重试`);
    }
    if (TRIM.cancel) {
      $('#export-progress').classList.add('hidden');
      $('#export-note').textContent = '已取消剪辑。';
      toast('已取消剪辑');
      return;
    }
    const blob = new Blob(chunks, { type: mime || (chunks[0] && chunks[0].type) || 'video/webm' });
    if (!blob.size) throw new Error('没有生成有效视频文件');

    const activeCuts = getActiveCuts();
    const savedSeconds = Math.round(activeCuts.reduce((s, c) => s + (c.end - c.start), 0));
    const finalDuration = Math.max(1, Math.round(TRIM.duration - savedSeconds));
    const baseName = TRIM.file.name.replace(/\.[^.]+$/, '');
    const title = baseName + '（已去停顿）';
    const videoId = await saveVideo(blob);
    const course = {
      id: uid(), title, subject: '其他', grade: '通用',
      description: `由「上传自动剪辑」生成：自动剪掉 ${activeCuts.length} 段停顿，共节省 ${fmtTime(savedSeconds)}。`,
      color: 'teal', status: 'published', duration: finalDuration, createdAt: Date.now(),
      videoId, progress: 0, quizScore: null, trimmed: true, savedSeconds, cutCount: activeCuts.length,
      chapters: [{ title: '精剪后完整讲解', time: 0 }], notes: [], quiz: []
    };
    courses.unshift(course);
    saveCourses();

    if (TRIM.resultUrl) URL.revokeObjectURL(TRIM.resultUrl);
    TRIM.resultUrl = URL.createObjectURL(blob);
    TRIM.resultBlob = blob;
    TRIM.resultCourseId = course.id;
    $('#result-video').src = TRIM.resultUrl;
    $('#result-title').textContent = title;
    $('#result-detail').textContent = `原时长 ${fmtTime(TRIM.duration)} → 精剪后 ${fmtTime(finalDuration)} · 自动剪掉 ${activeCuts.length} 段停顿 · 省时 ${fmtTime(savedSeconds)}`;
    $('#result-course-title').value = title;
    $('#result-subject').value = '其他';
    $('#result-grade').value = '通用';
    const dl = $('#btn-download');
    dl.href = TRIM.resultUrl;
    dl.download = `${baseName}_已去停顿.${TRIM.resultExt}`;
    dl.onclick = (e) => { e.preventDefault(); downloadBlob(blob, dl.download); };
    $('#result-card').classList.remove('hidden');
    $('#export-progress-fill').style.width = '100%';
    $('#export-progress-text').textContent = '剪辑完成 100%';
    $('#export-note').textContent = '剪辑结果已自动加入课程库，可点上方按钮下载精简视频文件。';
    renderDashboard(); renderCourses(); renderLearnSidebar();
    $('#result-card').scrollIntoView({ behavior: 'smooth', block: 'start' });
    toast('自动剪辑完成，已导出并加入课程库', 'success');
  } catch (err) {
    console.error('剪辑导出失败', err);
    toast('剪辑失败：' + err.message, 'error');
    $('#export-note').textContent = '剪辑失败：' + err.message + '；可尝试转换为 MP4 (H.264 + AAC) 后重试。';
  } finally {
    TRIM.exporting = false;
    TRIM.painting = false;
    if (frameClock) frameClock.stop();
    if (unbindBg) unbindBg();
    $('#btn-export').disabled = false;
    $('#btn-export-cancel').classList.add('hidden');
    if (workVideo) { workVideo.pause(); closeVideoAudio(workVideo); workVideo.remove(); }
    if (stream) stream.getTracks().forEach(t => t.stop());
  }
}

/* ============================================================
   双画面同步合成：课件主画面 + 右下角老师头像
   以老师讲解为时钟，自动翻页，保证课件/声音/口型对齐
   ============================================================ */
const COMPOSE = {
  slidesType: null,       // 'video' | 'images'
  slidesUrl: null,
  slidesVideo: null,
  slidesImages: [],       // [{url, img, name, file}]
  slidesFiles: [],        // 原始课件文件（云端合成上传用）
  slidesDuration: 0,
  teacherFile: null,
  teacherUrl: null,
  teacherVideo: null,
  teacherDuration: 0,
  teacherCodec: null,     // 上传时探测出的编码，用于提前告知浏览器是否支持
  slidesCodec: null,
  nativeTeacherUri: null, // 原生合成用：老师原片 content:// URI（画质无损）
  nativeSlideUris: [],    // 原生合成用：课件原片 content:// URI 数组
  speechSegments: [],     // [{start, end}]
  slideSegments: [],      // 课件视频按画面变化切出的页区间
  slideFrameCache: null,  // 课件视频每页预抽帧缓存，避免合成时逐帧 seek 导致抖动
  pagePlan: [],           // [{slideIndex, start, end, label}]
  playing: false,
  exporting: false,
  cancel: false,
  seeking: false,          // 正在 seek，期间禁止抓帧/绘制，避免旧解码帧被抠图缓存
  seekToken: 0,            // 拖动防乱序令牌
  slidesLive: false,       // 课件视频是否正实时跟随老师时钟播放
  slidesRate: 1,           // 课件视频跟随播放速率
  frameSerial: 0,          // 老师视频真实解码帧序号（抠图缓存签名用，不能用 currentTime）
  resultUrl: null,
  resultBlob: null,
  resultCourseId: null,
  avatarPos: null,        // { x, y } 归一化左上角坐标(0..1)，null 表示按快捷锚点
  avatarAnchor: 'br',     // 快捷对齐锚点 tl/tc/tr/ml/mc/mr/bl/bc/br
  avatarGuides: null,     // 拖动时的对齐参考线 { v: x|null, h: y|null }
  avatarDragging: false,
  avatarSizePct: null,    // 头像边长占画布宽度的百分比；null 表示沿用下拉框预设
  avatarResizing: false,
  chroma: {
    enabled: true,        // 是否开启绿幕抠图
    strength: 45,         // 0..100 抠图强度
    softness: 35,         // 0..100 边缘柔化
    keyRgb: [0, 177, 64], // 绿幕参考色 RGB
    crop: 'upper',        // upper | head | full
    bg: 'none',           // none | white | soft
    headTrim: 'auto',     // auto | manual | off：裁掉老师头顶上方的绿幕空白
    headRoom: 0.04,       // 头顶留白（占老师视频高度比例）0..0.15
    headTrimManual: 0,    // 手动裁掉的头顶比例
    headTopRatio: null,   // 自动检测到的头顶位置（占视频高度比例）
    headBgClean: true,    // 直接清掉头顶线以上的真实背景（墙面/壁画等非绿幕内容）
    headClean: 0.08,      // 清理高度（占头像取景框高度比例）0..0.35
    headFallback: 0.12,   // 识别不出头顶时的保守头顶线（占老师视频高度比例）
    canvas: null          // 复用的离屏抠图画布
  },
  slideMask: {            // 课件录屏自带的老师摄像头小窗遮挡（归一化矩形）
    enabled: false,
    x: 0.72, y: 0.46, w: 0.26, h: 0.5,   // 默认框（未单独调整的片段用它）
    perPage: {},          // { [slideIndex]: {x,y,w,h} }：每个课件片段独立的遮挡框
    _activeIdx: 0,        // 当前预览/导出所在的片段，保证翻页后自动跟随
    _color: null,
    dragging: false, resizing: false
  }
};

function makeHiddenVideo(url, muted = true) {
  const v = document.createElement('video');
  v.src = url; v.muted = muted; v.playsInline = true;
  v.setAttribute('webkit-playsinline', '');
  v.setAttribute('playsinline', '');
  v.preload = 'auto';
  v.className = 'export-hidden-video';
  document.body.appendChild(v);
  return v;
}

// 强制解出第一帧。隐藏/极小尺寸的视频元素在部分浏览器（尤其安卓 WebView 与
// Chrome 的省电策略下）只会加载元数据，readyState 长期停在 1，必须 play() 后才解码。
// 非静音视频还会受自动播放策略限制，先临时静音再播放；上传/合成都是用户手势，
// 静音播放一定被允许。解完立刻暂停并把时间拨回 0，不产生可闻声音、不影响录制。
// 上传时探测视频编码。MP4 的 stsd box 里带 fourcc，扫字节即可，不依赖 <video> 解码。
// 浏览器 <video> 基本只保证 H.264 / VP8 / VP9(WebM)；HEVC/H.265 在 Chrome 桌面版
// 默认解不了，表现就是「能读到时长、画面永远空白」，等到合成才报错太晚。
async function probeVideoCodec(file) {
  if (!file) return null;
  try {
    const b = new Uint8Array(await file.arrayBuffer());
    const tags = [['avc1', 'H.264'], ['avc3', 'H.264'], ['hvc1', 'HEVC/H.265'], ['hev1', 'HEVC/H.265'],
      ['av01', 'AV1'], ['vp09', 'VP9'], ['mp4v', 'MPEG-4 Part2']];
    const hit = new Set();
    const CH = 8192;
    for (let off = 0; off < b.length; off += CH) {
      const s = String.fromCharCode.apply(null, b.subarray(off, Math.min(off + CH, b.length)));
      for (const [tag, label] of tags) if (s.indexOf(tag) >= 0) hit.add(label);
    }
    const labels = [...hit];
    return { labels, supported: labels.length > 0 && labels.every(l => l === 'H.264' || l === 'VP9') };
  } catch (e) { return null; }
}

function warnUnsupportedCodec(label, codec) {
  if (!codec || !codec.labels.length || codec.supported) return '';
  const c = codec.labels.join('/');
  toast(`${label}编码为 ${c}，当前浏览器很可能解不出画面（预览空白、合成失败）。请转成 H.264 + AAC 的 MP4 再上传，或改用 APP 内云端合成（服务端 ffmpeg 支持该格式）`, 'error', 9000);
  return `<em class="codec-warn">⚠ ${c} 编码：浏览器多半不支持，建议转 H.264 或用云端合成</em>`;
}

async function ensureVideoFrame(video, timeoutMs = 6000) {
  if (!video) return false;
  const ok = () => video.readyState >= 2 && video.videoWidth > 0;
  if (ok()) return true;
  const wasMuted = video.muted;
  try { await video.play(); }
  catch (e) {
    try { video.muted = true; await video.play(); } catch (e2) { /* 继续靠等待兜底 */ }
  }
  const t0 = Date.now();
  while (!ok() && Date.now() - t0 < timeoutMs) await new Promise(r => setTimeout(r, 100));
  try { video.pause(); } catch (e) {}
  if (video.muted !== wasMuted) { try { video.muted = wasMuted; } catch (e) {} }
  try { if (Math.abs(video.currentTime) > 0.03) video.currentTime = 0; } catch (e) {}
  return ok();
}

function cleanupComposeMedia() {
  if (COMPOSE.stopPreviewFrames) { COMPOSE.stopPreviewFrames(); COMPOSE.stopPreviewFrames = null; }
  if (COMPOSE.slidesVideo) { COMPOSE.slidesVideo.pause(); COMPOSE.slidesVideo.remove(); COMPOSE.slidesVideo = null; }
  if (COMPOSE.teacherVideo) { COMPOSE.teacherVideo.pause(); closeVideoAudio(COMPOSE.teacherVideo); COMPOSE.teacherVideo.remove(); COMPOSE.teacherVideo = null; }
  if (COMPOSE.slidesUrl) URL.revokeObjectURL(COMPOSE.slidesUrl);
  if (COMPOSE.teacherUrl) URL.revokeObjectURL(COMPOSE.teacherUrl);
  if (COMPOSE.resultUrl) URL.revokeObjectURL(COMPOSE.resultUrl);
  COMPOSE.slidesUrl = null; COMPOSE.teacherUrl = null; COMPOSE.resultUrl = null;
  COMPOSE.slidesImages.forEach(im => URL.revokeObjectURL(im.url));
  COMPOSE.slidesImages = [];
  COMPOSE.slidesFiles = [];
  COMPOSE.slidesType = null; COMPOSE.teacherFile = null;
  COMPOSE.teacherCodec = null; COMPOSE.slidesCodec = null;
  COMPOSE.nativeTeacherUri = null; COMPOSE.nativeSlideUris = [];
  COMPOSE.speechSegments = []; COMPOSE.slideSegments = []; COMPOSE.slideFrameCache = null; COMPOSE.pagePlan = [];
  COMPOSE.playing = false; COMPOSE.exporting = false;
  COMPOSE.seeking = false; COMPOSE.slidesLive = false; COMPOSE.slidesRate = 1;
  COMPOSE.frameSerial = 0; COMPOSE.seekToken++;
  COMPOSE.avatarPos = null; COMPOSE.avatarAnchor = 'br'; COMPOSE.avatarGuides = null; COMPOSE.avatarDragging = false;
  COMPOSE.avatarSizePct = null; COMPOSE.avatarResizing = false;
  COMPOSE.chroma.enabled = true; COMPOSE.chroma.strength = 45; COMPOSE.chroma.softness = 35;
  COMPOSE.chroma.keyRgb = [0, 177, 64]; COMPOSE.chroma.crop = 'upper'; COMPOSE.chroma.bg = 'none';
  COMPOSE.chroma.headTrim = 'auto'; COMPOSE.chroma.headRoom = 0.04; COMPOSE.chroma.headTrimManual = 0;
  COMPOSE.chroma.headTopRatio = null; COMPOSE.chroma._probeFrame = null;
  COMPOSE.chroma.subjectBox = null; COMPOSE.chroma.wallRatio = 0;
  COMPOSE.chroma.headBgClean = true; COMPOSE.chroma.headClean = 0.08;
  COMPOSE.chroma._lastSig = null; COMPOSE.chroma._lastCanvas = null;
  const chEn = $('#opt-chroma'); if (chEn) chEn.checked = true;
  const chStr = $('#opt-chroma-strength'); if (chStr) chStr.value = 45;
  const chSoft = $('#opt-chroma-soft'); if (chSoft) chSoft.value = 35;
  const chCrop = $('#opt-avatar-crop'); if (chCrop) chCrop.value = 'upper';
  const chBg = $('#opt-avatar-bg'); if (chBg) chBg.value = 'none';
  const chHead = $('#opt-head-trim'); if (chHead) chHead.value = 'auto';
  const chRoom = $('#opt-head-room'); if (chRoom) chRoom.value = 4;
  const chManual = $('#opt-head-trim-manual'); if (chManual) chManual.value = 0;
  const chClean = $('#opt-head-clean'); if (chClean) chClean.value = 8;
  const chCleanVal = $('#head-clean-val'); if (chCleanVal) chCleanVal.textContent = '8%';
  const chBgClean = $('#opt-head-bg-clean'); if (chBgClean) chBgClean.checked = true;
  COMPOSE.slideMask.enabled = false; COMPOSE.slideMask.x = 0.72; COMPOSE.slideMask.y = 0.46;
  COMPOSE.slideMask.w = 0.26; COMPOSE.slideMask.h = 0.5; COMPOSE.slideMask._color = null;
  COMPOSE.slideMask.perPage = {}; COMPOSE.slideMask._activeIdx = 0;
  const smChk = $('#opt-slide-mask'); if (smChk) smChk.checked = false;
  updateSlideMaskInfo();
  syncChromaUI();
  const sizeSel = $('#opt-avatar-size');
  $$('option[data-custom="1"]', sizeSel).forEach(o => o.remove());
  sizeSel.value = '24';
  $('#compose-preview').classList.remove('dragging', 'resizing', 'can-drag', 'can-resize');
  $$('.pos-btn').forEach(b => b.classList.toggle('active', b.dataset.avatarPos === 'br'));
  $('#compose-edit-card').classList.add('hidden');
  $('#compose-result-card').classList.add('hidden');
  $('#compose-upload-card').classList.remove('hidden');
  $('#slides-info').classList.add('hidden');
  $('#teacher-info').classList.add('hidden');
  $('#btn-analyze-compose').disabled = true;
  $('#compose-hint').textContent = '两个素材都上传后才能自动对齐生成同步微课';
  $('#compose-progress').classList.add('hidden');
}

async function setSlidesFiles(files) {
  const arr = Array.from(files || []);
  if (!arr.length) return;
  const videoFile = arr.find(f => f.type.startsWith('video/'));
  const imageFiles = arr.filter(f => f.type.startsWith('image/')).sort((a, b) => a.name.localeCompare(b.name, 'zh-CN', { numeric: true }));
  if (COMPOSE.slidesVideo) { COMPOSE.slidesVideo.pause(); COMPOSE.slidesVideo.remove(); COMPOSE.slidesVideo = null; }
  if (COMPOSE.slidesUrl) URL.revokeObjectURL(COMPOSE.slidesUrl);
  COMPOSE.slidesImages.forEach(im => URL.revokeObjectURL(im.url));
  COMPOSE.slidesImages = [];
  COMPOSE.slidesFiles = [];
  try {
    if (videoFile) {
      COMPOSE.slidesType = 'video';
      COMPOSE.slidesFiles = [videoFile];
      COMPOSE.slidesUrl = URL.createObjectURL(videoFile);
      COMPOSE.slidesVideo = makeHiddenVideo(COMPOSE.slidesUrl, true);
      const codec = await probeVideoCodec(videoFile);
      COMPOSE.slidesCodec = codec;
      const codecWarn = warnUnsupportedCodec('课件视频', codec);
      await waitEvent(COMPOSE.slidesVideo, 'loadedmetadata', 15000);
      // 隐藏视频要主动解出首帧，否则 fitComposeCanvas 与课件抽帧缓存都拿不到尺寸
      await ensureVideoFrame(COMPOSE.slidesVideo, 4000);
      COMPOSE.slidesDuration = COMPOSE.slidesVideo.duration || 0;
      $('#slides-info').innerHTML = `<span>课件视频：${esc(videoFile.name)} · ${fmtTime(COMPOSE.slidesDuration)}${codecWarn}</span><button class="slot-change" id="btn-reset-slides">更换</button>`;
    } else if (imageFiles.length) {
      COMPOSE.slidesType = 'images';
      COMPOSE.slidesDuration = 0;
      const loaded = await Promise.all(imageFiles.map(f => new Promise((resolve, reject) => {
        const url = URL.createObjectURL(f);
        const img = new Image();
        img.onload = () => resolve({ url, img, name: f.name, file: f });
        img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('图片读取失败')); };
        img.src = url;
      })));
      COMPOSE.slidesImages = loaded;
      COMPOSE.slidesFiles = loaded.map(x => x.file);
      $('#slides-info').innerHTML = `<span>课件图片：${loaded.length} 页（按文件名排序）</span><button class="slot-change" id="btn-reset-slides">更换</button>`;
    } else {
      toast('请选择课件视频或课件页图片', 'error'); return;
    }
    $('#slides-info').classList.remove('hidden');
    updateComposeReady();
  } catch (err) {
    toast('课件读取失败：' + err.message, 'error');
  }
}

function syncChromaUI() {
  const on = COMPOSE.chroma.enabled;
  const ctrl = $('#chroma-controls');
  if (ctrl) ctrl.classList.toggle('hidden', !on);
  const sv = $('#chroma-strength-val');
  if (sv) sv.textContent = COMPOSE.chroma.strength < 30 ? '弱' : COMPOSE.chroma.strength > 65 ? '强' : '中';
  const sf = $('#chroma-soft-val');
  if (sf) sf.textContent = COMPOSE.chroma.softness < 20 ? '锐利' : COMPOSE.chroma.softness > 65 ? '柔和' : '中';
  updateChromaSwatch();
  updateHeadTrimInfo();
}

async function setTeacherFile(file) {
  if (!file) return;
  if (COMPOSE.teacherVideo) { COMPOSE.teacherVideo.pause(); closeVideoAudio(COMPOSE.teacherVideo); COMPOSE.teacherVideo.remove(); COMPOSE.teacherVideo = null; }
  if (COMPOSE.teacherUrl) URL.revokeObjectURL(COMPOSE.teacherUrl);
  // 换了素材，头顶位置要重新识别
  COMPOSE.chroma.headTopRatio = null; COMPOSE.chroma._probeFrame = null;
  COMPOSE.chroma.subjectBox = null; COMPOSE.chroma.wallRatio = 0;
  COMPOSE.teacherFile = file;
  COMPOSE.teacherUrl = URL.createObjectURL(file);
  COMPOSE.teacherVideo = makeHiddenVideo(COMPOSE.teacherUrl, false);
  try {
    const codec = await probeVideoCodec(file);
    COMPOSE.teacherCodec = codec;
    const codecWarn = warnUnsupportedCodec('老师视频', codec);
    await waitEvent(COMPOSE.teacherVideo, 'loadedmetadata', 15000);
    COMPOSE.teacherDuration = COMPOSE.teacherVideo.duration || 0;
    if (!COMPOSE.teacherDuration) throw new Error('无法读取时长');
    // 首帧就绪后自动检测绿幕颜色：隐藏视频要主动 play 才解码，不能只等 loadeddata
    await ensureVideoFrame(COMPOSE.teacherVideo, 4000);
    const detected = detectGreenScreen(COMPOSE.teacherVideo);
    if (detected) {
      COMPOSE.chroma.keyRgb = detected;
      COMPOSE.chroma.enabled = true;
      $('#opt-chroma').checked = true;
      syncChromaUI();
      toast('已自动识别绿幕背景，将抠掉绿色只保留老师上半身', 'success');
    } else {
      toast('未自动识别到绿幕，可在「绿幕抠图」里点「自动检测绿幕」或关闭抠图', '');
    }
    $('#teacher-info').innerHTML = `<span>老师视频：${esc(file.name)} · ${fmtTime(COMPOSE.teacherDuration)}（含声音）${codecWarn}</span><button class="slot-change" id="btn-reset-teacher">更换</button>`;
    $('#teacher-info').classList.remove('hidden');
    updateComposeReady();
  } catch (err) {
    toast('老师视频读取失败：' + err.message, 'error');
  }
}

function updateComposeReady() {
  const ready = !!((COMPOSE.slidesType === 'video' && COMPOSE.slidesVideo) || (COMPOSE.slidesType === 'images' && COMPOSE.slidesImages.length)) && !!COMPOSE.teacherVideo && COMPOSE.teacherDuration > 0;
  if (ready) fitComposeCanvas();
  $('#btn-analyze-compose').disabled = !ready;
  $('#compose-hint').textContent = ready ? '素材已就绪，点击分析讲解自动生成翻页计划' : '两个素材都上传后才能自动对齐生成同步微课';
}

function uniformSpeechFallback() {
  const dur = COMPOSE.teacherDuration || 60;
  const n = Math.max(1, Math.min(6, Math.round(dur / 90)));
  const step = dur / n;
  return Array.from({ length: n }, (_, i) => ({ start: i * step, end: (i + 1) * step }));
}

async function detectTeacherSpeech() {
  const f = COMPOSE.teacherFile;
  const AudioCtx = window.AudioContext || window.webkitAudioContext;
  // 手机 WebView 上 decodeAudioData 会解出数百 MB PCM，超大文件直接降级避免 OOM/卡死
  if (!AudioCtx || (f.size && f.size > 140 * 1024 * 1024)) return uniformSpeechFallback();
  const ctx = new AudioCtx();
  let audioBuffer;
  try {
    const buf = await f.arrayBuffer();
    audioBuffer = await ctx.decodeAudioData(buf);
  } catch (err) {
    console.warn('老师视频音轨解码失败，改用均匀分段翻页', err);
    return uniformSpeechFallback();
  } finally { ctx.close().catch(() => {}); }

  const winSec = 0.05, sr = audioBuffer.sampleRate, win = Math.max(1, Math.floor(sr * winSec));
  const ch0 = audioBuffer.getChannelData(0), ch1 = audioBuffer.numberOfChannels > 1 ? audioBuffer.getChannelData(1) : null;
  // 每个 50ms 窗口只跳采 12 个样本：11 分钟视频的循环量从 3200 万降到约 16 万，
  // 并分块让出主线程，避免同步长任务把安卓 WebView 界面卡死。
  const stride = Math.max(1, Math.floor(win / 12));
  const rms = [];
  for (let i = 0; i < ch0.length; i += win) {
    let sum = 0, n = 0;
    const end = Math.min(i + win, ch0.length);
    for (let j = i; j < end; j += stride) {
      const v = ch1 ? (ch0[j] + ch1[j]) * 0.5 : ch0[j];
      sum += v * v; n++;
    }
    rms.push(Math.sqrt(sum / Math.max(1, n)));
    if ((rms.length & 1023) === 0) await new Promise(r => setTimeout(r, 0));
  }
  // 自适应阈值：按底噪分位数抬高门限，避免把呼吸声/环境噪声切成上百个「讲解段」
  const sorted = rms.filter(v => v > 0).sort((a, b) => a - b);
  const noiseFloor = sorted.length ? sorted[Math.floor(sorted.length * 0.25)] : 0;
  const threshold = Math.max(Math.pow(10, -34 / 20), noiseFloor * 2.2);
  const scale = Math.min(1, COMPOSE.teacherDuration / audioBuffer.duration || 1);
  const active = [];
  let start = null;
  for (let i = 0; i <= rms.length; i++) {
    const speaking = i < rms.length && rms[i] >= threshold;
    const t = Math.min(COMPOSE.teacherDuration, i * winSec * scale);
    if (speaking && start === null) start = t;
    else if (!speaking && start !== null) { if (t - start >= 0.6) active.push({ start, end: t }); start = null; }
  }
  // 合并间隔 < 1.4s 的相邻语音段，得到完整讲解段（原来 0.9s 会把一句话切成好几段）
  const merged = [];
  for (const s of active) {
    const last = merged[merged.length - 1];
    if (last && s.start - last.end < 1.4) last.end = s.end;
    else merged.push({ ...s });
  }
  return merged.length ? merged : uniformSpeechFallback();
}

async function detectSlidePages() {
  if (COMPOSE.slidesType === 'images') {
    return COMPOSE.slidesImages.map((im, i) => ({ start: 0, end: 0, label: im.name }));
  }
  // 课件视频：抽帧检测画面突变（翻页点）
  const v = COMPOSE.slidesVideo;
  const c = document.createElement('canvas'); c.width = 48; c.height = 27;
  const ctx = c.getContext('2d', { willReadFrequently: true });
  // 手机端减少抽帧次数并缩短单次 seek 等待：某些 WebView 不触发 seeked，
  // 原来 60 次 × 4s 最坏会卡在分析阶段 4 分钟
  const step = Math.max(0.4, COMPOSE.slidesDuration / (isMobileDevice() ? 24 : 60));
  let prev = null;
  const changes = [0];
  for (let t = 0; t < COMPOSE.slidesDuration; t += step) {
    const target = Math.min(t, Math.max(0, COMPOSE.slidesDuration - 0.05));
    if (Math.abs(v.currentTime - target) > 0.03) {
      const seeked = waitEvent(v, 'seeked', isMobileDevice() ? 1200 : 2500);
      v.currentTime = target;
      await seeked;
    }
    if (v.readyState >= 2) {
      ctx.drawImage(v, 0, 0, c.width, c.height);
      const data = ctx.getImageData(0, 0, c.width, c.height).data;
      if (prev) {
        let diff = 0;
        for (let i = 0; i < data.length; i += 4) diff += Math.abs(data[i] - prev[i]) + Math.abs(data[i + 1] - prev[i + 1]) + Math.abs(data[i + 2] - prev[i + 2]);
        const avg = diff / (data.length / 4 * 3);
        if (avg > 16) changes.push(target);
      }
      prev = Uint8ClampedArray.from(data);
    }
  }
  const pages = [];
  for (let i = 0; i < changes.length; i++) {
    const s = changes[i], e = i + 1 < changes.length ? changes[i + 1] : COMPOSE.slidesDuration;
    if (e - s >= 0.4) pages.push({ start: s, end: e, label: `课件片段 ${i + 1}` });
  }
  v.currentTime = 0;
  return pages.length ? pages : [{ start: 0, end: COMPOSE.slidesDuration, label: '完整课件' }];
}

function buildPagePlan(speech, slides) {
  const dur = COMPOSE.teacherDuration;
  const pageCount = slides.length;
  // 老师讲解段之间的停顿中点 = 允许翻页的「安全时刻」，避免翻页落在句子中间
  const pauses = [];
  for (let i = 1; i < speech.length; i++) {
    const mid = (speech[i - 1].end + speech[i].start) / 2;
    if (mid > 0.5 && mid < dur - 0.5) pauses.push(mid);
  }
  // 关键：课件视频自带真实时间轴，按整体时长比例映射到老师时间轴。
  // 旧算法把课件页「平均摊派 + 从停顿里均匀挑」，会让课件第 N 页出现在老师
  // 讲别的内容的时刻 —— 这就是课件与讲解/声音对不上的根因。
  const sd = COMPOSE.slidesDuration || 0;
  const hasTimeline = COMPOSE.slidesType === 'video' && sd > 0 && slides.length > 1;
  const candidate = (i) => hasTimeline
    ? Math.min(dur - 0.5, Math.max(0, (slides[i].start || 0) / sd * dur))
    : dur * i / pageCount;
  // 吸附到最近的讲解停顿（容差 4 秒），既不切断句子又贴近课件真实翻页时刻
  const snap = (t) => {
    let best = t, dist = Infinity;
    for (const p of pauses) { const d = Math.abs(p - t); if (d < dist) { dist = d; best = p; } }
    return dist <= 4 ? best : t;
  };
  const starts = [0];
  for (let i = 1; i < pageCount; i++) {
    const t = snap(candidate(i));
    starts.push(Math.max(starts[starts.length - 1] + 0.5, Math.min(dur - 0.5, t)));
  }
  starts.sort((a, b) => a - b);
  return slides.map((sl, i) => ({
    slideIndex: i,
    start: starts[i],
    end: i + 1 < starts.length ? starts[i + 1] : dur,
    slideStart: sl.start || 0,
    slideEnd: sl.end || 0,
    label: sl.label
  }));
}

async function analyzeCompose() {
  if (!COMPOSE.teacherFile) return;
  $('#btn-analyze-compose').disabled = true;
  $('#btn-analyze-compose').textContent = '正在分析讲解与课件…';
  try {
    const [speech, slides] = await Promise.all([detectTeacherSpeech(), detectSlidePages()]);
    $('#btn-analyze-compose').textContent = '正在生成翻页计划…';
    COMPOSE.speechSegments = speech;
    COMPOSE.slideSegments = slides;
    COMPOSE.pagePlan = buildPagePlan(speech, slides);
    $('#compose-upload-card').classList.add('hidden');
    $('#compose-edit-card').classList.remove('hidden');
    $('#compose-result-card').classList.add('hidden');
    $('#sync-report').innerHTML = `检测到老师 <strong>${speech.length}</strong> 段讲解、课件 <strong>${slides.length}</strong> 页，已按课件真实时间轴映射到老师讲解，并把翻页吸附到讲解停顿处。<br/>以老师视频为唯一时钟：课件视频实时跟随播放（动画/录屏小窗不再定格），课件翻页、头像口型与声音共用同一时钟；拖动进度条会等画面解码就绪后一次性刷新。`;
    renderPagePlan();
    fitComposeCanvas();
    $('#btn-analyze-compose').textContent = '正在识别课件自带人像…';
    await autoDetectSlideMask();
    $('#btn-analyze-compose').textContent = '正在缓存课件画面…';
    await ensureSlideFrameCache();
    drawCompositeFrame(0, $('#compose-preview'));
    $('#compose-preview-time').textContent = `00:00 / ${fmtTime(COMPOSE.teacherDuration)}`;
    toast('已按老师讲解生成自动翻页计划', 'success');
  } catch (err) {
    console.error('同步分析失败', err);
    toast('同步分析失败：' + err.message + '；建议转成 MP4 后重试', 'error');
  } finally {
    $('#btn-analyze-compose').disabled = false;
    $('#btn-analyze-compose').innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3l1.8 4.7L18.5 9.5l-4.7 1.8L12 16l-1.8-4.7L5.5 9.5l4.7-1.8L12 3z"/></svg> 分析讲解并自动翻页';
  }
}

function renderPagePlan() {
  $('#page-plan').innerHTML = COMPOSE.pagePlan.map((p, i) => `
    <div class="plan-item" data-plan="${i}">
      <span class="plan-badge">${i + 1}</span>
      <span class="plan-time">${fmtTime(p.start)} – ${fmtTime(p.end)}</span>
      <span class="plan-label">${esc(p.label)}</span>
      <input class="plan-input" type="number" step="0.1" min="0" max="${Math.floor(COMPOSE.teacherDuration)}" value="${p.start.toFixed(1)}" data-plan-start="${i}" title="调整翻页时间（秒）" /><span class="plan-unit">秒</span>
    </div>`).join('');
}

// 根据课件/老师素材的真实宽高比，动态设定合成画布尺寸（支持竖屏/横屏自适应，且限制最大边保证手机性能）
function fitComposeCanvas() {
  const canvas = $('#compose-preview');
  if (!canvas) return;
  let sw = 0, sh = 0;
  // 主画面是课件，优先按课件比例；竖屏课件输出竖屏画布，避免被强行裁成 16:9
  if (COMPOSE.slidesType === 'images' && COMPOSE.slidesImages.length) {
    const im = COMPOSE.slidesImages[0].img;
    sw = im && im.naturalWidth; sh = im && im.naturalHeight;
  } else if (COMPOSE.slidesType === 'video' && COMPOSE.slidesVideo && COMPOSE.slidesVideo.videoWidth) {
    sw = COMPOSE.slidesVideo.videoWidth; sh = COMPOSE.slidesVideo.videoHeight;
  }
  // 课件素材还没解码出尺寸时，退回老师视频尺寸；两者都没有才用标准 16:9。
  // 旧实现直接给 16×9 再被 minSide 各自拉成 240，结果导出成 240×240 正方形。
  if (!sw || !sh) {
    const tv = COMPOSE.teacherVideo;
    if (tv && tv.videoWidth && tv.videoHeight) { sw = tv.videoWidth; sh = tv.videoHeight; }
  }
  if (!sw || !sh) { sw = 1280; sh = 720; }
  const isMobile = /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent) || Math.min(screen.width, screen.height) <= 560;
  const maxSide = isMobile ? 720 : 960;   // 手机端降低分辨率，显著减轻逐帧抠图与编码压力
  const minSide = 240;
  let scale = Math.min(maxSide / Math.max(sw, sh), 1.5);
  // 等比放大到最小边，保持课件宽高比（不能分别 clamp 宽和高）
  if (Math.min(sw * scale, sh * scale) < minSide) scale = minSide / Math.min(sw, sh);
  let w = Math.round(sw * scale / 2) * 2;
  let h = Math.round(sh * scale / 2) * 2;
  if (w > maxSide || h > maxSide) {
    const k = maxSide / Math.max(w, h);
    w = Math.round(w * k / 2) * 2; h = Math.round(h * k / 2) * 2;
  }
  w = Math.max(2, w); h = Math.max(2, h);
  if (canvas.width !== w || canvas.height !== h) {
    canvas.width = w; canvas.height = h;
  }
  return { w, h, isMobile };
}

// 让页面中的 <video> 按真实宽高比自适应容器（竖屏视频不再被压成 16:9）
function adaptVideoAspect(videoEl) {
  if (!videoEl) return;
  const apply = () => {
    if (!videoEl.videoWidth || !videoEl.videoHeight) return;
    const wrap = videoEl.closest('.preview-video-wrap, .player-wrap, .result-grid > div, .publish-preview');
    if (wrap) {
      const ar = videoEl.videoWidth / videoEl.videoHeight;
      // 限制极端比例，避免超长竖屏把页面撑得过高
      wrap.style.aspectRatio = Math.min(1.9, Math.max(0.5, ar)).toFixed(3);
    }
  };
  if (videoEl.readyState >= 1) apply();
  videoEl.addEventListener('loadedmetadata', apply, { once: true });
}

// 课件视频：预先为每一页抽一帧缓存到离屏画布。
// 合成/预览时只做 drawImage，不再逐帧 seek 视频（逐帧 seek 是手机端画面抖动的主要根源）。
async function ensureSlideFrameCache() {
  COMPOSE.slideFrameCache = null;
  if (COMPOSE.slidesType !== 'video' || !COMPOSE.slidesVideo) return;
  const v = COMPOSE.slidesVideo;
  const maxPages = COMPOSE.pagePlan.length;
  if (!maxPages) return;
  const canvas = $('#compose-preview');
  const cap = isMobileDevice() ? 480 : 960;   // 手机端每页缓存降采样，13 页可省下约 30MB 内存
  const cw = Math.min(cap, canvas.width), ch = Math.min(cap, canvas.height);
  const ratio = Math.min(cw / (v.videoWidth || cw), ch / (v.videoHeight || ch), 1);
  const fw = Math.max(2, Math.round((v.videoWidth || cw) * ratio / 2) * 2);
  const fh = Math.max(2, Math.round((v.videoHeight || ch) * ratio / 2) * 2);
  const cache = [];
  for (let i = 0; i < maxPages; i++) {
    const seg = COMPOSE.slideSegments[i] || { start: 0, end: COMPOSE.slidesDuration };
    const t = Math.min(Math.max(0, seg.start + (seg.end - seg.start) * 0.25), Math.max(0, COMPOSE.slidesDuration - 0.05));
    if (Math.abs(v.currentTime - t) > 0.03) {
      const seeked = waitEvent(v, 'seeked', isMobileDevice() ? 2000 : 5000);
      v.currentTime = t;
      await seeked;
    }
    const c = document.createElement('canvas'); c.width = fw; c.height = fh;
    if (v.readyState >= 2) c.getContext('2d').drawImage(v, 0, 0, fw, fh);
    cache.push(c);
  }
  v.pause();
  COMPOSE.slideFrameCache = cache;
}

function drawCover(ctx, source, sw, sh, x, y, w, h) {
  const scale = Math.max(w / sw, h / sh);
  const dw = sw * scale, dh = sh * scale;
  ctx.drawImage(source, x + (w - dw) / 2, y + (h - dh) / 2, dw, dh);
}

function roundRectClip(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.lineTo(x + w - r, y); ctx.quadraticCurveTo(x + w, y, x + w, y + r);
  ctx.lineTo(x + w, y + h - r); ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
  ctx.lineTo(x + r, y + h); ctx.quadraticCurveTo(x, y + h, x, y + h - r);
  ctx.lineTo(x, y + r); ctx.quadraticCurveTo(x, y, x + r, y);
  ctx.closePath();
}

const AVATAR_SIZE_MIN = 10, AVATAR_SIZE_MAX = 48;

function avatarMetrics(w, h) {
  const pct = COMPOSE.avatarSizePct != null ? COMPOSE.avatarSizePct : Number($('#opt-avatar-size').value);
  const size = Math.round(w * Math.max(AVATAR_SIZE_MIN, Math.min(AVATAR_SIZE_MAX, pct)) / 100);
  const marginRatio = Number($('#opt-avatar-margin').value);
  const margin = Math.round(w * marginRatio);
  const circle = $('#opt-avatar-shape').value === 'circle';
  return { size, margin, circle, pct, r: circle ? size / 2 : Math.round(size * 0.12) };
}

function avatarHandleRadius(w) { return Math.max(9, Math.round(w * 0.011)); }

function avatarHandleCenter(w, h) {
  const [x, y] = getAvatarXY(w, h);
  const { size } = avatarMetrics(w, h);
  const r = avatarHandleRadius(w);
  return {
    x: Math.max(r + 2, Math.min(w - r - 2, x + size)),
    y: Math.max(r + 2, Math.min(h - r - 2, y + size)),
    r
  };
}

function syncAvatarSizeSelect() {
  const sel = $('#opt-avatar-size');
  if (COMPOSE.avatarSizePct == null) return;
  const presets = $$('option', sel).filter(o => !o.dataset.custom);
  const match = presets.find(o => Math.abs(Number(o.value) - COMPOSE.avatarSizePct) < 0.05);
  if (match) {
    $$('option[data-custom="1"]', sel).forEach(o => o.remove());
    sel.value = match.value;
  } else {
    let custom = $('option[data-custom="1"]', sel);
    if (!custom) {
      custom = document.createElement('option');
      custom.dataset.custom = '1';
      sel.appendChild(custom);
    }
    custom.value = String(COMPOSE.avatarSizePct);
    custom.textContent = `自定义 ${Math.round(COMPOSE.avatarSizePct)}%`;
    sel.value = custom.value;
  }
}

function setAvatarSizePct(pct, syncSelect = true) {
  COMPOSE.avatarSizePct = Math.max(AVATAR_SIZE_MIN, Math.min(AVATAR_SIZE_MAX, Math.round(pct * 10) / 10));
  if (syncSelect) syncAvatarSizeSelect();
  redrawComposePreview();
}

function avatarAnchorXY(anchor, w, h, size, margin) {
  const left = margin, right = w - size - margin;
  const top = margin, bottom = h - size - margin;
  const cx = (w - size) / 2, cy = (h - size) / 2;
  const map = {
    tl: [left, top], tc: [cx, top], tr: [right, top],
    ml: [left, cy], mc: [cx, cy], mr: [right, cy],
    bl: [left, bottom], bc: [cx, bottom], br: [right, bottom]
  };
  return map[anchor] || map.br;
}

function getAvatarXY(w, h) {
  const { size, margin } = avatarMetrics(w, h);
  if (COMPOSE.avatarPos) {
    return [
      Math.max(0, Math.min(w - size, COMPOSE.avatarPos.x * w)),
      Math.max(0, Math.min(h - size, COMPOSE.avatarPos.y * h))
    ];
  }
  return avatarAnchorXY(COMPOSE.avatarAnchor, w, h, size, margin);
}

function snapAvatarXY(x, y, size, w, h, margin) {
  const snapOn = $('#opt-avatar-snap').value === 'on';
  const guides = { v: null, h: null };
  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
  x = clamp(x, 0, w - size); y = clamp(y, 0, h - size);
  if (!snapOn) return { x, y, guides };
  const tol = Math.round(w * 0.018);
  const xTargets = [margin, (w - size) / 2, w - size - margin];
  const yTargets = [margin, (h - size) / 2, h - size - margin];
  let bx = null, by = null;
  for (const t of xTargets) {
    const edge = Math.abs(x - t), center = Math.abs(x + size / 2 - (t + size / 2));
    if (Math.min(edge, center) <= tol && (bx === null || Math.min(edge, center) < bx.d)) bx = { val: t, d: Math.min(edge, center) };
  }
  for (const t of yTargets) {
    const edge = Math.abs(y - t), center = Math.abs(y + size / 2 - (t + size / 2));
    if (Math.min(edge, center) <= tol && (by === null || Math.min(edge, center) < by.d)) by = { val: t, d: Math.min(edge, center) };
  }
  if (bx) { x = bx.val; guides.v = bx.val + size / 2; }
  if (by) { y = by.val; guides.h = by.val + size / 2; }
  return { x, y, guides };
}

/* ---------- 绿幕抠图（色度键）+ 上半身取景 ---------- */
const CHROMA_CANVAS_MAX = 320; // 桌面抠图离屏画布上限

function chromaCanvasFor(size) {
  const cap = isMobileDevice() ? 176 : CHROMA_CANVAS_MAX; // 手机端降采样，保证逐帧抠图实时不卡顿
  const dim = Math.min(cap, Math.max(96, Math.round(size * 1.5)));
  if (!COMPOSE.chroma.canvas) COMPOSE.chroma.canvas = document.createElement('canvas');
  const c = COMPOSE.chroma.canvas;
  if (c.width !== dim || c.height !== dim) { c.width = dim; c.height = dim; }
  return c;
}

// 自动从老师视频当前帧四角与四边采样，估计绿幕背景色（取绿色优势最明显的区域）
function detectGreenScreen(tv) {
  if (!tv || tv.readyState < 2 || !tv.videoWidth) return null;
  const c = document.createElement('canvas');
  c.width = 64; c.height = 36;
  const ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(tv, 0, 0, 64, 36);
  const d = ctx.getImageData(0, 0, 64, 36).data;
  // 采样点：四角 + 四边中点（绿幕通常分布在背景边缘）
  const pts = [];
  const addRect = (x0, y0, x1, y1) => {
    for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) {
      const i = (y * 64 + x) * 4;
      pts.push([d[i], d[i + 1], d[i + 2]]);
    }
  };
  addRect(0, 0, 16, 10); addRect(48, 0, 64, 10);
  addRect(0, 26, 16, 36); addRect(48, 26, 64, 36);
  addRect(24, 0, 40, 6); addRect(0, 12, 6, 24); addRect(58, 12, 64, 24);
  // 取所有「明显偏绿」像素的各通道中位数，比单个最绿像素更抗褶皱/高光偏色
  const greens = pts.filter(p => p[1] > Math.max(p[0], p[2]) + 22 && p[1] > 70);
  if (greens.length < 12) return null; // 没有明显绿色背景
  const med = k => {
    const a = greens.map(p => p[k]).sort((x, y) => x - y);
    return Math.round(a[Math.floor(a.length / 2)]);
  };
  return [med(0), med(1), med(2)];
}

function updateChromaSwatch() {
  const rgb = COMPOSE.chroma.keyRgb;
  const el = $('#chroma-swatch');
  if (el) el.style.background = `rgb(${rgb[0]},${rgb[1]},${rgb[2]})`;
}

// 逐像素色度键抠图：把接近绿幕色的像素变透明，并做柔化边缘与去绿边
function applyChromaKey(imgData, keyRgb, strength, softness) {
  const d = imgData.data;
  const [kr, kg, kb] = keyRgb;
  // 强度 1..100 -> 相似度阈值 0.18..0.62（越大越容易把偏绿像素判为背景）
  const sim = 0.18 + (strength / 100) * 0.44;
  // 柔化 0..100 -> 边缘过渡带
  const soft = 0.02 + (softness / 100) * 0.18;
  const low = sim - soft, high = sim + soft;
  const kMax = Math.max(kr, kg, kb, 1);
  const despill = 0.85; // 去绿边强度：把偏绿像素的绿通道压向 r/b 平均值
  // 预计算平方距离阈值，避免逐像素 Math.sqrt（手机端每帧可省数十万次开方）
  const invDenom = 1 / (441.67 * 441.67);
  const nearThreshSq = (0.08 * 441.67) ** 2;
  const hueDenom = Math.max(1, kg - Math.max(kr, kb));

  for (let i = 0; i < d.length; i += 4) {
    const r = d[i], b = d[i + 2];
    let g = d[i + 1];   // 去绿溢色会改写 g，必须是 let（旧代码 const 会抛 TypeError）
    const dr = r - kr, dg = g - kg, db = b - kb;
    const distSq = dr * dr + dg * dg + db * db;
    // 相对绿幕色的色相接近度：绿色占优 + 与参考色的绿通道关系
    const greenDom = g - Math.max(r, b);
    // 综合"像绿幕"的程度（0~1）；用平方距离近似色距，避免开方
    let score = 0;
    if (greenDom > 4) {
      const hueClose = greenDom / hueDenom;
      const colorFactor = 1 - Math.min(1, distSq * invDenom * 2.56);
      score = Math.min(1, 0.55 * hueClose + 0.45 * colorFactor);
    }
    // 极接近参考色也判为背景（应对阴影中的绿幕）
    if (distSq < nearThreshSq) score = Math.max(score, 0.95);

    let alpha = 1;
    if (score >= high) alpha = 0;
    else if (score <= low) alpha = 1;
    else alpha = (high - score) / (high - low);

    if (alpha <= 0.01) { d[i + 3] = 0; continue; }
    // 去绿溢色：绿幕反光会把黑发/深色衣服染成偏青绿，且不只出现在半透明边缘。
    // 判据用 g-(r+b)/2（与 ffmpeg despill 一致），旧公式用 g-max(r,b) 对
    // 「b 也偏高」的青绿边缘完全无效，所以头顶和头发两侧会留一圈绿边。
    const rbAvg = (r + b) / 2;
    const spill = g - rbAvg;
    if (spill > 4) g = rbAvg + spill * (1 - despill);
    // 半透明边缘是绿幕色与前景的混合，先去绿再收缩 alpha，压薄绿色光晕
    if (alpha < 1) alpha = alpha * alpha;
    d[i] = r; d[i + 1] = Math.round(g); d[i + 2] = b;
    d[i + 3] = Math.round(d[i + 3] * alpha);
  }
}

/* ---------- WebGL 色度键（建议 2：GPU 抠图，画质/速度优于 CPU 逐像素） ----------
   与 applyChromaKey 使用同一套判定公式，只是放到片元着色器里并行执行。
   任何一步不支持或报错都会返回 false，自动回退原有 CPU 路径，不影响老设备。 */
const GL_CHROMA = { tried: false, gl: null, canvas: null, prog: null, tex: null, buf: null, loc: null };

const GL_VS = `attribute vec2 a_pos; varying vec2 v_uv;
void main(){ v_uv = (a_pos + 1.0) * 0.5; gl_Position = vec4(a_pos, 0.0, 1.0); }`;
const GL_FS = `precision mediump float;
varying vec2 v_uv;
uniform sampler2D u_tex;
uniform vec4 u_rect;      // x0, y0(自底向上), w, h
uniform vec3 u_key;
uniform float u_sim, u_soft, u_despill;
void main(){
  vec2 uv = u_rect.xy + v_uv * u_rect.zw;
  vec4 c = texture2D(u_tex, uv);
  vec3 rgb = c.rgb;
  float greenDom = rgb.g - max(rgb.r, rgb.b);
  vec3 d = rgb - u_key;
  float distSq = dot(d, d);
  float score = 0.0;
  if (greenDom > 0.0157) {
    float hueDenom = max(0.004, u_key.g - max(u_key.r, u_key.b));
    float hueClose = greenDom / hueDenom;
    float colorFactor = 1.0 - min(1.0, distSq * 0.8534);
    score = min(1.0, 0.55 * hueClose + 0.45 * colorFactor);
  }
  if (distSq < 0.0192) score = max(score, 0.95);
  float low = u_sim - u_soft, high = u_sim + u_soft;
  float alpha = score >= high ? 0.0 : (score <= low ? 1.0 : (high - score) / max(0.001, high - low));
  if (alpha > 0.01) {
    // 与 CPU 版一致：以 (r+b)/2 为基准去绿溢色，覆盖全部前景像素，
    // 消除头顶/发丝周围的青绿色描边；再收缩半透明边缘压薄绿光晕。
    float base = (rgb.r + rgb.b) * 0.5;
    float spill = rgb.g - base;
    if (spill > 0.0157) {
      rgb.g = base + spill * (1.0 - u_despill);
    }
    if (alpha < 1.0) alpha = alpha * alpha;
  }
  gl_FragColor = vec4(rgb, alpha);
}`;

function glChromaInit() {
  if (GL_CHROMA.tried) return GL_CHROMA.gl;
  GL_CHROMA.tried = true;
  try {
    const c = document.createElement('canvas');
    const gl = c.getContext('webgl', { premultipliedAlpha: false, preserveDrawingBuffer: true, alpha: true })
      || c.getContext('experimental-webgl', { premultipliedAlpha: false, preserveDrawingBuffer: true, alpha: true });
    if (!gl) return null;
    const mk = (type, src) => {
      const s = gl.createShader(type); gl.shaderSource(s, src); gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s));
      return s;
    };
    const prog = gl.createProgram();
    gl.attachShader(prog, mk(gl.VERTEX_SHADER, GL_VS));
    gl.attachShader(prog, mk(gl.FRAGMENT_SHADER, GL_FS));
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(prog));
    gl.useProgram(prog);
    const buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, -1, 1, 1, -1, 1, 1]), gl.STATIC_DRAW);
    const loc = gl.getAttribLocation(prog, 'a_pos');
    gl.enableVertexAttribArray(loc);
    gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
    const tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
    gl.disable(gl.BLEND);
    GL_CHROMA.gl = gl; GL_CHROMA.canvas = c; GL_CHROMA.prog = prog;
    GL_CHROMA.tex = tex; GL_CHROMA.buf = buf; GL_CHROMA.loc = loc;
    GL_CHROMA.U = {
      rect: gl.getUniformLocation(prog, 'u_rect'), key: gl.getUniformLocation(prog, 'u_key'),
      sim: gl.getUniformLocation(prog, 'u_sim'), soft: gl.getUniformLocation(prog, 'u_soft'),
      despill: gl.getUniformLocation(prog, 'u_despill'), tex: gl.getUniformLocation(prog, 'u_tex')
    };
    c.width = 2; c.height = 2;
    return gl;
  } catch (e) {
    console.warn('WebGL 抠图不可用，回退 CPU 抠图：', e);
    GL_CHROMA.gl = null; return null;
  }
}

// 把视频帧按 crop 区域抠好并绘入 2D 离屏画布；成功返回 true
function glChromaRender(tv, dst, sx, sy, sSize, keyRgb, strength, softness) {
  const gl = glChromaInit();
  if (!gl || !GL_CHROMA.canvas || gl.isContextLost()) return false;
  try {
    const W = dst.width, H = dst.height;
    const c = GL_CHROMA.canvas;
    if (c.width !== W || c.height !== H) { c.width = W; c.height = H; }
    gl.viewport(0, 0, W, H);
    gl.useProgram(GL_CHROMA.prog);
    gl.bindTexture(gl.TEXTURE_2D, GL_CHROMA.tex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, tv);
    const U = GL_CHROMA.U;
    gl.uniform1i(U.tex, 0);
    // flipY 后纹理 v 轴自底向上，需要把「自顶部起」的 sy 换算过来
    gl.uniform4f(U.rect, sx / tv.videoWidth, 1 - (sy + sSize) / tv.videoHeight,
      sSize / tv.videoWidth, sSize / tv.videoHeight);
    gl.uniform3f(U.key, keyRgb[0] / 255, keyRgb[1] / 255, keyRgb[2] / 255);
    gl.uniform1f(U.sim, 0.18 + (strength / 100) * 0.44);
    gl.uniform1f(U.soft, 0.02 + (softness / 100) * 0.18);
    gl.uniform1f(U.despill, 0.85);
    gl.clearColor(0, 0, 0, 0); gl.clear(gl.COLOR_BUFFER_BIT);
    gl.drawArrays(gl.TRIANGLES, 0, 6);
    const ctx = dst.getContext('2d', { willReadFrequently: true });
    ctx.clearRect(0, 0, W, H);
    ctx.drawImage(c, 0, 0, W, H);
    return true;
  } catch (e) {
    console.warn('WebGL 抠图渲染失败，回退 CPU', e);
    return false;
  }
}

/* ---------- 头顶空白裁切 ----------
   老师视频往往在头顶上方留一大片绿幕，固定从画面顶部取景会把这段空白
   一起框进头像，人像偏下且显小。这里在低分辨率采样图上逐行统计「不像
   绿幕」的像素，自动定位头顶，并把取景框上边界移到头顶（留一点呼吸空间）。
   检测限频 + 死区 + 慢跟随平滑，取景框不会逐帧上下跳动（真机反馈过抖动）。*/
const HEAD_PROBE_W = 96, HEAD_PROBE_H = 54;

function detectHeadTopRatio(tv) {
  if (!tv || tv.readyState < 2 || !tv.videoWidth) return null;
  const ch = COMPOSE.chroma;
  ch.faceTopRatio = null;   // 每次检测重置，避免残留上一次的锚点
  if (!ch._probeCanvas) {
    const c = document.createElement('canvas');
    c.width = HEAD_PROBE_W; c.height = HEAD_PROBE_H;
    ch._probeCanvas = c;
  }
  const c = ch._probeCanvas;
  const ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(tv, 0, 0, HEAD_PROBE_W, HEAD_PROBE_H);
  let d;
  try { d = ctx.getImageData(0, 0, HEAD_PROBE_W, HEAD_PROBE_H).data; } catch (e) { return null; }
  const [kr, kg, kb] = ch.keyRgb;
  const sim = 0.18 + (ch.strength / 100) * 0.44;   // 与 applyChromaKey 同一判定
  const invDenom = 1 / (441.67 * 441.67);
  const hueDenom = Math.max(1, kg - Math.max(kr, kb));
  const nearThreshSq = (0.08 * 441.67) ** 2;
  const x0 = Math.round(HEAD_PROBE_W * 0.12), x1 = Math.round(HEAD_PROBE_W * 0.88);
  const cx0 = Math.round(HEAD_PROBE_W * 0.34), cx1 = Math.round(HEAD_PROBE_W * 0.66);
  const cols = x1 - x0;
  const bgCount = new Uint8Array(HEAD_PROBE_H);   // 每行「像绿幕」的像素数
  const fgCenter = new Uint8Array(HEAD_PROBE_H);  // 中央列「非绿幕」像素数
  const skinCount = new Uint8Array(HEAD_PROBE_H); // 中央列肤色像素数（用于找人脸）
  const sidesFg = new Uint8Array(HEAD_PROBE_H);   // 两侧「非绿幕」像素数（识别横向壁画/背景条）
  const sideCols = cols - (cx1 - cx0);
  for (let y = 0; y < HEAD_PROBE_H; y++) {
    let bg = 0, fg = 0, skin = 0, sfg = 0;
    for (let x = x0; x < x1; x++) {
      const i = (y * HEAD_PROBE_W + x) * 4;
      const r = d[i], g = d[i + 1], b = d[i + 2];
      const dr = r - kr, dg = g - kg, db = b - kb;
      const distSq = dr * dr + dg * dg + db * db;
      const greenDom = g - Math.max(r, b);
      let score = 0;
      if (greenDom > 4) {
        const hueClose = greenDom / hueDenom;
        const colorFactor = 1 - Math.min(1, distSq * invDenom * 2.56);
        score = Math.min(1, 0.55 * hueClose + 0.45 * colorFactor);
      }
      if (distSq < nearThreshSq) score = Math.max(score, 0.95);
      const isBg = score >= sim - 0.06;
      if (isBg) bg++;
      else if (x < cx0 || x >= cx1) sfg++;
      if (x >= cx0 && x < cx1) {
        if (!isBg) fg++;
        // 人脸/额头肤色：排除棕色壁画、绿幕与深色头发
        if (r > 120 && g > 80 && b > 60 && r > g + 8 && g > b + 5 &&
            r - b > 25 && r - b < 110 && Math.max(r, g, b) - Math.min(r, g, b) > 15) skin++;
      }
    }
    bgCount[y] = bg; fgCenter[y] = fg; skinCount[y] = skin; sidesFg[y] = sfg;
  }
  // 路径 A：顶部是一整段干净绿幕（标准绿棚录制），用绿幕→前景的跳变定位头顶。
  const cleanTop = 6;
  let clean = 0;
  for (let y = 0; y < cleanTop; y++) if (bgCount[y] >= cols * 0.92) clean++;
  if (clean >= cleanTop - 1) {
    // 连续两行出现明显前景 → 判定为头顶（抑制绿幕褶皱与噪点）
    let top = -1;
    for (let y = 0; y < HEAD_PROBE_H - 1; y++) {
      if (bgCount[y] <= cols * 0.97 && bgCount[y + 1] <= cols * 0.97) { top = y; break; }
    }
    if (top >= 0) {
      const ratio = Math.max(0, Math.min(0.42, (top - 1) / HEAD_PROBE_H));
      return ratio < 0.03 ? 0 : ratio;
    }
  }
  // 路径 B：顶部不是绿幕（例如墙上挂着壁画、白墙、黑板），此时「绿幕空白」
  // 判据完全失效，旧版会直接返回 null 导致壁画一直留在头像里。
  // 改用人脸肤色 + 中央列前景持续性定位头顶，不依赖背景颜色。
  // 关键：壁画/白墙背景下「两侧非绿」每一行都成立，旧版 sidesFg 门限会把
  // 老师的脸整段跳过，导致 face 落到下巴/脖子，头顶线被定得过低 → 整个头被削掉。
  // 因此改为以中央列肤色为主判据，仅用「脸下方有前景」排除孤立的棕色壁画块。
  let face = -1;
  for (let y = 1; y < HEAD_PROBE_H - 5; y++) {
    if (skinCount[y] >= 2 && skinCount[y + 1] >= 2) {
      // 脸下方 5 行中央仍应有前景（脖子/身体），排除壁画里的棕色块
      let keep = 0;
      for (let k = y + 2; k < Math.min(HEAD_PROBE_H, y + 7); k++) if (fgCenter[k] >= (cx1 - cx0) * 0.8) keep++;
      if (keep >= 2) { face = y; break; }
    }
  }
  if (face >= 0) {
    ch.faceTopRatio = face / HEAD_PROBE_H;
    // 头发在额头上方约占画面 12%，再回退一行做安全余量（宁可多留一点，也不切头顶）
    const ratio = Math.max(0, Math.min(0.42, (face - HEAD_PROBE_H * 0.12 - 1) / HEAD_PROBE_H));
    return ratio < 0.03 ? 0 : ratio;
  }
  // 完全找不到线索：返回 null，由 headLineRatio() 给保守默认值，用户可用滑块微调
  return null;
}

function refreshHeadTopRatio(tv) {
  const ch = COMPOSE.chroma;
  if (ch.headTrim !== 'auto' || !tv) return;
  // 约每 20 个真实解码帧检测一次，避免逐帧 getImageData 拖慢手机
  const fs = COMPOSE.frameSerial;
  if (ch._probeFrame != null && fs - ch._probeFrame < 20) return;
  ch._probeFrame = fs;
  const r = detectHeadTopRatio(tv);
  if (r == null) return;                       // 检测失败保留上次结果，不来回跳
  if (ch.headTopRatio == null) { ch.headTopRatio = r; updateHeadTrimInfo(); return; }
  const diff = r - ch.headTopRatio;
  if (Math.abs(diff) < 0.012) return;          // 死区防抖
  const step = Math.sign(diff) * Math.min(Math.abs(diff) * 0.3, 0.015);
  const next = Math.max(0, Math.min(0.55, Math.round((ch.headTopRatio + step) * 200) / 200));
  if (next !== ch.headTopRatio) { ch.headTopRatio = next; updateHeadTrimInfo(); }
}

// 头顶线在老师源视频中的高度比例（自动识别 / 手动 / 识别失败时的保守值）
// 人脸锚定保护：头顶线绝不能低于「人脸额头 - 头发高度」，否则取景框会把整个头切掉。
function headLineRatio() {
  const ch = COMPOSE.chroma;
  if (ch.headTrim === 'off' || ch.crop === 'full') return 0;
  let r = ch.headTrim === 'manual'
    ? (ch.headTrimManual + ch.headRoom)
    : (ch.headTopRatio != null ? ch.headTopRatio : ch.headFallback);
  // 检测到人脸额头时，头顶线必须留在额头上方至少 12%（头发+安全余量）
  if (ch.faceTopRatio != null) {
    r = Math.min(r, Math.max(0, ch.faceTopRatio - 0.12));
  }
  return Math.max(0, Math.min(0.42, r));
}

// 最终裁掉的头顶比例（0 表示不裁）；云端合成会把同一个值传给 ffmpeg
function headTrimRatio() {
  const ch = COMPOSE.chroma;
  if (ch.headTrim === 'off' || ch.crop === 'full') return 0;
  return Math.max(0, Math.min(0.38, headLineRatio() - ch.headRoom));
}

// 头顶线以上「真实背景」的清理高度（占头像取景框比例）。
// 墙面、壁画、黑板等不是绿幕，色度键不会把它们抠掉，必须单独清掉。
// 人脸保护：清理高度绝不能超过「取景框顶部到头顶线」这段空白，否则会把头擦掉。
function headCleanRatio() {
  const ch = COMPOSE.chroma;
  if (!ch.headBgClean || !ch.enabled || ch.crop === 'full' || ch.headTrim === 'off') return 0;
  const want = Math.max(0, Math.min(0.35, ch.headClean));
  const tv = COMPOSE.teacherVideo;
  if (!tv || !tv.videoHeight) return Math.min(want, 0.06);
  const { sy, sSize } = teacherCropRect(tv);
  // 取景框顶部 sy 到头顶线 headLineRatio()*sh 之间是可安全擦除的空白
  const headLinePx = headLineRatio() * tv.videoHeight;
  const safePx = Math.max(0, headLinePx - sy);
  const safeRatio = Math.max(0, Math.min(0.35, safePx / sSize));
  return Math.min(want, safeRatio);
}

function clearHeadBackground(c) {
  const r = headCleanRatio();
  if (r <= 0) return;
  const ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.clearRect(0, 0, c.width, Math.round(c.height * r));
}

function updateHeadTrimInfo() {
  const el = $('#head-trim-info');
  if (!el) return;
  const ch = COMPOSE.chroma;
  const manual = $('#opt-head-trim-manual-row');
  if (manual) manual.classList.toggle('hidden', ch.headTrim !== 'manual');
  const cleanTxt = headCleanRatio() > 0 ? `，头顶上方背景已清理 ${Math.round(headCleanRatio() * 100)}%` : '，头顶上方背景未清理';
  if (ch.headTrim === 'off' || ch.crop === 'full') { el.textContent = '不裁切头顶空白' + cleanTxt; return; }
  const pct = Math.round(headTrimRatio() * 100);
  if (ch.headTrim === 'manual') { el.textContent = `手动裁掉头顶上方 ${pct}% 空白` + cleanTxt; return; }
  el.textContent = ch.headTopRatio == null
    ? `未识别到头顶（顶部可能是墙面/壁画），已按 ${pct}% 保守裁切` + cleanTxt + '；可切「手动微调」'
    : `已自动裁掉头顶上方 ${pct}% 空白` + cleanTxt;
}

// 检测老师人像前景包围盒（横屏/竖屏通用）：忽略顶部壁画行，取非绿前景的水平/垂直范围。
// 与电脑测试台 detectSubjectBox、云端/安卓自适应取景共用同一套结果（归一化坐标）。
function detectSubjectBox(tv) {
  if (!tv || tv.readyState < 2 || !tv.videoWidth) return null;
  const key = COMPOSE.chroma.keyRgb || detectGreenScreen(tv);
  if (!key) return null;
  const [kr, kg, kb] = key;
  // 保持原宽高比缩放到长边 160
  const scale = 160 / Math.max(tv.videoWidth, tv.videoHeight);
  const W = Math.max(2, Math.round(tv.videoWidth * scale / 2) * 2);
  const H = Math.max(2, Math.round(tv.videoHeight * scale / 2) * 2);
  const c = document.createElement('canvas');
  c.width = W; c.height = H;
  const ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(tv, 0, 0, W, H);
  const d = ctx.getImageData(0, 0, W, H).data;
  // 相对绿度判据：绿幕（含阴影/褶皱）的 g 相对 max(r,b) 仍有明显优势，抗阴影干扰
  const isGreen = (r, g, b) => { const mx = Math.max(r, b); return g > mx + 16 && (g - mx) / Math.max(1, g) > 0.14; };
  // 从顶部逐行扫描：第一行「绿色占比 < 20%」视为头顶壁画/非绿背景，给出扫描起点
  let wallRows = 0;
  for (let y = 0; y < Math.round(H * 0.35); y++) {
    let gc = 0, total = 0;
    for (let x = 2; x < W - 2; x += 2) { const i = (y * W + x) * 4; total++; if (isGreen(d[i], d[i + 1], d[i + 2])) gc++; }
    if (gc / Math.max(1, total) < 0.2) wallRows++; else break;
  }
  const wall = Math.min(0.4, wallRows / H);
  COMPOSE.chroma.wallRatio = wall;
  const xs = [];
  let minY = H, maxY = 0;
  for (let y = Math.round(H * wall); y < H; y++) for (let x = 0; x < W; x++) {
    const i = (y * W + x) * 4, r = d[i], g = d[i + 1], b = d[i + 2];
    if (isGreen(r, g, b)) continue;
    if (r < 22 && g < 22 && b < 22) continue;
    xs.push(x);
    if (y < minY) minY = y; if (y > maxY) maxY = y;
  }
  if (xs.length < 60 || maxY <= minY) return null;
  xs.sort((a, b) => a - b);
  const q = p => xs[Math.floor(xs.length * p)];
  const x0 = q(0.03), x1 = q(0.97);
  return { x: +(x0 / W).toFixed(3), y: +(minY / H).toFixed(3),
    w: +((x1 - x0) / W).toFixed(3), h: +((maxY - minY + 1) / H).toFixed(3),
    cx: +((x0 + x1) / 2 / W).toFixed(3) };
}
function subjectBoxOf(tv) {
  if (!COMPOSE.chroma.subjectBox) COMPOSE.chroma.subjectBox = detectSubjectBox(tv);
  return COMPOSE.chroma.subjectBox;
}
// 老师视频取景方框：本地预览 / 本机导出 / 云端合成共用同一套横竖屏自适应几何
function teacherCropRect(tv) {
  const sw = tv.videoWidth, sh = tv.videoHeight;
  const crop = COMPOSE.chroma.crop;
  const top = headTrimRatio();
  const sub = subjectBoxOf(tv);
  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
  const short = Math.min(sw, sh);
  const scx = sub ? clamp(sub.cx, 0.12, 0.88) : 0.5;
  const subW = sub ? sub.w * sw : sw;
  const subH = sub ? sub.h * sh : sh * Math.max(0.25, 1 - top);
  const subTop = sub ? sub.y * sh : sh * top;
  let side;
  if (crop === 'head') side = Math.min(short, Math.max(subW * 1.05, subH * 0.42));
  else if (crop === 'full') side = Math.min(short, Math.max(subW, subH) * 1.08);
  else side = Math.min(short, Math.max(subW * 1.18, subH * 0.62)); // upper：上半身
  side = Math.max(short * 0.28, Math.min(short, side));
  const sx = clamp(scx * sw - side / 2, 0, sw - side);
  const sy = crop === 'full'
    ? clamp((sub ? subTop + subH / 2 : sh / 2) - side / 2, 0, sh - side)
    : (sub ? clamp(subTop - side * 0.005, 0, sh - side) : clamp(top * sh, 0, sh - side));
  return { sx: Math.max(0, sx), sy: Math.max(0, sy), sSize: Math.max(2, side) };
}

/* ---------- 课件自带老师小窗遮挡 ----------
   很多课件录屏本身就把摄像头画面录进了 PPT（一个矩形小窗）。APP 再叠加
   抠图头像后画面里会出现两个老师。这里用课件底色盖住那个矩形区域，
   预览、本机导出、云端合成共用同一组归一化坐标。
   翻页 / 换课件片段后，录屏里的人像位置常常变化，所以遮挡框按片段独立保存，
   由 drawCompositeFrame 设置 _activeIdx 自动跟随当前片段。*/
function slideMaskForIdx(idx) {
  const sm = COMPOSE.slideMask;
  return sm.perPage[idx] || { x: sm.x, y: sm.y, w: sm.w, h: sm.h };
}
function activeSlideMask() {
  const sm = COMPOSE.slideMask;
  const idx = sm._activeIdx || 0;
  if (!sm.perPage[idx]) {
    // 新片段沿用当前默认框作为起点，用户一拖就写入该片段自己的坐标
    sm.perPage[idx] = { x: sm.x, y: sm.y, w: sm.w, h: sm.h };
  }
  return sm.perPage[idx];
}
function slideMaskRect(w, h) {
  const m = activeSlideMask();
  return { x: m.x * w, y: m.y * h, w: m.w * w, h: m.h * h };
}
function updateSlideMaskInfo() {
  const el = $('#slide-mask-info');
  if (!el) return;
  const sm = COMPOSE.slideMask;
  if (!sm.enabled) { el.textContent = '未开启遮挡'; return; }
  const total = COMPOSE.pagePlan.length || 1;
  const idx = sm._activeIdx || 0;
  const custom = Object.keys(sm.perPage).length;
  el.textContent = `当前第 ${idx + 1}/${total} 片段的遮挡框（已记录 ${custom} 个片段）；翻页会自动切到那一页的框，拖动只改当前片段`;
}
function slideMaskHandle(w, h) {
  const r = slideMaskRect(w, h);
  return { x: r.x + r.w, y: r.y + r.h, r: Math.max(9, Math.round(w * 0.011)) };
}
// 取遮挡框上方一小条的课件底色作为填充色，盖住小窗后不露生硬白块
function sampleMaskColor(ctx, w, h) {
  const r = slideMaskRect(w, h);
  const px = Math.min(w - 6, Math.max(6, Math.round(r.x + r.w / 2)));
  const py = Math.max(1, Math.round(r.y - 10));
  let d;
  try { d = ctx.getImageData(px - 4, py, 9, 1).data; } catch (e) { return '#ffffff'; }
  let R = 0, G = 0, B = 0, n = 0;
  for (let i = 0; i < d.length; i += 4) { R += d[i]; G += d[i + 1]; B += d[i + 2]; n++; }
  const hex = (v) => Math.round(v / n).toString(16).padStart(2, '0');
  return '#' + hex(R) + hex(G) + hex(B);
}

/* ---------- 自动识别课件录屏自带的老师摄像头小窗 ----------
   课件录屏里常内嵌一个固定的老师小窗，与画中画抠图头像叠加就出现「两个老师」。
   旧版要用户自己勾选「课件里已有老师小窗」并逐页手动拖框，绝大多数人不会用，
   重影因此一直存在。改为按课件每页像素自动定位人像小窗、默认开启遮挡，
   预览 / 本机合成 / 云端合成共用同一组归一化坐标与底色。 */
function detectPipInFrame(ctx, w, h) {
  let d;
  try { d = ctx.getImageData(0, 0, w, h).data; } catch (e) { return null; }
  const isPerson = (r, g, b) => {
    if (g >= r - 4 && g >= b - 4) return false;      // 绿幕 / 深绿装饰条
    if (r > 228 && g > 228 && b > 228) return false; // 课件浅色底
    if (r < 118 && g < 118 && b < 118 && r > 18 && g > 16 && b > 14) return true; // 头发 / 深色轮廓
    return r > 85 && r > g + 9 && g > b + 4 && r - b > 26; // 肤色 / 棕色衣物
  };
  const x0 = Math.floor(w * 0.58), y0 = Math.floor(h * 0.14);
  const x1 = w, y1 = Math.floor(h * 0.96);
  const cell = 3;
  let minX = w, minY = h, maxX = 0, maxY = 0, hit = 0;
  for (let gy = y0; gy < y1; gy += cell) {
    for (let gx = x0; gx < x1; gx += cell) {
      let c = 0, n = 0;
      for (let y = gy; y < Math.min(gy + cell, h); y++) {
        for (let x = gx; x < Math.min(gx + cell, w); x++) {
          const o = (y * w + x) * 4; n++;
          if (isPerson(d[o], d[o + 1], d[o + 2])) c++;
        }
      }
      if (c / n > 0.45) {
        hit++;
        if (gx < minX) minX = gx;
        if (gx + cell > maxX) maxX = gx + cell;
        if (gy < minY) minY = gy;
        if (gy + cell > maxY) maxY = gy + cell;
      }
    }
  }
  if (!hit || maxX <= minX || maxY <= minY) return null;
  const padX = Math.max(2, Math.round(w * 0.015)), padY = Math.max(2, Math.round(h * 0.02));
  const bx = Math.max(0, minX - padX), by = Math.max(0, minY - padY);
  const bw = Math.min(w - bx, maxX - minX + padX * 2);
  const bh = Math.min(h - by, maxY - minY + padY * 2);
  const rw = bw / w, rh = bh / h;
  if (rw < 0.07 || rh < 0.18 || rw * rh > 0.32) return null;
  // 框内人像色占比校验，避免把深色图表/色块误判成人像
  let pc = 0, pn = 0;
  for (let y = by; y < by + bh; y++) for (let x = bx; x < bx + bw; x++) {
    const o = (y * w + x) * 4; pn++;
    if (isPerson(d[o], d[o + 1], d[o + 2])) pc++;
  }
  if (pc / pn < 0.28) return null;
  const sample = (sx, sy) => {
    let R = 0, G = 0, B = 0, n = 0;
    for (let y = Math.max(0, sy - 2); y <= Math.min(h - 1, sy + 2); y++) {
      for (let x = Math.max(0, sx - 2); x <= Math.min(w - 1, sx + 2); x++) {
        const o = (y * w + x) * 4; R += d[o]; G += d[o + 1]; B += d[o + 2]; n++;
      }
    }
    const hex = (v) => Math.round(v / n).toString(16).padStart(2, '0');
    return '#' + hex(R) + hex(G) + hex(B);
  };
  const above = sample(Math.min(w - 1, Math.round(bx + bw / 2)), Math.max(0, by - 5));
  const ar = parseInt(above.slice(1, 3), 16), ag = parseInt(above.slice(3, 5), 16), ab = parseInt(above.slice(5, 7), 16);
  const light = ar > 150 && ag > 150 && ab > 150 && Math.abs(ar - ag) < 40 && Math.abs(ag - ab) < 40;
  const color = light ? above : sample(Math.max(0, bx - 7), Math.min(h - 1, Math.round(by + bh * 0.35)));
  return { x: bx / w, y: by / h, w: rw, h: rh, color };
}

async function autoDetectSlideMask() {
  const sm = COMPOSE.slideMask;
  sm.perPage = {}; sm._color = null;
  const c = document.createElement('canvas'); c.width = 96; c.height = 54;
  const ctx = c.getContext('2d', { willReadFrequently: true });
  const found = [];
  const plan = COMPOSE.pagePlan || [];
  const check = (drawFrame, idx) => {
    ctx.clearRect(0, 0, 96, 54);
    drawFrame();
    const r = detectPipInFrame(ctx, 96, 54);
    if (r) { sm.perPage[idx] = r; found.push({ idx, rect: r }); }
    return r;
  };
  try {
    if (COMPOSE.slidesType === 'video' && COMPOSE.slidesVideo) {
      const v = COMPOSE.slidesVideo;
      const targets = plan.slice(0, 14).map((p, i) => ({
        idx: p.slideIndex != null ? p.slideIndex : i,
        t: Math.min(Math.max(0, p.slideStart || 0), Math.max(0, COMPOSE.slidesDuration - 0.05))
      }));
      for (const item of targets) {
        const seeked = waitEvent(v, 'seeked', isMobileDevice() ? 1200 : 2500);
        try { v.currentTime = item.t; } catch (e) {}
        await seeked;
        if (v.readyState >= 2) check(() => ctx.drawImage(v, 0, 0, 96, 54), item.idx);
      }
      try { v.currentTime = 0; } catch (e) {}
    } else if (COMPOSE.slidesType === 'images') {
      COMPOSE.slidesImages.forEach((im, i) => {
        if (im && im.img && im.img.naturalWidth) check(() => ctx.drawImage(im.img, 0, 0, 96, 54), i);
      });
    }
  } catch (e) { console.warn('课件小窗自动检测失败', e); }
  if (found.length) {
    const first = found[0].rect;
    let last = first;
    plan.forEach((p, i) => {
      const idx = p.slideIndex != null ? p.slideIndex : i;
      if (!sm.perPage[idx]) sm.perPage[idx] = last;
      last = sm.perPage[idx];
    });
    sm.x = first.x; sm.y = first.y; sm.w = first.w; sm.h = first.h;
    sm.enabled = true;
    const chk = $('#opt-slide-mask'); if (chk) chk.checked = true;
    sm._color = null;
    updateSlideMaskInfo();
    toast(`已自动识别并遮挡课件自带的老师小窗（${found.length}/${plan.length} 页），可拖动虚线框微调`, 'success', 5000);
  } else {
    sm.enabled = false;
    const chk = $('#opt-slide-mask'); if (chk) chk.checked = false;
    updateSlideMaskInfo();
  }
  return found.length;
}
function activeSlideMaskColor() {
  const sm = COMPOSE.slideMask;
  const m = activeSlideMask();
  return m.color || sm._color || '#ffffff';
}

// 把老师视频按「上半身取景」绘制到离屏画布并可选抠图
function renderTeacherAvatarOffscreen(size) {
  const tv = COMPOSE.teacherVideo;
  const c = chromaCanvasFor(size);
  const ctx = c.getContext('2d', { willReadFrequently: true });
  const W = c.width, H = c.height;
  if (!tv || tv.readyState < 2 || !tv.videoWidth) { ctx.clearRect(0, 0, W, H); return c; }
  // 同一解码帧（或参数未变）复用已抠好的离屏结果，避免重复 getImageData/putImageData
  const ch = COMPOSE.chroma;
  // 用「真实解码帧序号」而非 currentTime：seek 时 currentTime 立即变化但解码帧仍是旧的，
  // 旧签名会把旧帧抠图结果缓存住，导致拖动进度条后头像一直定格在拖动前那一帧。
  const sig = `${COMPOSE.frameSerial}|${W}|${ch.crop}|${headTrimRatio().toFixed(4)}|${headCleanRatio().toFixed(4)}|${ch.enabled}|${ch.strength}|${ch.softness}|${ch.keyRgb.join(',')}`;
  if (ch._lastSig === sig && ch._lastCanvas === c) return c;
  ch._lastSig = sig; ch._lastCanvas = c;
  ctx.clearRect(0, 0, W, H);

  // 取景统一由 teacherCropRect 计算：已自动裁掉头顶上方绿幕空白
  const { sx, sy, sSize } = teacherCropRect(tv);
  // 优先 GPU 并行抠图（含上半身取景），失败自动回退逐像素 CPU 实现
  if (COMPOSE.chroma.enabled && glChromaRender(tv, c, sx, sy, sSize, COMPOSE.chroma.keyRgb, COMPOSE.chroma.strength, COMPOSE.chroma.softness)) {
    clearHeadBackground(c);
    return c;
  }
  ctx.drawImage(tv, sx, sy, sSize, sSize, 0, 0, W, H);

  if (COMPOSE.chroma.enabled) {
    const img = ctx.getImageData(0, 0, W, H);
    applyChromaKey(img, COMPOSE.chroma.keyRgb, COMPOSE.chroma.strength, COMPOSE.chroma.softness);
    ctx.putImageData(img, 0, 0);
  }
  clearHeadBackground(c);
  return c;
}

/* ============================================================
   课件 / 老师共用同一时钟
   老师视频是唯一时钟源（画面与声音都来自它）。课件视频按整体时长比例
   映射到老师时间轴并实时跟随播放，课件里的动画、视频、录屏小窗才是
   「活的」；静态缓存帧只在跟随失败或 seek 未就绪时兜底。
   ============================================================ */
function mappedSlideTime(t) {
  const sd = COMPOSE.slidesDuration || 0;
  if (!sd || !COMPOSE.teacherDuration) return 0;
  return Math.min(Math.max(0, t / COMPOSE.teacherDuration * sd), Math.max(0, sd - 0.05));
}
function slidesClockSupported() {
  return COMPOSE.slidesType === 'video' && !!COMPOSE.slidesVideo &&
         COMPOSE.slidesDuration > 0 && COMPOSE.teacherDuration > 0;
}
function startSlidesClock() {
  if (!slidesClockSupported()) { COMPOSE.slidesLive = false; return; }
  const v = COMPOSE.slidesVideo;
  const rate = COMPOSE.teacherDuration / COMPOSE.slidesDuration;
  COMPOSE.slidesRate = Math.min(4, Math.max(0.25, rate));
  v.playbackRate = (rate >= 0.25 && rate <= 4) ? rate : 1;
  try { v.currentTime = mappedSlideTime(COMPOSE.teacherVideo ? COMPOSE.teacherVideo.currentTime : 0); } catch (e) {}
  COMPOSE.slidesClockFixes = 0;
  v.play().then(() => {
    if (COMPOSE.playing || COMPOSE.exporting) COMPOSE.slidesLive = true;
    else { try { v.pause(); } catch (e) {} }   // 期间已被暂停，不要复活时钟
  }).catch(() => { COMPOSE.slidesLive = false; });  // 不支持时自动回退静态帧
}
function stopSlidesClock() {
  COMPOSE.slidesLive = false;
  if (COMPOSE.slidesVideo) { try { COMPOSE.slidesVideo.pause(); } catch (e) {} }
}
function syncSlidesClock(t) {
  if (!COMPOSE.slidesLive || !slidesClockSupported()) return;
  const v = COMPOSE.slidesVideo;
  const target = mappedSlideTime(t);
  // 正常跟随靠 playbackRate，只有偏差过大才纠正。纠正过频说明设备不支持
  // 变速跟随，此时放宽死区降低 seek 频率，但绝不退回定格帧（否则动画又不同步）。
  const fixes = COMPOSE.slidesClockFixes || 0;
  const dead = fixes > 24 ? 0.5 : 0.12;
  if (Math.abs(v.currentTime - target) > dead) {
    COMPOSE.slidesClockFixes = fixes + 1;
    try { v.currentTime = target; } catch (e) {}
  }
}

function drawCompositeFrame(t, canvas) {
  const ctx = canvas.getContext('2d');
  const w = canvas.width, h = canvas.height;
  ctx.fillStyle = '#eef1ff'; ctx.fillRect(0, 0, w, h);

  // 当前页
  const plan = COMPOSE.pagePlan.find(p => t >= p.start && t < p.end) || COMPOSE.pagePlan[COMPOSE.pagePlan.length - 1];
  const idx = plan ? plan.slideIndex : 0;
  // 翻页 / 换课件片段：遮挡框自动切到该片段自己的坐标，底色重新采样
  if (COMPOSE.slideMask._activeIdx !== idx) {
    COMPOSE.slideMask._activeIdx = idx;
    COMPOSE.slideMask._color = null;
    updateSlideMaskInfo();
  }
  if (COMPOSE.slidesType === 'images' && COMPOSE.slidesImages[idx]) {
    const im = COMPOSE.slidesImages[idx].img;
    drawCover(ctx, im, im.naturalWidth, im.naturalHeight, 0, 0, w, h);
  } else if (COMPOSE.slidesType === 'video') {
    const sv = COMPOSE.slidesVideo;
    const cached = COMPOSE.slideFrameCache && COMPOSE.slideFrameCache[idx];
    // 实时跟随优先：课件视频当前帧与老师时钟对齐时直接画真实帧，
    // 这样课件里的动画、视频和自带的老师录屏小窗都与声音同步，不再定格成一张图。
    const live = COMPOSE.slidesLive && !COMPOSE.seeking && sv && sv.readyState >= 2 && sv.videoWidth &&
                 Math.abs(sv.currentTime - mappedSlideTime(t)) < 0.45;
    if (live) drawCover(ctx, sv, sv.videoWidth, sv.videoHeight, 0, 0, w, h);
    else if (cached) drawCover(ctx, cached, cached.width, cached.height, 0, 0, w, h);
    else if (sv && sv.readyState >= 2) drawCover(ctx, sv, sv.videoWidth, sv.videoHeight, 0, 0, w, h);
  }

  // 课件自带的老师摄像头小窗：用课件底色盖住，避免与抠图头像出现两个老师
  const sm = COMPOSE.slideMask;
  if (sm.enabled) {
    const mr = slideMaskRect(w, h);
    const cur = activeSlideMask();
    if (!cur.color) {
      if (!sm._color || COMPOSE.frameSerial % 60 === 0) sm._color = sampleMaskColor(ctx, w, h);
      cur.color = sm._color;
    }
    ctx.fillStyle = cur.color || '#ffffff';
    ctx.fillRect(mr.x, mr.y, mr.w, mr.h);
  }

  // 老师头像（位置可拖动，绿幕抠图 + 上半身取景，合成时按同样方式渲染）
  const tv = COMPOSE.teacherVideo;
  refreshHeadTopRatio(tv);
  const m = avatarMetrics(w, h);
  const [x, y] = getAvatarXY(w, h);
  const chromaOn = COMPOSE.chroma.enabled;
  const bg = COMPOSE.chroma.bg;

  if (tv && tv.readyState >= 2 && !COMPOSE.seeking) {
    // 衬底：抠图直叠模式可选无衬底（透明），否则画圆角/圆形卡片
    if (bg !== 'none' || !chromaOn) {
      ctx.save();
      ctx.shadowColor = 'rgba(20,24,44,.28)'; ctx.shadowBlur = 16; ctx.shadowOffsetY = 4;
      ctx.fillStyle = bg === 'soft' ? 'rgba(238,241,255,.94)' : '#fff';
      roundRectClip(ctx, x - 4, y - 4, m.size + 8, m.size + 8, m.circle ? (m.size + 8) / 2 : m.r + 4); ctx.fill();
      ctx.restore();
    }
    ctx.save();
    if (chromaOn) {
      // 抠图模式：离屏生成透明人像（上半身），直接叠到课件上
      const off = renderTeacherAvatarOffscreen(m.size);
      if (bg !== 'none') {
        roundRectClip(ctx, x, y, m.size, m.size, m.r); ctx.clip();
        ctx.drawImage(off, x, y, m.size, m.size);
      } else {
        // 透明直叠：给人像加柔和投影让边缘在浅色课件上也清晰
        ctx.shadowColor = 'rgba(20,24,44,.22)'; ctx.shadowBlur = 8; ctx.shadowOffsetY = 2;
        ctx.drawImage(off, x, y, m.size, m.size);
      }
    } else {
      // 非抠图：与抠图模式共用同一取景方框，头顶空白同样被裁掉
      roundRectClip(ctx, x, y, m.size, m.size, m.r); ctx.clip();
      const { sx, sy, sSize } = teacherCropRect(tv);
      ctx.drawImage(tv, sx, sy, sSize, sSize, x, y, m.size, m.size);
    }
    ctx.restore();
  } else {
    ctx.save();
    ctx.fillStyle = 'rgba(79,91,213,.14)';
    roundRectClip(ctx, x, y, m.size, m.size, m.r); ctx.fill();
    ctx.strokeStyle = '#4f5bd5'; ctx.lineWidth = 2; ctx.setLineDash([6, 4]);
    roundRectClip(ctx, x, y, m.size, m.size, m.r); ctx.stroke();
    ctx.restore();
  }

  // 以下叠加层仅用于预览编辑，导出合成时不绘制
  const interactive = canvas === $('#compose-preview') && !COMPOSE.exporting && !!COMPOSE.pagePlan.length;
  if (interactive) {
    // 课件小窗遮挡框（可拖动、右下角圆点缩放）
    if (COMPOSE.slideMask.enabled) {
      const mr = slideMaskRect(w, h), mh = slideMaskHandle(w, h);
      ctx.save();
      ctx.strokeStyle = (COMPOSE.slideMask.dragging || COMPOSE.slideMask.resizing) ? '#4f5bd5' : 'rgba(79,91,213,.8)';
      ctx.lineWidth = 2; ctx.setLineDash([7, 5]);
      ctx.strokeRect(mr.x, mr.y, mr.w, mr.h);
      ctx.setLineDash([]); ctx.fillStyle = '#4f5bd5';
      ctx.beginPath(); ctx.arc(mh.x, mh.y, mh.r, 0, Math.PI * 2); ctx.fill();
      ctx.restore();
    }
    // 拖动时的对齐参考线
    if (COMPOSE.avatarGuides) {
      ctx.save();
      ctx.strokeStyle = 'rgba(79,91,213,.85)'; ctx.lineWidth = 1.5; ctx.setLineDash([7, 5]);
      if (COMPOSE.avatarGuides.v != null) {
        ctx.beginPath(); ctx.moveTo(COMPOSE.avatarGuides.v, 0); ctx.lineTo(COMPOSE.avatarGuides.v, h); ctx.stroke();
      }
      if (COMPOSE.avatarGuides.h != null) {
        ctx.beginPath(); ctx.moveTo(0, COMPOSE.avatarGuides.h); ctx.lineTo(w, COMPOSE.avatarGuides.h); ctx.stroke();
      }
      ctx.restore();
    }
    if (COMPOSE.avatarDragging || COMPOSE.avatarResizing) {
      ctx.save();
      ctx.strokeStyle = '#4f5bd5'; ctx.lineWidth = 3;
      roundRectClip(ctx, x - 4, y - 4, m.size + 8, m.size + 8, m.circle ? (m.size + 8) / 2 : m.r + 4); ctx.stroke();
      ctx.restore();
    }
    // 右下角缩放手柄：按住拖动手势直接调大小
    const hd = avatarHandleCenter(w, h);
    const active = COMPOSE.avatarResizing;
    ctx.save();
    ctx.shadowColor = 'rgba(20,24,44,.28)'; ctx.shadowBlur = 6; ctx.shadowOffsetY = 1;
    ctx.fillStyle = active ? '#4f5bd5' : '#fff';
    ctx.beginPath(); ctx.arc(hd.x, hd.y, hd.r, 0, Math.PI * 2); ctx.fill();
    ctx.restore();
    ctx.save();
    ctx.strokeStyle = '#4f5bd5'; ctx.lineWidth = 2;
    ctx.beginPath(); ctx.arc(hd.x, hd.y, hd.r, 0, Math.PI * 2); ctx.stroke();
    ctx.strokeStyle = active ? '#fff' : '#4f5bd5'; ctx.lineWidth = 1.8; ctx.lineCap = 'round'; ctx.lineJoin = 'round';
    const d = hd.r * 0.42;
    ctx.beginPath();
    ctx.moveTo(hd.x - d, hd.y - d); ctx.lineTo(hd.x + d, hd.y + d);
    ctx.moveTo(hd.x + d * 0.1, hd.y + d); ctx.lineTo(hd.x + d, hd.y + d); ctx.lineTo(hd.x + d, hd.y + d * 0.1);
    ctx.stroke();
    ctx.restore();
  }
  return idx;
}

function redrawComposePreview() {
  const t = COMPOSE.teacherVideo ? COMPOSE.teacherVideo.currentTime : 0;
  return drawCompositeFrame(t, $('#compose-preview'));
}

function setAvatarAnchor(anchor) {
  COMPOSE.avatarAnchor = anchor;
  COMPOSE.avatarPos = null;
  COMPOSE.avatarGuides = null;
  $$('.pos-btn').forEach(b => b.classList.toggle('active', b.dataset.avatarPos === anchor));
  redrawComposePreview();
}

function bindAvatarDrag() {
  const canvas = $('#compose-preview');
  let action = null; // { mode: 'drag'|'resize', ... }
  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
  const toCanvas = (e) => {
    const rect = canvas.getBoundingClientRect();
    return {
      x: (e.clientX - rect.left) * canvas.width / rect.width,
      y: (e.clientY - rect.top) * canvas.height / rect.height
    };
  };
  const insideAvatar = (p) => {
    const w = canvas.width, h = canvas.height;
    const [x, y] = getAvatarXY(w, h);
    const { size } = avatarMetrics(w, h);
    return p.x >= x - 6 && p.x <= x + size + 6 && p.y >= y - 6 && p.y <= y + size + 6;
  };
  const insideHandle = (p) => {
    const hd = avatarHandleCenter(canvas.width, canvas.height);
    return Math.hypot(p.x - hd.x, p.y - hd.y) <= hd.r + 8;
  };
  canvas.addEventListener('pointerdown', (e) => {
    if (!COMPOSE.pagePlan.length || COMPOSE.exporting) return;
    const p = toCanvas(e);
    const w = canvas.width, h = canvas.height;
    const [x, y] = getAvatarXY(w, h);
    const mr = slideMaskRect(w, h), mhd = slideMaskHandle(w, h);
    const onMaskHandle = COMPOSE.slideMask.enabled && Math.hypot(p.x - mhd.x, p.y - mhd.y) <= mhd.r + 8;
    const inMask = COMPOSE.slideMask.enabled && p.x >= mr.x && p.x <= mr.x + mr.w && p.y >= mr.y && p.y <= mr.y + mr.h;
    if (insideHandle(p)) {
      action = { mode: 'resize', originX: x, originY: y, wasPos: !!COMPOSE.avatarPos };
      COMPOSE.avatarResizing = true;
      COMPOSE.avatarGuides = null;
      canvas.classList.add('resizing');
    } else if (insideAvatar(p)) {
      action = { mode: 'drag', grabOffset: { dx: p.x - x, dy: p.y - y } };
      COMPOSE.avatarDragging = true;
      COMPOSE.avatarGuides = null;
      COMPOSE.avatarPos = { x: x / w, y: y / h };
      canvas.classList.add('dragging');
    } else if (onMaskHandle) {
      // 头像交互优先；没点到头像时才处理课件小窗遮挡框
      action = { mode: 'mask-resize', originX: mr.x, originY: mr.y };
      COMPOSE.slideMask.resizing = true;
      canvas.classList.add('resizing');
    } else if (inMask) {
      action = { mode: 'mask-drag', grabOffset: { dx: p.x - mr.x, dy: p.y - mr.y } };
      COMPOSE.slideMask.dragging = true;
      canvas.classList.add('dragging');
    } else return;
    canvas.setPointerCapture(e.pointerId);
    redrawComposePreview();
    e.preventDefault();
  });
  canvas.addEventListener('pointermove', (e) => {
    const p = toCanvas(e);
    if (!action) {
      const active = !!COMPOSE.pagePlan.length && !COMPOSE.exporting;
      const onHandle = active && insideHandle(p);
      canvas.classList.toggle('can-resize', onHandle);
      canvas.classList.toggle('can-drag', active && !onHandle && insideAvatar(p));
      return;
    }
    const w = canvas.width, h = canvas.height;
    if (action.mode === 'mask-resize') {
      const m = activeSlideMask();
      m.w = clamp(p.x - action.originX, w * 0.06, w * 0.6) / w;
      m.h = clamp(p.y - action.originY, h * 0.06, h * 0.9) / h;
      m.x = action.originX / w; m.y = action.originY / h;
      m.color = null; COMPOSE.slideMask._color = null;
      updateSlideMaskInfo();
    } else if (action.mode === 'mask-drag') {
      const m = activeSlideMask();
      m.x = clamp(p.x - action.grabOffset.dx, 0, w - m.w * w) / w;
      m.y = clamp(p.y - action.grabOffset.dy, 0, h - m.h * h) / h;
      m.color = null; COMPOSE.slideMask._color = null;
      updateSlideMaskInfo();
    } else if (action.mode === 'resize') {
      const minSize = Math.round(w * AVATAR_SIZE_MIN / 100);
      const maxSize = Math.min(Math.round(w * AVATAR_SIZE_MAX / 100), Math.round(h * 0.78));
      const newSize = clamp(Math.max(p.x - action.originX, p.y - action.originY), minSize, maxSize);
      COMPOSE.avatarSizePct = Math.round(newSize / w * 1000) / 10;
      syncAvatarSizeSelect();
      if (action.wasPos) {
        // 自由拖动过的头像：缩放时保持左上角不越界，贴边时对角自然对齐
        COMPOSE.avatarPos = {
          x: clamp(action.originX, 0, w - newSize) / w,
          y: clamp(action.originY, 0, h - newSize) / h
        };
      }
    } else {
      const { size, margin } = avatarMetrics(w, h);
      const snapped = snapAvatarXY(p.x - action.grabOffset.dx, p.y - action.grabOffset.dy, size, w, h, margin);
      COMPOSE.avatarPos = { x: snapped.x / w, y: snapped.y / h };
      COMPOSE.avatarGuides = snapped.guides;
      $$('.pos-btn').forEach(b => b.classList.remove('active'));
    }
    redrawComposePreview();
    e.preventDefault();
  });
  const endAction = (e) => {
    if (!action) return;
    action = null;
    COMPOSE.avatarDragging = false;
    COMPOSE.avatarResizing = false;
    COMPOSE.slideMask.dragging = false; COMPOSE.slideMask.resizing = false;
    COMPOSE.avatarGuides = null;
    canvas.classList.remove('dragging', 'resizing');
    if (e && canvas.hasPointerCapture && canvas.hasPointerCapture(e.pointerId)) canvas.releasePointerCapture(e.pointerId);
    redrawComposePreview();
  };
  canvas.addEventListener('pointerup', endAction);
  canvas.addEventListener('pointercancel', endAction);
  canvas.addEventListener('pointerleave', () => { if (!action) canvas.classList.remove('can-drag', 'can-resize'); });
}

/* 统一刷新预览 UI：画面、时间、进度条、页码、翻页计划高亮一次到位 */
function updateComposeUI(t) {
  const idx = drawCompositeFrame(t, $('#compose-preview'));
  $('#compose-preview-time').textContent = `${fmtTime(t)} / ${fmtTime(COMPOSE.teacherDuration)}`;
  $('#compose-preview-range').value = Math.round(t / COMPOSE.teacherDuration * 1000);
  $('#compose-page-indicator').textContent = `第 ${idx + 1} 页`;
  $$('.plan-item').forEach(el => el.classList.toggle('active', Number(el.dataset.plan) === idx));
}

/* 统一 seek：等老师视频与课件视频都真正跳到目标解码帧后再一次性重绘。
   旧实现设置 currentTime 后立刻 drawCompositeFrame，抓到的是 seek 前的旧帧，
   于是头像、课件页、页码三者错位 —— 就是「拖动进度条显示就出问题」。 */
let seekDebounce = null;
async function seekCompose(t) {
  const tv = COMPOSE.teacherVideo;
  if (!tv || !COMPOSE.pagePlan.length) return;
  const token = ++COMPOSE.seekToken;
  const target = Math.min(Math.max(0, t), Math.max(0, COMPOSE.teacherDuration - 0.05));
  COMPOSE.seeking = true;
  COMPOSE.frameSerial++;
  const jobs = [];
  if (Math.abs(tv.currentTime - target) > 0.03) {
    jobs.push(waitEvent(tv, 'seeked', 1600));
    tv.currentTime = target;
  }
  if (COMPOSE.slidesLive && slidesClockSupported()) {
    const sv = COMPOSE.slidesVideo, st = mappedSlideTime(target);
    if (Math.abs(sv.currentTime - st) > 0.05) {
      jobs.push(waitEvent(sv, 'seeked', 1600));
      try { sv.currentTime = st; } catch (e) {}
    }
  }
  if (jobs.length) await Promise.all(jobs);
  if (token !== COMPOSE.seekToken) return;   // 已有更新的拖动，丢弃本次结果
  COMPOSE.frameSerial++;                     // 新解码帧就绪，强制重抠头像
  COMPOSE.seeking = false;
  updateComposeUI(tv.currentTime);
  if (COMPOSE.playing && tv.paused) tv.play().catch(() => {});
}
function queueSeekCompose(t, delay = 130) {
  clearTimeout(seekDebounce);
  seekDebounce = setTimeout(() => seekCompose(t), delay);
}

function toggleComposePlay() {
  if (!COMPOSE.teacherVideo || !COMPOSE.pagePlan.length) return;
  const tv = COMPOSE.teacherVideo;
  if (COMPOSE.playing) {
    tv.pause(); COMPOSE.playing = false;
    stopSlidesClock();
    if (COMPOSE.stopPreviewFrames) { COMPOSE.stopPreviewFrames(); COMPOSE.stopPreviewFrames = null; }
    $('#btn-compose-play').textContent = '▶';
    return;
  }
  if (tv.currentTime >= COMPOSE.teacherDuration - 0.1) tv.currentTime = 0;
  tv.play().catch(() => {});
  COMPOSE.playing = true;
  startSlidesClock();
  $('#btn-compose-play').textContent = '❚❚';
  if (COMPOSE.stopPreviewFrames) COMPOSE.stopPreviewFrames();
  COMPOSE.stopPreviewFrames = onVideoFrames(tv, (t) => {
    if (!COMPOSE.playing || COMPOSE.seeking) return;
    COMPOSE.frameSerial++;
    syncSlidesClock(t);
    const cur = tv.currentTime;
    updateComposeUI(cur);
    if (tv.ended || cur >= COMPOSE.teacherDuration - 0.05) {
      COMPOSE.playing = false; stopSlidesClock(); $('#btn-compose-play').textContent = '▶';
      if (COMPOSE.stopPreviewFrames) { COMPOSE.stopPreviewFrames(); COMPOSE.stopPreviewFrames = null; }
    }
  }, () => COMPOSE.playing);
}

/* ============================================================
   云端秒级合成（建议 1）
   把 ffmpeg 去停顿 / chromakey 抠图 / 画中画合成交给后端，
   前端只负责上传与预览；服务不可用时自动降级回本机逐帧合成。
   ============================================================ */
const LS_CLOUD_URL = 'microclass_cloud_url';
const LS_CLOUD_ON = 'microclass_cloud_on';
const LS_ASR = 'microclass_asr_config';

function cloudBaseUrl() {
  try { return (localStorage.getItem(LS_CLOUD_URL) || '').trim().replace(/\/+$/, ''); } catch (e) { return ''; }
}
function cloudComposeEnabled() {
  try { return localStorage.getItem(LS_CLOUD_ON) === '1' && !!cloudBaseUrl(); } catch (e) { return false; }
}
function cloudComposeOptions() {
  const canvas = $('#compose-preview');
  const w = canvas.width, h = canvas.height;
  const [ax, ay] = getAvatarXY(w, h);
  const pct = COMPOSE.avatarSizePct != null ? COMPOSE.avatarSizePct : Number($('#opt-avatar-size').value);
  return {
    trimSilence: $('#opt-compose-trim') ? $('#opt-compose-trim').checked : false,
    // 不写死 -38dB：交给服务端按素材平均音量自适应，避免低音量录音被大量误判静音
    noiseDb: null, minSilence: 0.8, maxTrimRatio: 0.25,
    pagePlan: COMPOSE.pagePlan.map(p => ({ slideIndex: p.slideIndex, start: p.start, end: p.end, slideStart: p.slideStart, slideEnd: p.slideEnd })),
    width: w, height: h,
    avatarSizePct: pct, avatarX: ax / w, avatarY: ay / h,
    avatarCrop: COMPOSE.chroma.crop,
    // 把本机自动识别出的头顶位置与人像包围盒一并传给服务端 ffmpeg，保证横竖屏自适应且与预览一致
    avatarTopTrim: headTrimRatio(),
    subjectBox: COMPOSE.teacherVideo ? subjectBoxOf(COMPOSE.teacherVideo) : null,
    // 头顶上方的墙面/壁画不是绿幕，服务端同样要把取景框顶部擦成透明
    avatarHeadClean: headCleanRatio(),
    avatarMargin: Number($('#opt-avatar-margin').value),
    // 课件录屏自带的老师小窗：云端生成的课件背景同样要用底色盖住
    slideMask: COMPOSE.slideMask.enabled ? {
      x: COMPOSE.slideMask.x, y: COMPOSE.slideMask.y,
      w: COMPOSE.slideMask.w, h: COMPOSE.slideMask.h,
      color: COMPOSE.slideMask._color || '#ffffff',
      // 每个课件片段各自的遮挡框与底色：翻页后服务端/本机按时间段启用对应的 drawbox
      pages: COMPOSE.pagePlan.map((p, i) => {
        const idx = p.slideIndex != null ? p.slideIndex : i;
        const m = slideMaskForIdx(idx);
        return {
          slideIndex: p.slideIndex, start: p.start, end: p.end,
          x: m.x, y: m.y, w: m.w, h: m.h,
          color: m.color || COMPOSE.slideMask._color || '#ffffff'
        };
      })
    } : null,
    chromaEnabled: COMPOSE.chroma.enabled,
    chromaKeyRgb: COMPOSE.chroma.keyRgb,
    chromaStrength: COMPOSE.chroma.strength,
    chromaSoftness: COMPOSE.chroma.softness,
    // 画质档位（标准/高清/极致）与音频响度归一化（默认开启，目标 -16 LUFS）
    quality: ($('#opt-quality') && $('#opt-quality').value) || 'standard',
    loudnorm: !($('#opt-loudnorm') && !$('#opt-loudnorm').checked),
    loudnormTarget: -16,
    // 自动字幕：云端 Whisper 兼容语音识别并烧录到画面底部
    subtitles: { enabled: !!($('#opt-subtitles') && $('#opt-subtitles').checked), language: 'zh' },
    asr: asrConfig()
  };
}
function asrConfig() {
  try {
    const c = JSON.parse(localStorage.getItem(LS_ASR) || '{}');
    return { url: c.url || '', key: c.key || '', model: c.model || '' };
  } catch (e) { return { url: '', key: '', model: '' }; }
}
function subtitlesWanted() {
  const el = $('#opt-subtitles');
  return !!(el && el.checked);
}
function postForm(url, fd, onUpload) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', url);
    xhr.responseType = 'json';
    if (xhr.upload && onUpload) xhr.upload.onprogress = (e) => {
      if (e.lengthComputable) onUpload(Math.round(e.loaded / e.total * 100));
    };
    xhr.onload = () => {
      const body = xhr.response || (() => { try { return JSON.parse(xhr.responseText); } catch (e) { return null; } })();
      if (xhr.status >= 200 && xhr.status < 300 && body && body.ok) resolve(body);
      else reject(new Error((body && body.error) || ('服务返回 HTTP ' + xhr.status)));
    };
    xhr.onerror = () => reject(new Error('无法连接云端服务，请检查地址与网络'));
    xhr.ontimeout = () => reject(new Error('上传超时'));
    xhr.timeout = 300000;
    xhr.send(fd);
  });
}
async function cloudCompose(onProgress) {
  const base = cloudBaseUrl();
  if (!base) throw new Error('未配置云端服务地址');
  onProgress(2, '检查云端服务…');
  const h = await fetch(base + '/api/health', { cache: 'no-store' }).then(r => r.json()).catch(() => null);
  if (!h || !h.ok) throw new Error('云端服务未就绪');
  const fd = new FormData();
  fd.append('teacher', COMPOSE.teacherFile, COMPOSE.teacherFile.name || 'teacher.mp4');
  (COMPOSE.slidesFiles || []).forEach((f, i) => fd.append('slide', f, f.name || ('slide_' + i + '.png')));
  fd.append('options', JSON.stringify(cloudComposeOptions()));
  onProgress(5, '上传素材…');
  const job = await postForm(base + '/api/compose', fd, (p) => onProgress(5 + Math.round(p * 0.25), `上传素材 ${p}%`));
  const jobId = job.jobId;
  let last = 0;
  for (let i = 0; i < 900; i++) {
    const r = await fetch(base + '/api/jobs/' + jobId, { cache: 'no-store' }).then(x => x.json());
    if (r.status === 'error') throw new Error(r.error || '云端合成失败');
    if (r.status === 'done') {
      if (r.trimInfo && !r.trimInfo.applied && /上限/.test(r.trimInfo.reason || '')) {
        toast('老师录音音量偏低，已自动跳过去停顿以保留完整讲解', '');
      }
      if (r.subtitleInfo) {
        if (r.subtitleInfo.applied) toast(`自动字幕已烧录 ${r.subtitleInfo.lines} 条`, 'success');
        else toast('自动字幕未能生成（视频已正常导出）：' + (r.subtitleInfo.reason || '未知原因'), 'error');
      }
      onProgress(96, '下载成片…');
      const resp = await fetch(base + '/api/jobs/' + jobId + '/result');
      if (!resp.ok) throw new Error('成片下载失败');
      const blob = await resp.blob();
      if (!blob.size) throw new Error('成片为空');
      return new Blob([blob], { type: 'video/mp4' });
    }
    const pct = Math.min(95, 30 + Math.round((r.progress || 0) * 0.65));
    if (pct !== last) { onProgress(pct, `${r.stage || '云端合成中'} ${r.progress || 0}%`); last = pct; }
    await new Promise(res => setTimeout(res, 900));
  }
  throw new Error('云端合成超时');
}

// 本地合成与云端合成共用的「成片入库 + 结果展示」
async function probeBlobDuration(blob) {
  return await new Promise((resolve) => {
    let settled = false;
    const u = URL.createObjectURL(blob);
    const v = document.createElement('video');
    v.preload = 'metadata';
    const done = (d) => { if (settled) return; settled = true; URL.revokeObjectURL(u); resolve(d); };
    v.onloadedmetadata = () => done(isFinite(v.duration) ? v.duration : 0);
    v.onerror = () => done(0);
    setTimeout(() => done(0), 4000);
    v.src = u;
  });
}

async function finishCompose(blob, ext, sourceLabel) {
  // 兜底校验：成片实际时长明显短于老师原视频时，明确提示可能被过度裁剪
  const actualDur = await probeBlobDuration(blob);
  const expectDur = COMPOSE.teacherDuration;
  const tooShort = actualDur > 0 && expectDur > 0 && actualDur < expectDur * 0.75;
  const videoId = await saveVideo(blob);
  const title = `课件+头像微课 ${fmtDate(Date.now())}`;
  const course = {
    id: uid(), title, subject: '其他', grade: '通用',
    description: `课件按讲解自动翻页（${COMPOSE.pagePlan.length} 页），右下角老师头像与声音口型同步。${sourceLabel === '云端' ? '由云端 ffmpeg 秒级合成。' : ''}`,
    color: 'violet', status: 'published', duration: Math.round(actualDur || COMPOSE.teacherDuration),
    createdAt: Date.now(), videoId, progress: 0, quizScore: null, composed: true,
    chapters: COMPOSE.pagePlan.map((p, i) => ({ title: `第 ${i + 1} 页课件`, time: Math.floor(p.start) })),
    notes: [], quiz: []
  };
  courses.unshift(course); saveCourses();
  if (COMPOSE.resultUrl) URL.revokeObjectURL(COMPOSE.resultUrl);
  COMPOSE.resultUrl = URL.createObjectURL(blob);
  COMPOSE.resultBlob = blob;
  COMPOSE.resultCourseId = course.id;
  $('#compose-result-video').src = COMPOSE.resultUrl;
  $('#compose-result-title').textContent = title;
  $('#compose-result-detail').textContent = `${COMPOSE.pagePlan.length} 页课件按讲解自动翻页 · 右下角头像与声音口型同步 · 时长 ${fmtTime(actualDur || COMPOSE.teacherDuration)} · ${sourceLabel}合成`;
  const dl = $('#btn-compose-download');
  dl.href = COMPOSE.resultUrl; dl.download = `课件+头像微课.${ext}`;
  dl.onclick = (e) => { e.preventDefault(); downloadBlob(blob, dl.download); };
  $('#compose-result-card').classList.remove('hidden');
  $('#compose-progress-fill').style.width = '100%';
  $('#compose-progress-text').textContent = '合成完成 100%';
  renderDashboard(); renderCourses(); renderLearnSidebar();
  $('#compose-result-card').scrollIntoView({ behavior: 'smooth', block: 'start' });
  if (tooShort) {
    toast(`成片 ${fmtTime(actualDur)} 明显短于原视频 ${fmtTime(expectDur)}，可能被过度裁剪；请关闭「合成后自动去停顿」后重试`, 'error');
  } else {
    toast(`双画面微课合成完成（${sourceLabel}），已加入课程库`, 'success');
  }
  if ($('#opt-compose-trim') && $('#opt-compose-trim').checked && sourceLabel !== '云端' && !nativeEngineReady) setTimeout(sendComposeToTrim, 700);
}

// 导出前让素材真正解出第一帧：teacherVideo 没 videoWidth 时不能开录，
// 否则第一帧是空白底色，且画布尺寸会被误判成最小正方形。
// 旧实现只是「被动等 6 秒」，而隐藏视频在 play() 前根本不会解码，必然超时报错。
async function waitComposeReady(tv) {
  const ok = await ensureVideoFrame(tv, 6000);
  if (!ok) {
    const c = COMPOSE.teacherCodec;
    const codecMsg = c && c.labels.length && !c.supported
      ? `已检测到编码为 ${c.labels.join('/')}，当前浏览器不支持该编码。` : '';
    throw new Error(`${codecMsg}老师视频在当前浏览器解不出画面（readyState=${tv ? tv.readyState : '-'}，videoWidth=${tv ? tv.videoWidth : '-'}）。请转成 H.264 + AAC 的 MP4 后重新上传，或改用 APP 内云端合成（服务端 ffmpeg 支持更多格式）`);
  }
  if (COMPOSE.slidesType === 'video' && COMPOSE.slidesVideo) {
    await ensureVideoFrame(COMPOSE.slidesVideo, 4000);
  }
  if (COMPOSE.slidesType === 'images' && COMPOSE.slidesImages.length) {
    const im = COMPOSE.slidesImages[0].img;
    for (let i = 0; i < 20 && !(im && im.naturalWidth > 0); i++) await new Promise(r => setTimeout(r, 150));
  }
}

// 安卓原生合成：直接吃 HEVC 原片，走内置 ffmpeg 引擎，产出 H.264/AAC MP4
async function nativeCompose(onProgress) {
  const p = nativeComposer();
  if (!p || !COMPOSE.nativeTeacherUri || !COMPOSE.nativeSlideUris.length) {
    throw new Error('原生素材未就绪，请重新上传老师视频与课件');
  }
  // 复用云端/本机一致的参数结构（含头像位置、绿幕、头顶清理、课件分段遮挡、翻页计划）
  const options = cloudComposeOptions();
  onProgress(2, '准备本地合成引擎…');
  // 监听进度事件
  let listener = null;
  try { if (p.addListener) listener = await p.addListener('composeProgress', ev => onProgress(ev.percent, ev.stage)); } catch (e) {}
  try {
    const res = await p.compose({
      teacherUri: COMPOSE.nativeTeacherUri,
      slideUris: COMPOSE.nativeSlideUris,
      options
    });
    onProgress(98, '读取成片…');
    const resp = await fetch(res.playUrl);
    if (!resp.ok) throw new Error('读取成片失败');
    const blob = await resp.blob();
    if (!blob.size) throw new Error('成片为空');
    return { blob, res };
  } finally {
    if (listener && listener.remove) try { await listener.remove(); } catch (e) {}
  }
}

async function exportCompose() {
  if (COMPOSE.exporting) return;
  const tv = COMPOSE.teacherVideo;
  if (!tv || !COMPOSE.pagePlan.length) return;

  // 自动字幕依赖云端语音识别与烧录：强制走云端通道，并确认云端已配置
  if (subtitlesWanted()) {
    if (!cloudComposeEnabled()) {
      toast('自动字幕需要连接云端服务：请先在「云服务设置」填服务地址并勾选「使用云端秒级合成」，同时填写语音识别服务地址与密钥', 'error');
      return;
    }
    COMPOSE.exporting = true; COMPOSE.cancel = false;
    tv.pause();
    $('#btn-compose-export').disabled = true;
    $('#compose-progress').classList.remove('hidden');
    const setP = (pct, text) => {
      $('#compose-progress-fill').style.width = Math.max(0, Math.min(100, pct)) + '%';
      $('#compose-progress-text').textContent = text;
    };
    try {
      const blob = await cloudCompose(setP);
      await finishCompose(blob, 'mp4', '云端');
      return;
    } catch (err) {
      console.warn('云端字幕合成失败', err);
      toast('云端字幕合成失败：' + err.message, 'error');
      return;
    } finally {
      COMPOSE.exporting = false;
      $('#btn-compose-export').disabled = false;
      redrawComposePreview();
    }
  }

  // 安卓 APP：优先内置 ffmpeg 引擎本地离线合成（支持 HEVC 原片，画质无损）
  if (await checkNativeComposer()) {
    COMPOSE.exporting = true; COMPOSE.cancel = false;
    tv.pause();
    $('#btn-compose-export').disabled = true;
    $('#compose-progress').classList.remove('hidden');
    const setP = (pct, text) => {
      const n = Math.max(0, Math.min(100, pct < 0 ? 0 : pct));
      $('#compose-progress-fill').style.width = n + '%';
      $('#compose-progress-text').textContent = text || '本地合成中…';
    };
    try {
      const { blob, res } = await nativeCompose(setP);
      await finishCompose(blob, 'mp4', '本机');
      toast('已保存到 ' + (res.displayPath || '手机存储') + '，可在文件管理中找到', 'success');
      return;
    } catch (err) {
      console.warn('原生合成失败', err);
      toast('本地合成失败：' + err.message, 'error');
      return;
    } finally {
      COMPOSE.exporting = false;
      $('#btn-compose-export').disabled = false;
      redrawComposePreview();
    }
  }

  // 云端模式：优先秒级合成，失败自动降级本机
  if (cloudComposeEnabled()) {
    COMPOSE.exporting = true; COMPOSE.cancel = false;
    tv.pause();
    $('#btn-compose-export').disabled = true;
    $('#compose-progress').classList.remove('hidden');
    const setP = (pct, text) => {
      $('#compose-progress-fill').style.width = pct + '%';
      $('#compose-progress-text').textContent = text;
    };
    try {
      const blob = await cloudCompose(setP);
      await finishCompose(blob, 'mp4', '云端');
      return;
    } catch (err) {
      console.warn('云端合成失败，降级本机合成', err);
      toast('云端合成不可用，已自动改用本机合成：' + err.message, 'error');
      setP(0, '改用本机合成…');
    } finally {
      COMPOSE.exporting = false;
      $('#btn-compose-export').disabled = false;
      redrawComposePreview();
    }
  }

  if (typeof MediaRecorder === 'undefined') { toast('当前浏览器不支持视频合成，请用 Chrome / Edge', 'error'); return; }
  COMPOSE.exporting = true; COMPOSE.cancel = false;
  COMPOSE.seeking = false; clearTimeout(seekDebounce);
  tv.pause();
  stopSlidesClock();
  if (COMPOSE.stopPreviewFrames) { COMPOSE.stopPreviewFrames(); COMPOSE.stopPreviewFrames = null; }
  COMPOSE.avatarGuides = null; COMPOSE.avatarDragging = false; COMPOSE.avatarResizing = false;
  $('#compose-preview').classList.remove('dragging', 'resizing', 'can-drag', 'can-resize');
  $('#btn-compose-export').disabled = true;
  $('#compose-progress').classList.remove('hidden');
  $('#compose-progress-fill').style.width = '0%';
  $('#compose-progress-text').textContent = '准备合成…';
  let rec = null, stream = null, rafId = null, unbindBg = null, frameClock = null;
  try {
    if (Math.abs(tv.currentTime) > 0.03) {
      const seeked = waitEvent(tv, 'seeked', 6000);
      tv.currentTime = 0;
      await seeked;
    }
    if (slidesClockSupported() && Math.abs(COMPOSE.slidesVideo.currentTime) > 0.03) {
      const sSeeked = waitEvent(COMPOSE.slidesVideo, 'seeked', 6000);
      COMPOSE.slidesVideo.currentTime = 0;
      await sSeeked;
    }
    // 素材必须先解码出真实尺寸，否则画布会退化成 240×240 的空白底色
    await waitComposeReady(tv);
    COMPOSE.frameSerial++;
    const canvas = $('#compose-preview');
    fitComposeCanvas();
    drawCompositeFrame(0, canvas);
    if (canvasIsBlank(canvas)) {
      throw new Error(`素材画面还没解码出来（画布 ${canvas.width}×${canvas.height} 仍是空白底色）。请回到上传页重新载入课件与老师视频，或在预览里点一次播放后再合成`);
    }
    const cap = captureCanvasFrames(canvas, 24);
    const tracks = [...cap.stream.getVideoTracks()];
    const aTracks = getVideoAudioTracks(tv, true); // monitor=true 保证导出后预览仍有声音
    if (aTracks.length) tracks.push(...aTracks);
    stream = new MediaStream(tracks);
    unbindBg = warnBackgroundExport(() => COMPOSE.exporting);
    const mime = pickMimeType();
    rec = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined);
    const chunks = [];
    rec.ondataavailable = e => { if (e.data && e.data.size > 0) chunks.push(e.data); };
    const stopped = new Promise(r => { rec.onstop = r; });
    rec.start(1000);
    // 按老师视频真实解码帧合成并按需出帧：课件翻页、头像口型、老师声音共用同一时钟
    const EXPECT_FPS = 24;
    const pushFrame = (t) => {
      if (!COMPOSE.exporting || COMPOSE.cancel) return;
      COMPOSE.frameSerial++;
      syncSlidesClock(tv.currentTime);
      drawCompositeFrame(t, canvas);
      cap.requestFrame();
    };
    // 固定 24fps 确定性出帧：前台稳定、不依赖解码帧回调，也不会被后台节流静默吞掉。
    frameClock = startFrameClock(
      () => pushFrame(tv.currentTime),
      () => COMPOSE.exporting && !COMPOSE.cancel && !tv.paused && !tv.ended,
      24
    );
    try { await tv.play(); }
    catch (playErr) { throw new Error('浏览器阻止了自动播放，请再次点击开始并允许播放声音'); }
    startSlidesClock();
    await new Promise(resolve => {
      let lastPos = -1, stall = 0;
      const check = () => {
        if (COMPOSE.cancel || tv.ended || tv.currentTime >= COMPOSE.teacherDuration - 0.05) return resolve();
        if (Math.abs(tv.currentTime - lastPos) < 0.005) stall++; else stall = 0;
        lastPos = tv.currentTime;
        if (stall > 320) return resolve();
        const pct = Math.min(99, Math.round(tv.currentTime / COMPOSE.teacherDuration * 100));
        $('#compose-progress-fill').style.width = pct + '%';
        $('#compose-progress-text').textContent = `合成中 ${pct}% · 第 ${(COMPOSE.pagePlan.find(p => tv.currentTime >= p.start && tv.currentTime < p.end) || COMPOSE.pagePlan[0]).slideIndex + 1} 页`;
        // 用 setTimeout 而不是 rAF：后台标签页 rAF 会停摆，进度 Promise 永远不结束
        rafId = setTimeout(check, 120);
      };
      check();
    });
    tv.pause();
    if (frameClock) { frameClock.stop(); }
    if (rec.state !== 'inactive') rec.stop();
    await stopped;
    tracks.forEach(t => t.stop());
    if (COMPOSE.cancel) { toast('已取消合成'); return; }
    const diag = `画布 ${canvas.width}×${canvas.height} · ${mime || '默认编码'} · 推帧 ${cap.manual ? cap.frames : '自动'} · 时钟 ${frameClock ? frameClock.frames : 0} 帧`;
    // 绘制异常必须让用户看见，否则只会表现为「不显示画面」却查不到原因。
    if (frameClock && frameClock.errors > 0) {
      throw new Error(`合成过程中有 ${frameClock.errors} 帧绘制失败：${frameClock.firstError && frameClock.firstError.message}（${diag}）`);
    }
    // 帧数自检：手动出帧轨没有持续推帧，录出来就是「11 分钟声音 + 一张静止图」，
    // 必须明确报错，不能静默交付一个看起来时长正常的坏文件。
    if (cap.manual && cap.frames < COMPOSE.teacherDuration * EXPECT_FPS * 0.15) {
      throw new Error(`画面只更新了 ${cap.frames} 帧（预期约 ${Math.round(COMPOSE.teacherDuration * EXPECT_FPS)} 帧）；通常是页面被切到后台/锁屏或浏览器限制了定时器。请保持页面在前台后重试，或改用 APP 内的云端合成（${diag}）`);
    }
    console.info('本机合成出帧诊断：' + diag);
    const blob = new Blob(chunks, { type: mime || (chunks[0] && chunks[0].type) || 'video/webm' });
    if (!blob.size) throw new Error('没有生成有效视频');
    const ext = (mime && mime.includes('mp4')) ? 'mp4' : 'webm';
    await finishCompose(blob, ext, '本机');
  } catch (err) {
    console.error('合成失败', err);
    toast('合成失败：' + err.message, 'error');
  } finally {
    COMPOSE.exporting = false; COMPOSE.playing = false;
    stopSlidesClock();
    if (frameClock) frameClock.stop();
    if (rafId) clearTimeout(rafId);
    if (unbindBg) unbindBg();
    $('#btn-compose-export').disabled = false;
    $('#btn-compose-play').textContent = '▶';
    redrawComposePreview();
  }
}

function sendComposeToTrim() {
  if (!COMPOSE.resultBlob) return;
  const ext = COMPOSE.resultBlob.type.includes('mp4') ? 'mp4' : 'webm';
  const f = new File([COMPOSE.resultBlob], `课件+头像微课.${ext}`, { type: COMPOSE.resultBlob.type });
  switchView('upload');
  handleVideoFile(f);
  toast('已送去自动去停顿分析，确认后可导出', 'success');
}

/* ============================================================
   下载 / 播放学习
   ============================================================ */
async function downloadCourseVideo(id) {
  const c = getCourse(id);
  if (!c || !c.videoId) return;
  const blob = await getVideo(c.videoId);
  if (!blob) { toast('找不到该课程的视频文件', 'error'); return; }
  const ext = (blob.type && blob.type.includes('mp4')) ? 'mp4' : 'webm';
  await downloadBlob(blob, `${c.title.replace(/[\\/:*?"<>|]/g, '_')}.${ext}`);
}

const DEMO_PLAYER = { timer: null, time: 0, rate: 1, playing: false, duration: 0 };

function renderLearnSidebar() {
  const list = [...courses].sort((a, b) => b.createdAt - a.createdAt);
  $('#learn-course-list').innerHTML = list.map(c => `
    <div class="learn-course-item ${c.id === currentCourseId ? 'active' : ''}" data-open-course="${c.id}">
      <div class="learn-thumb cover-${colorOf(c)}">${esc(c.subject.slice(0, 2))}</div>
      <div style="min-width:0"><strong>${esc(c.title)}</strong><span>${fmtTime(c.duration)} · 进度 ${c.progress || 0}%</span></div>
    </div>`).join('');
}

function openCourseForLearn(id) {
  const c = getCourse(id);
  if (!c) return;
  currentCourseId = id;
  quizAnswers[id] = quizAnswers[id] || {};
  if (currentVideoUrl) { URL.revokeObjectURL(currentVideoUrl); currentVideoUrl = null; }
  stopDemoPlayer();

  const video = $('#learn-video');
  const demo = $('#demo-player');
  $('#player-empty').classList.add('hidden');
  $('#learn-title').textContent = c.title;
  $('#learn-meta').textContent = `${c.subject} · ${c.grade} · ${fmtTime(c.duration)}${c.trimmed ? ' · 已自动去停顿' : ''}`;
  $('#demo-player-subject').textContent = `${c.subject} · ${c.grade}`;
  $('#demo-player-title').textContent = c.title;
  $('#demo-player-formula').textContent = `${c.subject} · ${c.grade}`;
  $('#demo-player-note').textContent = c.description || '示例课程以课件画面模拟播放';
  const dl = $('#btn-learn-download');
  dl.classList.toggle('hidden', !c.videoId);

  if (c.videoId) {
    getVideo(c.videoId).then(blob => {
      if (blob && currentCourseId === id) {
        currentVideoUrl = URL.createObjectURL(blob);
        video.src = currentVideoUrl;
        video.classList.remove('hidden');
        demo.classList.add('hidden');
      } else showDemoPlayer(c);
    }).catch(() => showDemoPlayer(c));
  } else showDemoPlayer(c);

  renderChapters(c); renderNotes(c); renderQuiz(c);
  syncProgress(c.progress || 0, 100);
  renderLearnSidebar();
}

function showDemoPlayer(c) {
  $('#learn-video').classList.add('hidden');
  $('#demo-player').classList.remove('hidden');
  DEMO_PLAYER.duration = c.duration || 600;
  DEMO_PLAYER.time = (c.progress || 0) / 100 * DEMO_PLAYER.duration;
  DEMO_PLAYER.rate = 1;
  $('#demo-player-rate').value = '1';
  updateDemoPlayerUI(c);
}
function updateDemoPlayerUI(c) {
  const d = DEMO_PLAYER.duration || 1;
  $('#demo-player-time').textContent = `${fmtTime(DEMO_PLAYER.time)} / ${fmtTime(d)}`;
  $('#demo-player-range').value = Math.round(DEMO_PLAYER.time / d * 100);
  $('#btn-demo-play').textContent = DEMO_PLAYER.playing ? '❚❚' : '▶';
  const ch = getChapterAt(c, DEMO_PLAYER.time);
  if (ch) $('#demo-player-title').textContent = ch.title;
}
function startDemoPlayer() {
  const c = getCourse(currentCourseId); if (!c) return;
  DEMO_PLAYER.playing = true;
  clearInterval(DEMO_PLAYER.timer);
  DEMO_PLAYER.timer = setInterval(() => {
    DEMO_PLAYER.time += DEMO_PLAYER.rate;
    if (DEMO_PLAYER.time >= DEMO_PLAYER.duration) { DEMO_PLAYER.time = DEMO_PLAYER.duration; stopDemoPlayer(); }
    updateDemoPlayerUI(c);
    syncProgress(DEMO_PLAYER.time, DEMO_PLAYER.duration);
  }, 1000);
  updateDemoPlayerUI(c);
}
function stopDemoPlayer() {
  DEMO_PLAYER.playing = false;
  clearInterval(DEMO_PLAYER.timer); DEMO_PLAYER.timer = null;
  if ($('#btn-demo-play')) $('#btn-demo-play').textContent = '▶';
}
function getChapterAt(course, time) {
  const list = course.chapters || [];
  if (!list.length) return null;
  let found = list[0];
  for (const ch of list) if (time >= ch.time) found = ch;
  return found;
}
let lastProgressSave = 0;
function syncProgress(time, duration) {
  if (!duration || duration <= 0) return;
  const pct = Math.min(100, Math.round(time / duration * 100));
  $('#learn-progress-fill').style.width = pct + '%';
  $('#learn-progress-text').textContent = pct + '%';
  const c = getCourse(currentCourseId);
  if (c) {
    $$('.chapter-btn').forEach(b => b.classList.toggle('active', Number(b.dataset.time) === (getChapterAt(c, time) || {}).time));
    if (Date.now() - lastProgressSave > 1500 || pct === 100) {
      c.progress = Math.max(c.progress || 0, pct);
      lastProgressSave = Date.now(); saveCourses();
    }
  }
}
function seekTo(seconds) {
  const c = getCourse(currentCourseId); if (!c) return;
  if (!$('#learn-video').classList.contains('hidden')) {
    $('#learn-video').currentTime = seconds;
    $('#learn-video').play().catch(() => {});
  } else {
    DEMO_PLAYER.time = Math.max(0, Math.min(DEMO_PLAYER.duration, seconds));
    updateDemoPlayerUI(c); syncProgress(DEMO_PLAYER.time, DEMO_PLAYER.duration);
  }
}
function currentLearnTime() {
  if (!$('#learn-video').classList.contains('hidden')) return $('#learn-video').currentTime || 0;
  return DEMO_PLAYER.time || 0;
}
function renderChapters(c) {
  $('#learn-chapters').innerHTML = (c.chapters || []).map(ch => `
    <button class="chapter-btn" data-seek="${ch.time}">${fmtTime(ch.time)} · ${esc(ch.title)}</button>`).join('') || '<span style="font-size:12px;color:var(--text-3)">暂无章节</span>';
}
function renderNotes(c) {
  const notes = c.notes || [];
  $('#notes-count').textContent = notes.length;
  $('#note-list').innerHTML = notes.length ? notes.map(n => `
    <div class="note-item">
      <span class="note-time" data-seek="${n.time}">${fmtTime(n.time)}</span>
      <span class="note-text">${esc(n.text)}</span>
      <button class="note-del" data-del-note="${n.id}" title="删除">✕</button>
    </div>`).join('') : '<p style="color:var(--text-3);font-size:12.5px;margin:0">还没有笔记，听课时随时记下重点吧</p>';
}
function addNote() {
  const c = getCourse(currentCourseId);
  const input = $('#note-input');
  const text = input.value.trim();
  if (!c || !text) return;
  c.notes = c.notes || [];
  c.notes.push({ id: uid(), time: Math.floor(currentLearnTime()), text });
  c.notes.sort((a, b) => a.time - b.time);
  saveCourses(); input.value = ''; renderNotes(c);
  toast('笔记已添加', 'success');
}
function renderQuiz(c) {
  const quiz = c.quiz || [];
  const ans = quizAnswers[c.id] || {};
  $('#quiz-count').textContent = quiz.length;
  if (!quiz.length) {
    $('#quiz-area').innerHTML = '<p style="color:var(--text-3);font-size:12.5px;margin:0">这节课程还没有随堂测验。</p>';
    return;
  }
  const answered = Object.keys(ans).length;
  let html = '';
  if (c.quizScore != null) html += `<div class="quiz-score"><span>最近一次测验得分：${c.quizScore} 分</span><button class="link-btn" data-reset-quiz="${c.id}">重新作答</button></div>`;
  html += quiz.map((q, qi) => {
    const picked = ans[q.id];
    const submitted = picked != null && c.quizScore != null;
    return `<div class="quiz-q"><h4>${qi + 1}. ${esc(q.question)}</h4>
      ${q.options.map((opt, oi) => {
        let cls = '';
        if (picked === oi) cls = submitted ? (oi === q.answer ? 'correct' : 'wrong') : 'selected';
        else if (submitted && oi === q.answer) cls = 'correct';
        return `<label class="quiz-opt ${cls}"><input type="radio" name="quiz_${esc(q.id)}" data-quiz-q="${esc(q.id)}" data-quiz-o="${oi}" ${picked === oi ? 'checked' : ''}/> ${esc(opt)}</label>`;
      }).join('')}
      ${submitted ? `<div class="quiz-explain">解析：${esc(q.explain || '请结合课程讲解理解。')}</div>` : ''}
    </div>`;
  }).join('');
  html += `<div style="display:flex;justify-content:flex-end;gap:8px">
    ${answered > 0 ? '<button class="btn btn-outline btn-sm" id="btn-clear-quiz">清除选择</button>' : ''}
    <button class="btn btn-primary btn-sm" id="btn-submit-quiz">提交测验（已答 ${answered}/${quiz.length}）</button>
  </div>`;
  $('#quiz-area').innerHTML = html;
}
function submitQuiz() {
  const c = getCourse(currentCourseId);
  if (!c || !(c.quiz || []).length) return;
  const ans = quizAnswers[c.id] || {};
  const correct = c.quiz.filter(q => ans[q.id] === q.answer).length;
  c.quizScore = Math.round(correct / c.quiz.length * 100);
  saveCourses(); renderQuiz(c);
  toast(`测验完成：答对 ${correct}/${c.quiz.length} 题，得分 ${c.quizScore}`, c.quizScore >= 60 ? 'success' : 'error');
}

/* ============================================================
   课程编辑弹窗
   ============================================================ */
function openEditModal(id) {
  const c = getCourse(id); if (!c) return;
  editingCourseId = id;
  $('#modal-title').textContent = '编辑课程';
  $('#edit-title').value = c.title;
  $('#edit-subject').value = c.subject;
  $('#edit-grade').value = c.grade;
  $('#edit-desc').value = c.description || '';
  $('#edit-color').value = colorOf(c);
  $('#edit-status').value = c.status;
  $('#modal-mask').classList.remove('hidden');
}
function closeEditModal() { $('#modal-mask').classList.add('hidden'); editingCourseId = null; }
function submitEditModal(e) {
  e.preventDefault();
  const c = getCourse(editingCourseId); if (!c) return;
  c.title = $('#edit-title').value.trim() || c.title;
  c.subject = $('#edit-subject').value;
  c.grade = $('#edit-grade').value;
  c.description = $('#edit-desc').value.trim();
  c.color = $('#edit-color').value;
  c.status = $('#edit-status').value;
  saveCourses(); closeEditModal();
  renderCourses(); renderDashboard(); renderLearnSidebar();
  if (currentCourseId === c.id) openCourseForLearn(c.id);
  toast('课程信息已更新', 'success');
}
async function deleteEditingCourse() {
  const c = getCourse(editingCourseId); if (!c) return;
  if (!confirm(`确定删除课程「${c.title}」吗？相关视频与笔记也会一并删除。`)) return;
  await deleteVideo(c.videoId);
  courses = courses.filter(x => x.id !== c.id);
  saveCourses();
  if (currentCourseId === c.id) {
    currentCourseId = null;
    $('#learn-video').removeAttribute('src');
    $('#learn-video').classList.add('hidden');
    $('#demo-player').classList.add('hidden');
    $('#player-empty').classList.remove('hidden');
    $('#btn-learn-download').classList.add('hidden');
    renderChapters({}); renderNotes({}); renderQuiz({});
  }
  closeEditModal(); renderCourses(); renderDashboard(); renderLearnSidebar();
  toast('课程已删除');
}

/* ============================================================
   事件绑定与初始化
   ============================================================ */
function fillSelects() {
  ['result-subject', 'edit-subject', 'filter-subject'].forEach(id => {
    $('#' + id).innerHTML = (id === 'filter-subject' ? '<option value="">全部学科</option>' : '') + SUBJECTS.map(s => `<option value="${s}">${s}</option>`).join('');
  });
  ['result-grade', 'edit-grade'].forEach(id => {
    $('#' + id).innerHTML = GRADES.map(g => `<option value="${g}">${g}</option>`).join('');
  });
}

function bindEvents() {
  $$('.nav-item').forEach(b => b.addEventListener('click', () => switchView(b.dataset.view)));
  $('#btn-menu').addEventListener('click', () => $('#sidebar').classList.toggle('open'));
  $('#btn-quick-upload').addEventListener('click', () => switchView('compose'));
  document.addEventListener('click', (e) => {
    const goto = e.target.closest('[data-goto]');
    if (goto) { switchView(goto.dataset.goto); return; }
    const open = e.target.closest('[data-open-course]');
    if (open) { openCourseForLearn(open.dataset.openCourse); switchView('learn'); return; }
    const edit = e.target.closest('[data-edit-course]');
    if (edit) { openEditModal(edit.dataset.editCourse); return; }
    const dl = e.target.closest('[data-download-course]');
    if (dl) { downloadCourseVideo(dl.dataset.downloadCourse); return; }
    const tl = e.target.closest('.tl-block[data-cut-id]');
    if (tl && tl.dataset.cutId) { toggleCut(tl.dataset.cutId); return; }
    const seek = e.target.closest('[data-seek]');
    if (seek) { seekTo(Number(seek.dataset.seek)); return; }
    const delNote = e.target.closest('[data-del-note]');
    if (delNote) {
      const c = getCourse(currentCourseId);
      if (c) { c.notes = (c.notes || []).filter(n => n.id !== delNote.dataset.delNote); saveCourses(); renderNotes(c); }
      return;
    }
    const resetQuiz = e.target.closest('[data-reset-quiz]');
    if (resetQuiz) {
      const c = getCourse(resetQuiz.dataset.resetQuiz);
      if (c) { c.quizScore = null; quizAnswers[c.id] = {}; saveCourses(); renderQuiz(c); }
      return;
    }
    if (e.target.id === 'btn-reset-slides') {
      checkNativeComposer().then(ok => ok ? nativeChooseSlides().catch(err => toast('选择课件失败：' + err.message, 'error')) : $('#file-slides').click());
      return;
    }
    if (e.target.id === 'btn-reset-teacher') {
      checkNativeComposer().then(ok => ok ? nativeChooseTeacher().catch(err => toast('选择老师视频失败：' + err.message, 'error')) : $('#file-teacher').click());
      return;
    }
  });

  // Compose: slides + teacher avatar
  function bindDrop(el, inputSel) {
    ['dragenter', 'dragover'].forEach(ev => el.addEventListener(ev, (e) => { e.preventDefault(); el.classList.add('dragover'); }));
    ['dragleave', 'drop'].forEach(ev => el.addEventListener(ev, (e) => { e.preventDefault(); el.classList.remove('dragover'); }));
    el.addEventListener('drop', (e) => {
      const fs = e.dataTransfer && e.dataTransfer.files;
      if (fs && fs.length) inputSel === '#file-slides' ? setSlidesFiles(fs) : setTeacherFile(fs[0]);
    });
  }
  bindDrop($('#drop-slides'), '#file-slides');
  bindDrop($('#drop-teacher'), '#file-teacher');
  $('#btn-choose-slides').addEventListener('click', async () => {
    if (await checkNativeComposer()) {
      nativeChooseSlides().catch(e => toast('选择课件失败：' + e.message, 'error'));
    } else $('#file-slides').click();
  });
  $('#btn-choose-teacher').addEventListener('click', async () => {
    if (await checkNativeComposer()) {
      nativeChooseTeacher().catch(e => toast('选择老师视频失败：' + e.message, 'error'));
    } else $('#file-teacher').click();
  });
  $('#file-slides').addEventListener('change', (e) => { setSlidesFiles(e.target.files); e.target.value = ''; });
  $('#file-teacher').addEventListener('change', (e) => { if (e.target.files[0]) setTeacherFile(e.target.files[0]); e.target.value = ''; });
  $('#btn-analyze-compose').addEventListener('click', analyzeCompose);
  $('#btn-compose-reset').addEventListener('click', cleanupComposeMedia);
  $('#btn-compose-play').addEventListener('click', toggleComposePlay);
  $('#compose-preview-range').addEventListener('input', (e) => {
    if (!COMPOSE.teacherVideo) return;
    const t = Number(e.target.value) / 1000 * COMPOSE.teacherDuration;
    // 拖动中只更新时间文字并防抖 seek；画面等视频真正解码到目标帧后一次性刷新
    $('#compose-preview-time').textContent = `${fmtTime(t)} / ${fmtTime(COMPOSE.teacherDuration)}`;
    queueSeekCompose(t, 130);
  });
  $('#compose-preview-range').addEventListener('change', (e) => {
    if (!COMPOSE.teacherVideo) return;
    clearTimeout(seekDebounce);
    seekCompose(Number(e.target.value) / 1000 * COMPOSE.teacherDuration);
  });
  bindAvatarDrag();
  // 绿幕抠图与上半身取景
  $('#opt-chroma').addEventListener('change', (e) => {
    COMPOSE.chroma.enabled = e.target.checked;
    syncChromaUI();
    redrawComposePreview();
  });
  $('#opt-chroma-strength').addEventListener('input', (e) => {
    COMPOSE.chroma.strength = Number(e.target.value);
    syncChromaUI();
    redrawComposePreview();
  });
  $('#opt-chroma-soft').addEventListener('input', (e) => {
    COMPOSE.chroma.softness = Number(e.target.value);
    syncChromaUI();
    redrawComposePreview();
  });
  ['opt-avatar-crop', 'opt-avatar-bg'].forEach(id => {
    $('#' + id).addEventListener('change', (e) => {
      COMPOSE.chroma[id === 'opt-avatar-crop' ? 'crop' : 'bg'] = e.target.value;
      updateHeadTrimInfo();
      redrawComposePreview();
    });
  });
  // 头顶空白裁切：自动识别 / 手动微调 / 关闭
  const headSel = $('#opt-head-trim');
  if (headSel) headSel.addEventListener('change', (e) => {
    COMPOSE.chroma.headTrim = e.target.value;
    COMPOSE.chroma._probeFrame = null;
    updateHeadTrimInfo();
    redrawComposePreview();
  });
  const headRoom = $('#opt-head-room');
  if (headRoom) headRoom.addEventListener('input', (e) => {
    COMPOSE.chroma.headRoom = Number(e.target.value) / 100;
    const v = $('#head-room-val'); if (v) v.textContent = e.target.value + '%';
    updateHeadTrimInfo();
    redrawComposePreview();
  });
  const headManual = $('#opt-head-trim-manual');
  if (headManual) headManual.addEventListener('input', (e) => {
    COMPOSE.chroma.headTrimManual = Number(e.target.value) / 100;
    const v = $('#head-trim-manual-val'); if (v) v.textContent = e.target.value + '%';
    COMPOSE.chroma.headTrim = 'manual';
    if (headSel) headSel.value = 'manual';
    updateHeadTrimInfo();
    redrawComposePreview();
  });
  // 头顶上方的真实背景（墙面/壁画）：直接擦成透明，不受绿幕色度键限制
  const headBgClean = $('#opt-head-bg-clean');
  if (headBgClean) headBgClean.addEventListener('change', (e) => {
    COMPOSE.chroma.headBgClean = e.target.checked;
    updateHeadTrimInfo();
    redrawComposePreview();
  });
  const headClean = $('#opt-head-clean');
  if (headClean) headClean.addEventListener('input', (e) => {
    COMPOSE.chroma.headClean = Number(e.target.value) / 100;
    const v = $('#head-clean-val'); if (v) v.textContent = e.target.value + '%';
    updateHeadTrimInfo();
    redrawComposePreview();
  });
  const slideMaskChk = $('#opt-slide-mask');
  if (slideMaskChk) slideMaskChk.addEventListener('change', (e) => {
    COMPOSE.slideMask.enabled = e.target.checked;
    COMPOSE.slideMask._color = null;
    updateSlideMaskInfo();
    redrawComposePreview();
  });
  const maskAll = $('#btn-slide-mask-all');
  if (maskAll) maskAll.addEventListener('click', () => {
    const cur = activeSlideMask();
    const sm = COMPOSE.slideMask;
    COMPOSE.pagePlan.forEach((p, i) => {
      const idx = p.slideIndex != null ? p.slideIndex : i;
      sm.perPage[idx] = { ...cur };
    });
    sm._color = null;
    updateSlideMaskInfo();
    redrawComposePreview();
    toast(`已把遮挡框应用到全部 ${COMPOSE.pagePlan.length} 个课件片段`, 'success');
  });
  const maskReset = $('#btn-slide-mask-reset');
  if (maskReset) maskReset.addEventListener('click', () => {
    COMPOSE.slideMask.perPage = {};
    COMPOSE.slideMask._color = null;
    updateSlideMaskInfo();
    redrawComposePreview();
    toast('已恢复默认遮挡框，可重新逐片段调整', 'success');
  });
  $('#btn-chroma-pick').addEventListener('click', () => {
    const rgb = detectGreenScreen(COMPOSE.teacherVideo);
    if (rgb) {
      COMPOSE.chroma.keyRgb = rgb;
      COMPOSE.chroma.enabled = true;
      COMPOSE.chroma.headTopRatio = null; COMPOSE.chroma._probeFrame = null;
      COMPOSE.chroma.subjectBox = null; COMPOSE.chroma.wallRatio = 0;
      $('#opt-chroma').checked = true;
      syncChromaUI(); redrawComposePreview();
      toast(`已吸取当前帧绿幕色 rgb(${rgb.join(',')})`, 'success');
    } else toast('当前帧未检测到明显绿色，请拖动进度条到纯绿背景处再吸取', 'error');
  });
  $('#btn-chroma-auto').addEventListener('click', () => {
    const rgb = detectGreenScreen(COMPOSE.teacherVideo);
    if (rgb) {
      COMPOSE.chroma.keyRgb = rgb;
      COMPOSE.chroma.enabled = true;
      COMPOSE.chroma.headTopRatio = null; COMPOSE.chroma._probeFrame = null;
      COMPOSE.chroma.subjectBox = null; COMPOSE.chroma.wallRatio = 0;
      $('#opt-chroma').checked = true;
      syncChromaUI(); redrawComposePreview();
      toast(`已自动检测绿幕 rgb(${rgb.join(',')})`, 'success');
    } else toast('未检测到明显绿幕，可手动吸取或关闭抠图', 'error');
  });
  ['opt-avatar-size', 'opt-avatar-shape', 'opt-avatar-margin', 'opt-avatar-snap'].forEach(id => {
    $('#' + id).addEventListener('change', () => {
      if (id === 'opt-avatar-size') {
        COMPOSE.avatarSizePct = Number($('#opt-avatar-size').value);
        $$('option[data-custom="1"]', $('#opt-avatar-size')).forEach(o => o.remove());
      }
      if (COMPOSE.avatarPos) {
        const w = $('#compose-preview').width, h = $('#compose-preview').height;
        const [x, y] = getAvatarXY(w, h);
        COMPOSE.avatarPos = { x: x / w, y: y / h };
      }
      redrawComposePreview();
    });
  });
  $$('.pos-btn').forEach(b => b.addEventListener('click', () => setAvatarAnchor(b.dataset.avatarPos)));
  $('#page-plan').addEventListener('change', (e) => {
    const inp = e.target.closest('[data-plan-start]');
    if (!inp) return;
    const i = Number(inp.dataset.planStart);
    const val = Math.max(0, Math.min(COMPOSE.teacherDuration - 0.5, Number(inp.value) || 0));
    COMPOSE.pagePlan[i].start = val;
    if (i > 0) COMPOSE.pagePlan[i - 1].end = val;
    COMPOSE.pagePlan.sort((a, b) => a.start - b.start);
    COMPOSE.pagePlan.forEach((p, k) => { p.end = k + 1 < COMPOSE.pagePlan.length ? COMPOSE.pagePlan[k + 1].start : COMPOSE.teacherDuration; });
    renderPagePlan();
    drawCompositeFrame(COMPOSE.teacherVideo ? COMPOSE.teacherVideo.currentTime : 0, $('#compose-preview'));
  });
  $('#btn-compose-export').addEventListener('click', exportCompose);
  $('#btn-compose-to-trim').addEventListener('click', sendComposeToTrim);
  $('#btn-compose-goto-learn').addEventListener('click', () => {
    if (COMPOSE.resultCourseId) openCourseForLearn(COMPOSE.resultCourseId);
    switchView('learn');
  });

  // Upload / trim
  const dropzone = $('#dropzone');
  $('#btn-choose-video').addEventListener('click', () => $('#file-video').click());
  $('#file-video').addEventListener('change', (e) => {
    const f = e.target.files && e.target.files[0];
    if (f) handleVideoFile(f);
    e.target.value = '';
  });
  ['dragenter', 'dragover'].forEach(ev => dropzone.addEventListener(ev, (e) => { e.preventDefault(); dropzone.classList.add('dragover'); }));
  ['dragleave', 'drop'].forEach(ev => dropzone.addEventListener(ev, (e) => { e.preventDefault(); dropzone.classList.remove('dragover'); }));
  dropzone.addEventListener('drop', (e) => {
    const f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
    if (f) handleVideoFile(f);
  });
  $('#btn-change-video').addEventListener('click', () => $('#file-video').click());
  ['opt-sensitivity', 'opt-min-silence', 'opt-padding'].forEach(id => {
    $('#' + id).addEventListener('change', async () => {
      TRIM.sensitivity = $('#opt-sensitivity').value;
      TRIM.minSilence = Number($('#opt-min-silence').value);
      TRIM.padding = Number($('#opt-padding').value);
      if (TRIM.file && !TRIM.exporting) await analyzeSilence();
    });
  });
  $('#silence-list').addEventListener('change', (e) => {
    const item = e.target.closest('[data-cut-toggle]');
    if (item) toggleCut(item.dataset.cutToggle);
  });

  // Preview skip silences
  $('#source-video').addEventListener('timeupdate', (e) => {
    if (!$('#chk-preview-skip').checked || TRIM.exporting) return;
    const v = e.target;
    const cut = getActiveCuts().find(c => v.currentTime >= c.start && v.currentTime < c.end - 0.05);
    if (cut) v.currentTime = Math.min(cut.end, TRIM.duration - 0.05);
  });

  $('#btn-export').addEventListener('click', exportEditedVideo);
  $('#btn-export-cancel').addEventListener('click', () => { TRIM.cancel = true; });
  $('#btn-save-meta').addEventListener('click', () => {
    const c = getCourse(TRIM.resultCourseId); if (!c) return;
    c.title = $('#result-course-title').value.trim() || c.title;
    c.subject = $('#result-subject').value;
    c.grade = $('#result-grade').value;
    c.color = COLORS[Math.abs(SUBJECTS.indexOf(c.subject)) % COLORS.length] || 'teal';
    saveCourses(); renderCourses(); renderDashboard(); renderLearnSidebar();
    toast('课程信息已更新', 'success');
  });
  $('#btn-goto-learn').addEventListener('click', () => {
    if (TRIM.resultCourseId) openCourseForLearn(TRIM.resultCourseId);
    switchView('learn');
  });

  // Courses
  $('#course-search').addEventListener('input', renderCourses);
  $('#filter-subject').addEventListener('change', renderCourses);

  // Learn
  const video = $('#learn-video');
  video.addEventListener('timeupdate', () => syncProgress(video.currentTime, video.duration || video.currentTime || 1));
  video.addEventListener('ended', () => syncProgress(video.duration || 1, video.duration || 1));
  video.addEventListener('loadedmetadata', () => {
    const c = getCourse(currentCourseId);
    if (c && c.progress > 0 && c.progress < 98 && isFinite(video.duration)) video.currentTime = video.duration * c.progress / 100;
  });
  $('#btn-learn-download').addEventListener('click', () => { if (currentCourseId) downloadCourseVideo(currentCourseId); });
  $('#btn-demo-play').addEventListener('click', () => DEMO_PLAYER.playing ? stopDemoPlayer() : startDemoPlayer());
  $('#demo-player-range').addEventListener('input', (e) => {
    const c = getCourse(currentCourseId); if (!c) return;
    DEMO_PLAYER.time = Number(e.target.value) / 100 * DEMO_PLAYER.duration;
    updateDemoPlayerUI(c); syncProgress(DEMO_PLAYER.time, DEMO_PLAYER.duration);
  });
  $('#demo-player-rate').addEventListener('change', (e) => { DEMO_PLAYER.rate = Number(e.target.value); });
  $('#note-form').addEventListener('submit', (e) => { e.preventDefault(); addNote(); });
  $('#btn-add-note-quick').addEventListener('click', () => {
    $$('.tab').forEach(t => t.classList.toggle('active', t.dataset.tab === 'notes'));
    $$('.tab-panel').forEach(p => p.classList.remove('active'));
    $('#tab-notes').classList.add('active'); $('#note-input').focus();
  });
  $('#btn-edit-learn-course').addEventListener('click', () => { if (currentCourseId) openEditModal(currentCourseId); });
  $$('.tab').forEach(t => t.addEventListener('click', () => {
    $$('.tab').forEach(x => x.classList.toggle('active', x === t));
    $$('.tab-panel').forEach(p => p.classList.remove('active'));
    $('#tab-' + t.dataset.tab).classList.add('active');
  }));
  $('#quiz-area').addEventListener('change', (e) => {
    const q = e.target.closest('[data-quiz-q]');
    if (!q || !currentCourseId) return;
    quizAnswers[currentCourseId] = quizAnswers[currentCourseId] || {};
    quizAnswers[currentCourseId][q.dataset.quizQ] = Number(q.dataset.quizO);
    const c = getCourse(currentCourseId);
    if (c) { c.quizScore = null; saveCourses(); renderQuiz(c); }
  });
  $('#quiz-area').addEventListener('click', (e) => {
    if (e.target.id === 'btn-submit-quiz') submitQuiz();
    if (e.target.id === 'btn-clear-quiz' && currentCourseId) {
      quizAnswers[currentCourseId] = {};
      const c = getCourse(currentCourseId); c.quizScore = null; saveCourses(); renderQuiz(c);
    }
  });

  // Modal & reset
  $('#btn-modal-close').addEventListener('click', closeEditModal);
  $('#btn-modal-cancel').addEventListener('click', closeEditModal);
  $('#modal-mask').addEventListener('click', (e) => { if (e.target === $('#modal-mask')) closeEditModal(); });
  $('#modal-form').addEventListener('submit', submitEditModal);
  $('#btn-modal-delete').addEventListener('click', deleteEditingCourse);
  $('#btn-reset-data').addEventListener('click', async () => {
    if (!confirm('确定重置为初始示例课程吗？你上传剪辑的课程与视频会被清除。')) return;
    for (const c of courses) await deleteVideo(c.videoId);
    courses = sampleCourses(); saveCourses();
    renderDashboard(); renderCourses(); renderLearnSidebar();
    if (currentCourseId) openCourseForLearn(currentCourseId);
    toast('已恢复示例数据', 'success');
  });

  // 在线升级 OTA
  bindOTA();
}

function bindOTA() {
  const ota = window.OTA;
  const ver = ota ? ota.currentVersion : '1.3.0';
  const setVer = (v) => {
    $('#ota-version').textContent = 'v' + v;
    $('#ota-modal-ver').textContent = 'v' + v;
  };
  setVer(ver);
  if (!ota) { $('#ota-status').textContent = '升级模块未加载'; return; }
  const configured = ota.manifestUrl();
  $('#ota-url-input').value = configured;
  $('#ota-status').textContent = configured ? '已连接升级源，可检查新版本' : '未配置线上升级源，点「升级地址」设置';

  const openModal = () => { $('#ota-url-input').value = ota.manifestUrl(); $('#ota-modal-mask').classList.remove('hidden'); };
  const closeModal = () => $('#ota-modal-mask').classList.add('hidden');
  $('#btn-ota-config').addEventListener('click', openModal);
  $('#btn-ota-modal-close').addEventListener('click', closeModal);
  $('#ota-modal-mask').addEventListener('click', (e) => { if (e.target === $('#ota-modal-mask')) closeModal(); });
  $('#btn-ota-modal-save').addEventListener('click', async () => {
    const url = $('#ota-url-input').value.trim();
    ota.setManifestUrl(url);
    closeModal();
    $('#ota-status').textContent = url ? '已保存升级源，正在检查…' : '已清除升级源';
    if (url) await doOtaCheck();
  });

  async function doOtaCheck() {
    const btn = $('#btn-ota-check');
    btn.disabled = true; btn.textContent = '检查中…';
    try {
      const res = await ota.checkUpdate();
      if (!res.ok) {
        $('#ota-status').textContent = res.reason || '未配置升级源';
        toast(res.reason || '尚未配置线上升级地址', '');
        return;
      }
      if (!res.hasUpdate) {
        $('#ota-status').textContent = `当前已是最新版本 v${res.current}`;
        toast('当前已是最新版本', 'success');
        return;
      }
      if (res.tooOld) toast('当前版本低于最低支持版本，建议先安装完整安装包', 'error');
      const info = res.info;
      // 按「版本号 + 更新日志」规范展示 changelog（建议 4）
      const changes = Array.isArray(info.changelog) ? info.changelog.slice(0, 6) : [];
      const logHtml = changes.length ? `<div class="ota-changelog">${changes.map(x => `
        <div class="ota-changelog-item"><strong>v${esc(x.version || '')}</strong><span>${esc(x.date || '')}</span>
        <ul>${(Array.isArray(x.items) ? x.items : [x.notes || '']).filter(Boolean).map(i => `<li>${esc(i)}</li>`).join('')}</ul></div>`).join('')}</div>` : '';
      const box = document.createElement('div');
      box.className = 'ota-update-box';
      box.innerHTML = `<strong>发现新版本 v${esc(info.version)}</strong><p>${esc(info.notes || '功能优化与问题修复')}</p>${logHtml}<div style="margin-top:8px;display:flex;gap:8px;align-items:center"><button class="btn btn-primary btn-sm" id="btn-ota-apply">立即升级并重启</button><button class="link-btn" id="btn-ota-later">稍后</button></div>`;
      const card = $('#ota-card');
      const old = $('#ota-update-box'); if (old) old.remove();
      box.id = 'ota-update-box';
      card.appendChild(box);
      $('#ota-status').textContent = `可升级至 v${info.version}`;
      $('#btn-ota-later').addEventListener('click', () => box.remove());
      $('#btn-ota-apply').addEventListener('click', async () => {
        const applyBtn = $('#btn-ota-apply');
        applyBtn.disabled = true; applyBtn.textContent = '下载中…';
        try {
          const bundle = await ota.downloadAndApply(info, (done, total) => {
            applyBtn.textContent = `下载中 ${done}/${total}`;
          });
          toast('升级包已就绪，正在重启应用…', 'success');
          setTimeout(() => ota.applyBundle(bundle), 200);
        } catch (e) {
          applyBtn.disabled = false; applyBtn.textContent = '立即升级并重启';
          toast('升级失败：' + e.message, 'error');
        }
      });
      toast(`发现新版本 v${info.version}`, 'success');
    } catch (e) {
      $('#ota-status').textContent = '检查更新失败：' + e.message;
      toast('检查更新失败：' + e.message, 'error');
    } finally {
      btn.disabled = false; btn.textContent = '检查更新';
    }
  }
  $('#btn-ota-check').addEventListener('click', doOtaCheck);
}

/* ============================================================
   数据备份与多端同步（建议 3）
   用零依赖 TAR 容器把「课程元数据 + 视频 Blob + 设置」打成一个备份文件，
   可本地导出/导入，也可通过云端服务的 /api/backup/:key 跨设备同步。
   ============================================================ */
const LS_SYNC = 'microclass_sync_cfg';

function tarPack(items) {
  const blocks = [];
  const header = (name, size) => {
    const b = new Uint8Array(512);
    const w = (off, str, len) => { for (let i = 0; i < len; i++) b[off + i] = i < str.length ? str.charCodeAt(i) & 0xff : 0; };
    w(0, name, 100); w(100, '0000644\0', 8); w(108, '0000000\0', 8); w(116, '0000000\0', 8);
    w(124, size.toString(8).padStart(11, '0') + '\0', 12);
    w(136, Math.floor(Date.now() / 1000).toString(8).padStart(11, '0') + '\0', 12);
    w(148, '        ', 8); b[156] = 48; // typeflag '0'
    w(257, 'ustar\0', 6); w(263, '00', 2);
    let sum = 0; for (let i = 0; i < 512; i++) sum += b[i];
    w(148, sum.toString(8).padStart(6, '0') + '\0 ', 8);
    return b;
  };
  for (const it of items) {
    const bytes = it.bytes;
    blocks.push(header(it.name, bytes.length), bytes);
    const pad = (512 - (bytes.length % 512)) % 512;
    if (pad) blocks.push(new Uint8Array(pad));
  }
  blocks.push(new Uint8Array(1024));
  return new Blob(blocks, { type: 'application/octet-stream' });
}
function tarUnpack(buf) {
  const out = [];
  let off = 0;
  while (off + 512 <= buf.length) {
    const h = buf.subarray(off, off + 512); off += 512;
    let name = '';
    for (let i = 0; i < 100 && h[i]; i++) name += String.fromCharCode(h[i]);
    if (!name) break;
    let sizeStr = '';
    for (let i = 124; i < 136 && h[i]; i++) sizeStr += String.fromCharCode(h[i]);
    const size = parseInt(sizeStr.trim(), 8) || 0;
    if (off + size > buf.length) throw new Error('备份文件已损坏（数据被截断）');
    out.push({ name, bytes: buf.slice(off, off + size) });
    off += Math.ceil(size / 512) * 512;
  }
  return out;
}
const textBytes = (s) => new TextEncoder().encode(s);
const bytesText = (b) => new TextDecoder().decode(b);

function collectSettings() {
  const s = {};
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k && k.startsWith('microclass_') && k !== LS_KEY) s[k] = localStorage.getItem(k);
    }
  } catch (e) {}
  return s;
}
function restoreSettings(s) {
  if (!s) return;
  try { Object.keys(s).forEach(k => { if (k.startsWith('microclass_') && k !== LS_KEY) localStorage.setItem(k, s[k]); }); } catch (e) {}
}
async function putVideoRaw(id, blob) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(DB_STORE, 'readwrite');
    tx.objectStore(DB_STORE).put(blob, id);
    tx.oncomplete = resolve; tx.onerror = () => reject(tx.error);
  });
}
async function buildBackup() {
  const items = [];
  const mf = {
    format: 'microclass-backup', version: 1, createdAt: Date.now(),
    appVersion: window.OTA ? window.OTA.currentVersion : '1.4.0',
    courses, settings: collectSettings(), videos: []
  };
  for (const c of courses) {
    if (!c.videoId) continue;
    try {
      const blob = await getVideo(c.videoId);
      if (!blob) continue;
      const bytes = new Uint8Array(await blob.arrayBuffer());
      const file = `media/${String(c.videoId).replace(/[^\w-]/g, '_')}.bin`;
      items.push({ name: file, bytes });
      mf.videos.push({ id: c.videoId, file, type: blob.type || 'video/webm', size: bytes.length });
    } catch (e) { console.warn('备份视频失败', c.videoId, e); }
  }
  items.unshift({ name: 'manifest.json', bytes: textBytes(JSON.stringify(mf)) });
  return { blob: tarPack(items), manifest: mf };
}
async function restoreBackup(blob, mode = 'merge') {
  const items = tarUnpack(new Uint8Array(await blob.arrayBuffer()));
  const mf = items.find(x => x.name === 'manifest.json');
  if (!mf) throw new Error('不是有效的微课工坊备份文件');
  const data = JSON.parse(bytesText(mf.bytes));
  if (data.format !== 'microclass-backup' || !Array.isArray(data.courses)) throw new Error('备份格式不兼容');
  for (const v of (data.videos || [])) {
    const it = items.find(x => x.name === v.file);
    if (it) await putVideoRaw(v.id, new Blob([it.bytes], { type: v.type || 'video/webm' }));
  }
  if (mode === 'replace') {
    courses = data.courses;
  } else {
    const map = new Map(courses.map(c => [c.id, c]));
    data.courses.forEach(c => map.set(c.id, c));
    courses = Array.from(map.values()).sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  }
  saveCourses();
  restoreSettings(data.settings);
  renderDashboard(); renderCourses(); renderLearnSidebar();
  return { courses: data.courses.length, videos: (data.videos || []).length };
}

function syncCfg() {
  try { return JSON.parse(localStorage.getItem(LS_SYNC) || '{}') || {}; } catch (e) { return {}; }
}
function syncBase() { return String(syncCfg().url || '').trim().replace(/\/+$/, ''); }
function syncKey() { return String(syncCfg().key || 'default').replace(/[^\w-]/g, '_').slice(0, 64) || 'default'; }
function syncHeaders() { const t = syncCfg().token; return t ? { 'X-Token': t } : {}; }

async function cloudPush() {
  const base = syncBase();
  if (!base) throw new Error('请先在「云服务设置」中填写服务地址');
  const { blob, manifest } = await buildBackup();
  const r = await fetch(`${base}/api/backup/${syncKey()}`, { method: 'PUT', headers: syncHeaders(), body: blob });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.ok) throw new Error(j.error || ('上传失败 HTTP ' + r.status));
  return { size: j.size, courses: manifest.courses.length, videos: manifest.videos.length };
}
async function cloudPull() {
  const base = syncBase();
  if (!base) throw new Error('请先在「云服务设置」中填写服务地址');
  const r = await fetch(`${base}/api/backup/${syncKey()}`, { headers: syncHeaders() });
  if (r.status === 404) throw new Error('云端还没有备份，请先上传');
  if (!r.ok) throw new Error('下载失败 HTTP ' + r.status);
  return restoreBackup(await r.blob(), 'merge');
}

function bindDataTools() {
  const status = $('#backup-status');
  const setStatus = (s) => { if (status) status.textContent = s; };
  const cfg = syncCfg();
  setStatus(cfg.url ? '已连接云端，可跨设备同步课程与视频' : '课程与视频存于本机，可导出备份或连接云端');

  const openCloud = () => {
    const c = syncCfg();
    $('#cloud-url-input').value = c.url || '';
    $('#cloud-token-input').value = c.token || '';
    $('#cloud-key-input').value = c.key || 'default';
    $('#cloud-on').checked = localStorage.getItem(LS_CLOUD_ON) === '1';
    const a = asrConfig();
    $('#asr-url-input').value = a.url || '';
    $('#asr-key-input').value = a.key || '';
    $('#asr-model-input').value = a.model || '';
    $('#cloud-modal-mask').classList.remove('hidden');
  };
  const closeCloud = () => $('#cloud-modal-mask').classList.add('hidden');
  $('#btn-cloud-config').addEventListener('click', openCloud);
  $('#btn-cloud-modal-close').addEventListener('click', closeCloud);
  $('#cloud-modal-mask').addEventListener('click', (e) => { if (e.target === $('#cloud-modal-mask')) closeCloud(); });
  $('#btn-cloud-test').addEventListener('click', async () => {
    const base = $('#cloud-url-input').value.trim().replace(/\/+$/, '');
    if (!base) { toast('请先填写服务地址', 'error'); return; }
    try {
      const h = await fetch(base + '/api/health', { cache: 'no-store' }).then(r => r.json());
      toast(`连接成功：${h.service || '云端服务'}（ffmpeg ${(h.ffmpeg || '').slice(0, 22)}）`, 'success');
    } catch (e) { toast('连接失败：' + e.message, 'error'); }
  });
  $('#btn-cloud-modal-save').addEventListener('click', () => {
    const c = {
      url: $('#cloud-url-input').value.trim().replace(/\/+$/, ''),
      token: $('#cloud-token-input').value.trim(),
      key: $('#cloud-key-input').value.trim() || 'default'
    };
    try { localStorage.setItem(LS_SYNC, JSON.stringify(c)); } catch (e) {}
    try { c.url ? localStorage.setItem(LS_CLOUD_URL, c.url) : localStorage.removeItem(LS_CLOUD_URL); } catch (e) {}
    try { $('#cloud-on').checked ? localStorage.setItem(LS_CLOUD_ON, '1') : localStorage.removeItem(LS_CLOUD_ON); } catch (e) {}
    try {
      localStorage.setItem(LS_ASR, JSON.stringify({
        url: ($('#asr-url-input').value || '').trim().replace(/\/+$/, ''),
        key: ($('#asr-key-input').value || '').trim(),
        model: ($('#asr-model-input').value || '').trim()
      }));
    } catch (e) {}
    const on = $('#cloud-on').checked;
    setStatus(c.url ? `已连接云端${on ? '，云端秒级合成已开启' : ''}` : '课程与视频存于本机，可导出备份或连接云端');
    closeCloud();
    toast(on && c.url ? '云端秒级合成已开启' : '云服务设置已保存', 'success');
  });

  $('#btn-backup-export').addEventListener('click', async () => {
    try {
      setStatus('正在打包课程与视频…');
      const { blob, manifest } = await buildBackup();
      await downloadBlob(blob, `微课工坊-备份-${fmtDate(Date.now())}.mcbackup`);
      setStatus(`已导出 ${manifest.courses.length} 门课程、${manifest.videos.length} 个视频`);
      toast('备份已导出', 'success');
    } catch (e) { toast('导出备份失败：' + e.message, 'error'); setStatus('导出失败'); }
  });
  $('#btn-backup-import').addEventListener('click', () => $('#file-backup-import').click());
  $('#file-backup-import').addEventListener('change', async (e) => {
    const f = e.target.files && e.target.files[0];
    e.target.value = '';
    if (!f) return;
    try {
      setStatus('正在恢复备份…');
      const r = await restoreBackup(f, 'merge');
      setStatus(`已恢复 ${r.courses} 门课程、${r.videos} 个视频`);
      toast('备份已恢复（同 ID 课程以备份为准）', 'success');
    } catch (err) { toast('恢复失败：' + err.message, 'error'); setStatus('恢复失败'); }
  });
  $('#btn-cloud-push').addEventListener('click', async () => {
    try {
      setStatus('正在上传备份到云端…');
      const r = await cloudPush();
      setStatus(`已上传 ${r.courses} 门课程、${r.videos} 个视频（${Math.round(r.size / 1048576 * 10) / 10} MB）`);
      toast('已同步到云端', 'success');
    } catch (e) { toast('云端上传失败：' + e.message, 'error'); setStatus('上传失败'); }
  });
  $('#btn-cloud-pull').addEventListener('click', async () => {
    try {
      setStatus('正在从云端恢复…');
      const r = await cloudPull();
      setStatus(`已从云端恢复 ${r.courses} 门课程、${r.videos} 个视频`);
      toast('已从云端同步课程', 'success');
    } catch (e) { toast('云端下载失败：' + e.message, 'error'); setStatus('下载失败'); }
  });
}

/* ============================================================
   投屏到大屏（DLNA / UPnP）
   设备发现、成片托管、SOAP 播放控制都在云端服务里完成，
   Windows EXE 与安卓 WebView 只需普通 HTTP 请求，无需原生插件。
   ============================================================ */
const CAST = { devices: [], selected: null, url: null, title: '', source: 'compose', timer: null, busy: false };

function castStatus(s) { const el = $('#cast-status'); if (el) el.textContent = s; }
function castProgress(s) { const el = $('#cast-progress'); if (el) el.textContent = s; }
function castApi(p) { return syncBase() + p; }
async function castJson(path, options) {
  const base = syncBase();
  if (!base) throw new Error('请先在「数据与备份 → 云服务设置」填写服务地址（如 http://电脑IP:8787），并确认服务已启动');
  const r = await fetch(base + path, options);
  const j = await r.json().catch(() => null);
  if (!r.ok || !j || j.ok === false) throw new Error((j && j.error) || ('服务返回 HTTP ' + r.status));
  return j;
}
function renderCastDevices() {
  const box = $('#cast-device-list');
  if (!box) return;
  if (!CAST.devices.length) {
    box.innerHTML = '<p class="cast-empty">未发现投屏设备。请确认电视/投影与运行服务的电脑在同一 WiFi，并开启设备的「多屏互动 / DLNA / 投屏接收」后点「刷新设备」。</p>';
    return;
  }
  box.innerHTML = CAST.devices.map(d => `
    <div class="cast-device ${CAST.selected === d.id ? 'active' : ''}" data-cast-device="${esc(d.id)}">
      <span class="cast-device-icon">▣</span>
      <span><span class="cast-device-name">${esc(d.name || '投屏设备')}</span>
        <span class="cast-device-sub"> · ${esc(d.ip || '')}${d.manufacturer ? ' · ' + esc(d.manufacturer) : ''}</span></span>
    </div>`).join('');
  $$('.cast-device', box).forEach(el => el.addEventListener('click', () => {
    CAST.selected = el.dataset.castDevice;
    renderCastDevices();
    const d = CAST.devices.find(x => x.id === CAST.selected);
    castStatus(`已选择「${(d && d.name) || '设备'}」，点「推送并播放」开始投屏`);
  }));
}
async function castRefresh() {
  const btn = $('#btn-cast-refresh');
  if (btn) { btn.disabled = true; btn.textContent = '搜索中…'; }
  try {
    castStatus('正在搜索同一 WiFi 下的投屏设备…');
    const j = await castJson('/api/cast/devices?refresh=1');
    CAST.devices = j.devices || [];
    if (CAST.selected && !CAST.devices.some(d => d.id === CAST.selected)) CAST.selected = null;
    if (!CAST.selected && CAST.devices.length) CAST.selected = CAST.devices[0].id;
    renderCastDevices();
    castStatus(CAST.devices.length ? `发现 ${CAST.devices.length} 台投屏设备` : (j.hint || '未发现投屏设备'));
  } catch (e) {
    renderCastDevices();
    castStatus('搜索失败：' + e.message);
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = '刷新设备'; }
  }
}
async function castCurrent() {
  if (CAST.source === 'compose' && COMPOSE.resultBlob) {
    return { blob: COMPOSE.resultBlob, title: ($('#compose-result-title') && $('#compose-result-title').textContent) || '课件+头像微课' };
  }
  const c = getCourse(currentCourseId);
  if (!c || !c.videoId) throw new Error('请先合成微课，或在课程库里选择一门课程');
  const blob = await getVideo(c.videoId);
  if (!blob) throw new Error('该课程没有可投屏的视频');
  return { blob, title: c.title || '微课工坊' };
}
async function castUpload() {
  const item = await castCurrent();
  const ext = (item.blob.type || '').includes('mp4') ? 'mp4' : 'webm';
  const name = (item.title || '微课').replace(/[\\/:*?"<>|]/g, '_').slice(0, 48) + '.' + ext;
  castStatus('正在把成片放到局域网，供大屏拉取…');
  const j = await castJson('/api/cast/media?name=' + encodeURIComponent(name), {
    method: 'POST', headers: { 'Content-Type': ext === 'mp4' ? 'video/mp4' : 'video/webm' }, body: item.blob
  });
  CAST.url = j.url; CAST.title = item.title;
  return j;
}
async function castControl(action, extra = {}) {
  if (!CAST.selected) throw new Error('请先选择一台投屏设备');
  return castJson('/api/cast/control', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ deviceId: CAST.selected, action, ...extra })
  });
}
function castStopPoll() { if (CAST.timer) { clearInterval(CAST.timer); CAST.timer = null; } }
async function castPollOnce() {
  try {
    const j = await castControl('status');
    const r = j.result || {};
    if (r.state) castProgress(`大屏状态：${r.state === 'PLAYING' ? '播放中' : r.state} · ${r.relTime || '00:00:00'} / ${r.trackDuration || '--:--:--'}`);
    else castProgress('已推送到大屏');
  } catch (e) { castProgress('进度获取失败：' + e.message); }
}
function castStartPoll() {
  castStopPoll();
  CAST.timer = setInterval(() => { if (!$('#cast-modal-mask').classList.contains('hidden')) castPollOnce(); }, 4000);
  setTimeout(castPollOnce, 1200);
}
async function castPlay() {
  if (CAST.busy) return;
  CAST.busy = true;
  const btn = $('#btn-cast-play');
  if (btn) { btn.disabled = true; btn.textContent = '推送中…'; }
  try {
    const j = await castUpload();
    castStatus('正在通知大屏播放…');
    await castControl('play', { url: j.url, title: CAST.title });
    castStatus('已推送到大屏，正在播放');
    castProgress('播放中');
    castStartPoll();
    toast('已投屏到大屏', 'success');
  } catch (e) {
    castStatus('投屏失败：' + e.message);
    toast('投屏失败：' + e.message, 'error');
  } finally {
    CAST.busy = false;
    if (btn) { btn.disabled = false; btn.textContent = '推送并播放'; }
  }
}
async function castAction(action, extra) {
  try {
    await castControl(action, extra);
    const label = { pause: '已暂停', stop: '已停止', seek: '已跳转' }[action] || '操作完成';
    castStatus(label);
    if (action === 'stop') { castStopPoll(); castProgress(''); }
    else if (action === 'seek') castPollOnce();
  } catch (e) { toast('操作失败：' + e.message, 'error'); castStatus('操作失败：' + e.message); }
}
async function castSystemFallback() {
  try {
    const item = await castCurrent();
    const ext = (item.blob.type || '').includes('mp4') ? 'mp4' : 'webm';
    await downloadBlob(item.blob, `投屏-${(item.title || '微课').replace(/[\\/:*?"<>|]/g, '_')}.${ext}`);
    castStatus('已调起系统分享：安卓可选择投屏 App；Windows 也可按 Win+K 连接无线显示器后播放本地视频。');
  } catch (e) { toast('系统投屏失败：' + e.message, 'error'); }
}
function openCast(source) {
  CAST.source = source;
  $('#cast-modal-mask').classList.remove('hidden');
  castProgress('');
  castRefresh();
}
function bindCast() {
  $('#btn-compose-cast').addEventListener('click', () => openCast('compose'));
  $('#btn-learn-cast').addEventListener('click', () => openCast('learn'));
  $('#btn-cast-refresh').addEventListener('click', castRefresh);
  $('#btn-cast-play').addEventListener('click', castPlay);
  $('#btn-cast-pause').addEventListener('click', () => castAction('pause'));
  $('#btn-cast-stop').addEventListener('click', () => castAction('stop'));
  $('#btn-cast-seek').addEventListener('click', () => castAction('seek', { seconds: Number($('#cast-seek-sec').value) || 0 }));
  $('#btn-cast-system').addEventListener('click', castSystemFallback);
  const close = () => { $('#cast-modal-mask').classList.add('hidden'); castStopPoll(); };
  $('#btn-cast-close').addEventListener('click', close);
  $('#cast-modal-mask').addEventListener('click', (e) => { if (e.target === $('#cast-modal-mask')) close(); });
}

function init() {
  fillSelects();
  loadCourses();
  bindEvents();
  bindDataTools();
  bindCast();
  renderDashboard();
  renderCourses();
  renderLearnSidebar();
  // 所有页面视频按真实宽高比自适应（含竖屏素材），捕获阶段监听以覆盖动态赋 src 的视频
  document.addEventListener('loadedmetadata', (e) => {
    if (e.target && e.target.tagName === 'VIDEO') adaptVideoAspect(e.target);
  }, true);
  renderNotes({}); renderQuiz({}); renderChapters({});
  syncChromaUI();
  if ('serviceWorker' in navigator && location.protocol !== 'file:') {
    navigator.serviceWorker.register('sw.js').catch(() => {});
  }
  // 原生环境启动时即做一次引擎自检并读取上次崩溃日志（弹窗展示真实堆栈）
  setTimeout(() => checkNativeComposer(), 300);
}
init();

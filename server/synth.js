/* ============================================================
   微课工坊 · 云端合成服务（零依赖，Node 18+ / ffmpeg 4.x+）
   ------------------------------------------------------------
   建议 1：把逐帧浏览器合成搬到后端 ffmpeg，导出接近「秒级」，
           前端只负责上传与预览。
   建议 2：服务端 chromakey 抠绿幕（比 CPU 色度键画质/速度更好），
           前端 WebGL 抠图作为实时预览的加速路径。
   建议 3：附带轻量云备份接口（登录令牌 + 备份文件云端存储）。
   建议 4：顺带把 dist-ota/ 挂成 /ota/，可直接作为在线升级源。

   启动： node server/synth.js            （默认 8787）
          MICROCLASS_TOKEN=xxx MICROCLASS_PORT=8787 node server/synth.js
   ============================================================ */
'use strict';
const http = require('http');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { spawn } = require('child_process');
const crypto = require('crypto');
const { CastService } = require('./cast');

const ROOT = __dirname;
const PROJECT = path.resolve(ROOT, '..');
const DATA = path.join(ROOT, 'data');
const JOBS = path.join(DATA, 'jobs');
const BACKUPS = path.join(DATA, 'backups');
const DOWNLOADS = path.join(DATA, 'downloads');
const OTA_DIR = path.join(PROJECT, 'dist-ota');
const PORT = Number(process.env.MICROCLASS_PORT || 8787);
const HOST = process.env.MICROCLASS_HOST || '0.0.0.0';
const TOKEN = process.env.MICROCLASS_TOKEN || '';
const MAX_BODY = 768 * 1024 * 1024; // 单个请求上限 768MB
const SERVICE_VERSION = '1.0.0';

for (const d of [DATA, JOBS, BACKUPS, DOWNLOADS]) fs.mkdirSync(d, { recursive: true });
const cast = new CastService(DATA, PORT);

const jobs = new Map();
const downloads = new Map();   // 安卓 WebView 下载兜底：id -> {file, name, size, created}
const uid = () => Date.now().toString(36) + '_' + crypto.randomBytes(4).toString('hex');

function cors(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Token');
  res.setHeader('Access-Control-Expose-Headers', 'Content-Disposition');
}
function json(res, code, obj) {
  cors(res);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) { reject(new Error('上传内容过大（上限 768MB）')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

/* ---------- multipart/form-data 解析（二进制安全） ---------- */
function parseMultipart(buf, contentType) {
  const m = /boundary=(?:"([^"]+)"|([^;\s]+))/.exec(contentType || '');
  if (!m) throw new Error('请求不是 multipart/form-data');
  const boundary = Buffer.from('--' + (m[1] || m[2]));
  const parts = [];
  let pos = buf.indexOf(boundary);
  while (pos !== -1) {
    const start = pos + boundary.length;
    if (buf.slice(start, start + 2).toString() === '--') break;
    const headerEnd = buf.indexOf('\r\n\r\n', start);
    if (headerEnd === -1) break;
    const rawHeaders = buf.slice(start + 2, headerEnd).toString(); // 跳过 \r\n
    let next = buf.indexOf(boundary, headerEnd + 4);
    if (next === -1) next = buf.length;
    let dataEnd = next - 2; // 去掉分隔前的 \r\n
    if (dataEnd < headerEnd + 4) dataEnd = headerEnd + 4;
    const data = buf.slice(headerEnd + 4, dataEnd);
    const cd = /content-disposition:\s*form-data;([^\r\n]*)/i.exec(rawHeaders);
    const nameM = cd && /\bname="([^"]*)"/.exec(cd[1]);
    const fileM = cd && /\bfilename="([^"]*)"/.exec(cd[1]);
    const ct = /content-type:\s*([^\r\n]*)/i.exec(rawHeaders);
    parts.push({
      name: nameM ? nameM[1] : '',
      filename: fileM ? fileM[1] : '',
      type: ct ? ct[1].trim() : '',
      data
    });
    pos = next;
  }
  return parts;
}

const extOf = (p) => (path.extname(p) || '').toLowerCase();
function safeName(s, fallback) {
  const base = String(s || '').replace(/[^\w.\-\u4e00-\u9fa5]/g, '_').slice(-90);
  return base || fallback;
}
function run(cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], ...opts });
    let out = '', err = '';
    p.stdout.on('data', (d) => {
      out += d.toString();
      if (opts.onProgress) opts.onProgress(d.toString());
    });
    p.stderr.on('data', (d) => { err += d.toString(); });
    p.on('error', reject);
    p.on('close', (code) => code === 0 ? resolve({ out, err }) : reject(new Error(`${cmd} 退出码 ${code}: ${err.slice(-900)}`)));
  });
}
function probe(file) {
  return run('ffprobe', ['-v', 'error', '-show_entries', 'format=duration:stream=codec_type,width,height', '-of', 'json', file])
    .then(({ out }) => {
      const j = JSON.parse(out || '{}');
      const v = (j.streams || []).find(s => s.codec_type === 'video') || {};
      return { duration: Number(j.format && j.format.duration) || 0, width: v.width || 1280, height: v.height || 720 };
    }).catch(() => ({ duration: 0, width: 1280, height: 720 }));
}
const hasAudio = (file) => run('ffprobe', ['-v', 'error', '-select_streams', 'a', '-show_entries', 'stream=index', '-of', 'csv=p=0', file])
  .then(({ out }) => out.trim().length > 0).catch(() => false);

/* ---------- 画质档位（本机/云端/前端统一映射） ---------- */
function qualityParams(q) {
  if (q === 'ultra') return { preset: 'medium', crf: '14' };
  if (q === 'high') return { preset: 'fast', crf: '17' };
  return { preset: 'veryfast', crf: '20' };
}

/* ---------- 音频响度归一化（EBU R128，目标 -16 LUFS，兼顾语音清晰度与防削波） ---------- */
function loudnessFilter(opts) {
  // 默认开启；显式 loudnorm=false 时关闭
  if (opts.loudnorm === false) return '';
  const target = Math.max(-24, Math.min(-12, Number(opts.loudnormTarget) || -16));
  return `loudnorm=I=${target}:TP=-1.5:LRA=11:linear=true`;
}

/* ---------- Whisper 兼容云端语音识别（ASR） ---------- */
// 支持 OpenAI /v1/audio/transcriptions 协议：OpenAI、硅基流动 SenseVoice/Whisper、
// Groq、OneAPI、本地 faster-whisper/whisper.cpp 服务均可，只需填地址与密钥。
const ASR_ENV_URL = (process.env.MICROCLASS_ASR_URL || '').trim();
const ASR_ENV_KEY = (process.env.MICROCLASS_ASR_KEY || '').trim();
const ASR_ENV_MODEL = (process.env.MICROCLASS_ASR_MODEL || 'whisper-1').trim();

function asrConfig(opts = {}) {
  const a = opts.asr || {};
  const url = String(a.url || ASR_ENV_URL).trim().replace(/\/+$/, '');
  const key = String(a.key || ASR_ENV_KEY).trim();
  const model = String(a.model || ASR_ENV_MODEL || 'whisper-1').trim();
  let endpoint = url;
  if (endpoint && !/transcriptions?$/i.test(endpoint)) {
    endpoint = /\/v1$/i.test(endpoint) ? endpoint + '/audio/transcriptions' : endpoint + '/v1/audio/transcriptions';
  }
  return { url: endpoint, key, model, language: a.language || 'zh' };
}

function asrReady(opts = {}) { return !!asrConfig(opts).url; }

// 从老师视频抽 16kHz 单声道 mp3（Whisper 标准输入，11 分钟约 5MB）
async function extractAsrAudio(video, dir, start = 0, dur = 0) {
  const dst = path.join(dir, `asr_${Math.round(start)}.mp3`);
  const args = ['-hide_banner', '-y'];
  if (start > 0) args.push('-ss', start.toFixed(3));
  args.push('-i', video, '-vn', '-ac', '1', '-ar', '16000', '-c:a', 'libmp3lame', '-b:a', '64k');
  if (dur > 0) args.push('-t', dur.toFixed(3));
  args.push(dst);
  await run('ffmpeg', args);
  return dst;
}

// 用 OpenAI Whisper 兼容接口识别一个音频片段，返回 [{start,end,text}]
async function transcribeChunk(mp3, cfg, timeOffset = 0) {
  const data = await fsp.readFile(mp3);
  const form = new FormData();
  form.append('file', new Blob([data], { type: 'audio/mpeg' }), 'chunk.mp3');
  form.append('model', cfg.model || 'whisper-1');
  form.append('response_format', 'verbose_json');
  if (cfg.language) form.append('language', cfg.language);
  const headers = cfg.key ? { Authorization: 'Bearer ' + cfg.key } : {};
  const resp = await fetch(cfg.url, { method: 'POST', headers, body: form, signal: AbortSignal.timeout(600000) });
  const txt = await resp.text();
  if (!resp.ok) throw new Error(`ASR HTTP ${resp.status}: ${txt.slice(0, 220)}`);
  let j;
  try { j = JSON.parse(txt); } catch (e) { throw new Error('ASR 返回不是 JSON'); }
  const segs = Array.isArray(j.segments) ? j.segments : [];
  const out = [];
  if (segs.length) {
    for (const s of segs) {
      const text = String(s.text || '').trim();
      const st = (Number(s.start) || 0) + timeOffset;
      const en = (Number(s.end) || (Number(s.start) || 0) + 2) + timeOffset;
      if (text && en > st) out.push({ start: st, end: en, text });
    }
  } else if (String(j.text || '').trim()) {
    // 部分服务（如 SenseVoice）只返回整段文本：按字数均匀铺到时长上，仍可用
    const full = String(j.text).trim();
    const p = await probe(mp3);
    const dur = p.duration || 1;
    const pieces = full.split(/(?<=[。！？!?；;，,])/).map(s => s.trim()).filter(Boolean);
    const unit = dur / Math.max(1, pieces.length);
    pieces.forEach((t, i) => out.push({ start: i * unit, end: (i + 1) * unit, text: t }));
  }
  return out;
}

const srtTime = (sec) => {
  const s = Math.max(0, Number(sec) || 0);
  const h = Math.floor(s / 3600), m = Math.floor(s % 3600 / 60), r = s % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${r.toFixed(2).padStart(5, '0')}`;
};
const assTime = (sec) => {
  const s = Math.max(0, Number(sec) || 0);
  const h = Math.floor(s / 3600), m = Math.floor(s % 3600 / 60), r = s % 60;
  return `${h}:${String(m).padStart(2, '0')}:${r.toFixed(2).padStart(5, '0')}`;
};
const assEscape = (s) => String(s || '').replace(/\\/g, '\\\\').replace(/\{/g, '\\{').replace(/\}/g, '\\}').replace(/\r?\n/g, '\\N');

// 生成 ASS 字幕文件（底部居中、白字黑描边，字号随画面高度缩放）
function writeAss(segments, file, W, H) {
  const font = 'WenQuanYi Micro Hei';
  const size = Math.max(20, Math.round(H * 0.052));
  const marginV = Math.max(12, Math.round(H * 0.045));
  const marginL = Math.max(20, Math.round(W * 0.05));
  const lines = [
    '[Script Info]', 'ScriptType: v4.00+', `PlayResX: ${W}`, `PlayResY: ${H}`,
    'WrapStyle: 2', 'ScaledBorderAndShadow: yes', '',
    '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
    `Style: Default,${font},${size},&H00FFFFFF,&H000000FF,&H00000000,&H64000000,0,0,0,0,100,100,0,0,1,2,1,2,${marginL},${marginL},${marginV},1`,
    '', '[Events]',
    'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text'
  ];
  for (const s of segments) {
    const en = Math.max(s.start + 0.4, s.end);
    lines.push(`Dialogue: 0,${assTime(s.start)},${assTime(en)},Default,,0,0,0,,${assEscape(s.text)}`);
  }
  return fsp.writeFile(file, lines.join('\n') + '\n', 'utf8');
}

// 完整识别流程：抽音频 -> 超长分段识别 -> 合并时间戳 -> 写 ASS
async function generateSubtitles(teacher, dir, opts, W, H, job) {
  const cfg = asrConfig(opts);
  if (!cfg.url) return { applied: false, reason: '未配置语音识别服务地址', segments: [] };
  const info = await probe(teacher);
  const dur = info.duration || 0;
  if (!dur || !await hasAudio(teacher)) return { applied: false, reason: '老师视频没有音轨，无法识别字幕', segments: [] };
  const CHUNK = 600; // 10 分钟一段，避免超过 25MB 上限与请求超时
  const count = Math.max(1, Math.ceil(dur / CHUNK));
  let segments = [];
  for (let i = 0; i < count; i++) {
    const start = i * CHUNK;
    const len = Math.min(CHUNK, dur - start);
    if (len < 0.5) break;
    job.stage = `语音识别生成字幕（${i + 1}/${count}）…`;
    job.log.push(job.stage);
    const mp3 = await extractAsrAudio(teacher, dir, start, len);
    const part = await transcribeChunk(mp3, cfg, start);
    segments.push(...part);
    await fsp.rm(mp3, { force: true }).catch(() => {});
  }
  segments = segments.filter(s => s.text).sort((a, b) => a.start - b.start);
  if (!segments.length) return { applied: false, reason: '语音识别未返回文字，请检查服务地址、密钥与模型', segments: [] };
  const ass = path.join(dir, 'subs.ass');
  await writeAss(segments, ass, W, H);
  return { applied: true, ass, segments, reason: '' };
}

/* ---------- 去停顿：silencedetect + concat 精剪 ---------- */
// 按素材自身音量自适应静音阈值。固定 -38dB 对手机/远距离录音太严，
// 会把大量正常讲解判成静音（11 分钟素材被剪成 4 分钟的根因）。
async function autoNoiseDb(file, fallback = -42) {
  try {
    const { err } = await run('ffmpeg', ['-hide_banner', '-i', file, '-af', 'volumedetect', '-f', 'null', '-']);
    const m = /mean_volume:\s*(-?[\d.]+)\s*dB/.exec(err || '');
    if (!m) return fallback;
    const mean = Number(m[1]);
    // 阈值比整段平均音量再低 12dB，并夹在 -65..-22 之间，宁可少剪不可错剪。
    // 下限放到 -65 是为了覆盖手机远距离录音（平均音量可低至 -60dB）。
    return Math.max(-65, Math.min(-22, mean - 12));
  } catch (e) { return fallback; }
}
async function detectSilence(file, noiseDb, minDur, duration) {
  const { err } = await run('ffmpeg', ['-hide_banner', '-i', file, '-af', `silencedetect=noise=${noiseDb}dB:d=${minDur}`, '-f', 'null', '-']).catch(e => ({ err: String(e.message) }));
  const starts = [], ends = [];
  for (const line of (err || '').split('\n')) {
    let m = /silence_start:\s*([\d.]+)/.exec(line); if (m) starts.push(Number(m[1]));
    m = /silence_end:\s*([\d.]+)/.exec(line); if (m) ends.push(Number(m[1]));
  }
  const cuts = [];
  for (let i = 0; i < starts.length; i++) {
    const s = Math.max(0, starts[i] + 0.12);
    const e = i < ends.length ? Math.max(s, ends[i] - 0.12) : duration;
    if (e - s > 0.18) cuts.push([s, e]);
  }
  return cuts;
}
async function buildTrimmedTeacher(src, dir, opts, duration, job) {
  const empty = (reason) => {
    const info = { applied: false, original: duration, kept: duration, reason };
    if (job) { job.trimInfo = info; job.log.push('去停顿：' + reason); }
    return src;
  };
  if (!opts.trimSilence) return empty('未开启去停顿');
  // 前端不指定 noiseDb 时按素材音量自适应；显式传值仍可覆盖
  const noiseDb = (opts.noiseDb != null && isFinite(Number(opts.noiseDb)))
    ? Math.max(-60, Math.min(-20, Number(opts.noiseDb))) : await autoNoiseDb(src);
  const minDur = Math.max(0.5, Number(opts.minSilence) || 0.8);
  const maxTrimRatio = Math.min(0.5, Math.max(0.05, Number(opts.maxTrimRatio) || 0.25));
  const cuts = await detectSilence(src, noiseDb, minDur, duration);
  if (!cuts.length) return empty(`未检测到可裁剪停顿（阈值 ${noiseDb.toFixed(1)}dB）`);
  let last = 0; const keeps = [];
  for (const [s, e] of cuts) { if (s - last > 0.2) keeps.push([last, s]); last = e; }
  if (duration - last > 0.2) keeps.push([last, duration]);
  if (!keeps.length) return empty('没有可保留的画面');
  const kept = keeps.reduce((a, [s, e]) => a + (e - s), 0);
  // 安全阀：裁剪比例超上限就整体放弃去停顿，绝不把完整讲解砍掉大半。
  // 正常讲课的停顿一般不超过总时长 10%，超过 25% 基本可判定是阈值误判。
  if (kept < duration * (1 - maxTrimRatio)) {
    return empty(`拟剪掉 ${(duration - kept).toFixed(1)}s / ${duration.toFixed(1)}s，超过 ${Math.round(maxTrimRatio * 100)}% 上限，已保留完整讲解`);
  }
  const list = keeps.map(([s, e]) => `file '${src.replace(/'/g, "'\\''")}'\ninpoint ${s.toFixed(3)}\noutpoint ${e.toFixed(3)}`).join('\n');
  const listPath = path.join(dir, 'cuts.txt');
  await fsp.writeFile(listPath, list + '\n', 'utf8');
  const dst = path.join(dir, 'teacher_trim.mp4');
  await run('ffmpeg', ['-hide_banner', '-y', '-f', 'concat', '-safe', '0', '-i', listPath,
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart', dst]);
  const info = { applied: true, original: duration, kept, noiseDb, minSilence: minDur, cuts: cuts.length, maxTrimRatio };
  if (job) { job.trimInfo = info; job.log.push(`去停顿：${duration.toFixed(1)}s → ${kept.toFixed(1)}s（阈值 ${noiseDb.toFixed(1)}dB，${cuts.length} 段）`); }
  return dst;
}

/* ---------- 课件背景：按翻页计划生成图片序列 -> 背景视频 ---------- */
async function buildBackground(parts, pagePlan, dir, teacherDur, opts, onStage) {
  const slideParts = parts.filter(p => p.name === 'slide' && p.filename);
  if (!slideParts.length) throw new Error('缺少课件素材（slide 字段）');
  const isVideo = /^video\//.test(slideParts[0].type) || ['.mp4', '.mov', '.webm', '.mkv', '.m4v'].includes(extOf(slideParts[0].filename));
  const pages = [];
  const plan = (Array.isArray(pagePlan) && pagePlan.length) ? pagePlan : [{ slideIndex: 0, start: 0, end: teacherDur }];
  if (isVideo) {
    const vf = path.join(dir, 'slides' + (extOf(slideParts[0].filename) || '.mp4'));
    await fsp.writeFile(vf, slideParts[0].data);
    onStage('抽取课件页面…');
    for (let i = 0; i < plan.length; i++) {
      // 抽课件帧必须用课件自身时间轴（slideStart），不能拿老师时间轴 start 去抽
      const t = Math.max(0, Number(plan[i].slideStart != null ? plan[i].slideStart : plan[i].start) || 0);
      const img = path.join(dir, `page_${String(i).padStart(3, '0')}.jpg`);
      await run('ffmpeg', ['-hide_banner', '-y', '-ss', t.toFixed(3), '-i', vf, '-frames:v', '1', '-q:v', '2', img]).catch(() => {});
      if (fs.existsSync(img)) pages.push({ file: img, start: t, end: Number(plan[i].end) || teacherDur });
    }
  } else {
    // 统一尺寸后再 concat，避免不同分辨率图片导致 concat demuxer 报错
    const W = opts.width || 1280, H = opts.height || 720;
    for (let i = 0; i < slideParts.length; i++) {
      const p = slideParts[i];
      const src = path.join(dir, `slide_src_${String(i).padStart(3, '0')}${extOf(p.filename) || '.png'}`);
      await fsp.writeFile(src, p.data);
      const img = path.join(dir, `page_${String(i).padStart(3, '0')}.jpg`);
      await run('ffmpeg', ['-hide_banner', '-y', '-i', src, '-vf',
        `scale=${W}:${H}:force_original_aspect_ratio=decrease,pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2:color=white`,
        '-frames:v', '1', '-q:v', '2', img]);
      if (fs.existsSync(img)) pages.push({ file: img, index: i });
    }
  }
  if (!pages.length) throw new Error('课件素材无法解析');
  // 按翻页计划把页面排成时间线；图片模式按 slideIndex 对应
  const seq = plan.map((p, i) => {
    const f = isVideo ? (pages[i] && pages[i].file) : (pages[Math.min(Number(p.slideIndex) || 0, pages.length - 1)].file);
    const start = Math.max(0, Number(p.start) || 0);
    const end = Math.min(teacherDur, Number(p.end) || teacherDur);
    return { file: f, dur: Math.max(0.2, end - start) };
  }).filter(x => x.file);
  if (!seq.length) seq.push({ file: pages[0].file, dur: teacherDur || 5 });
  let concat = '';
  for (const s of seq) concat += `file '${s.file.replace(/'/g, "'\\''")}'\nduration ${s.dur.toFixed(3)}\n`;
  concat += `file '${seq[seq.length - 1].file.replace(/'/g, "'\\''")}'\n`; // concat 需要最后一帧重复
  const listPath = path.join(dir, 'slides.txt');
  await fsp.writeFile(listPath, concat, 'utf8');
  const W = opts.width || 1280, H = opts.height || 720;
  // 课件录屏自带的老师摄像头小窗：按前端框选的归一化矩形用课件底色盖住，
  // 否则成片里会与抠图头像叠加出两个老师。
  const even = (n) => Math.round(n / 2) * 2;
  const mask = opts.slideMask && Number(opts.slideMask.w) > 0 ? opts.slideMask : null;
  const maskHex = mask ? ('0x' + String(mask.color || '#ffffff').replace('#', '').replace(/[^0-9a-fA-F]/g, '').slice(0, 6).padEnd(6, 'F').toUpperCase()) : '';
  // 录屏里的老师人像在不同课件页位置不同：旧版全片固定一个 drawbox，翻页后就盖不住，
  // 成片又出现两个老师。改为每个片段一个 drawbox，用 enable=between(t,start,end) 按时间轴启用。
  const maskPages = mask && Array.isArray(mask.pages)
    ? mask.pages.filter(p => Number(p.w) > 0 && Number(p.h) > 0)
    : null;
  const hexOf = (c) => '0x' + String(c || '#ffffff').replace('#', '').replace(/[^0-9a-fA-F]/g, '').slice(0, 6).padEnd(6, 'F').toUpperCase();
  const oneBox = (p) => `,drawbox=x=${even(Number(p.x) * W)}:y=${even(Number(p.y) * H)}` +
    `:w=${even(Number(p.w) * W)}:h=${even(Number(p.h) * H)}:color=${hexOf(p.color || mask.color)}:t=fill`;
  let maskVf = '';
  if (maskPages && maskPages.length) {
    maskVf = maskPages.map(p => {
      const st = Math.max(0, Number(p.start) || 0);
      const en = Math.max(st + 0.01, Number(p.end) || st + 0.01);
      return oneBox(p) + `:enable='between(t,${st.toFixed(3)},${en.toFixed(3)})'`;
    }).join('');
  } else if (mask) {
    maskVf = oneBox(mask);
  }
  const bg = path.join(dir, 'bg.mp4');
  onStage('生成课件背景…' + (maskVf ? '（分段遮挡课件自带老师人像）' : ''));
  await run('ffmpeg', ['-hide_banner', '-y', '-f', 'concat', '-safe', '0', '-i', listPath,
    '-vf', `scale=${W}:${H}:force_original_aspect_ratio=decrease,pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2:color=white${maskVf},fps=25,format=yuv420p`,
    '-t', (seq.reduce((a, b) => a + b.dur, 0)).toFixed(3),
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-pix_fmt', 'yuv420p', bg]);
  return { bg, width: W, height: H };
}

/* ---------- 主合成 ---------- */
async function compose(job, parts, optionsText) {
  const dir = path.join(JOBS, job.id);
  await fsp.mkdir(dir, { recursive: true });
  let opts = {};
  try { opts = JSON.parse(optionsText || '{}'); } catch (e) { throw new Error('options 不是合法 JSON'); }
  const teacherPart = parts.find(p => p.name === 'teacher' && p.filename);
  if (!teacherPart) throw new Error('缺少老师视频（teacher 字段）');
  const teacherSrc = path.join(dir, 'teacher' + (extOf(teacherPart.filename) || '.mp4'));
  await fsp.writeFile(teacherSrc, teacherPart.data);
  const stage = (s) => { job.stage = s; job.log.push(s); };

  stage('分析素材…');
  const info = await probe(teacherSrc);
  const aud = await hasAudio(teacherSrc);
  job.duration = info.duration;
  stage('检测讲解停顿…');
  const teacher = await buildTrimmedTeacher(teacherSrc, dir, opts, info.duration, job);
  const teacherInfo = await probe(teacher);
  const total = teacherInfo.duration || info.duration || 5;
  job.total = total;

  stage('准备课件翻页…');
  const { bg, width, height } = await buildBackground(parts, opts.pagePlan, dir, total, opts, stage);

  // 头像：上半身取景 + 服务端 chromakey 抠绿幕
  const pct = Math.min(0.48, Math.max(0.1, Number(opts.avatarSizePct || 24) / 100));
  const size = Math.max(96, Math.round(width * pct / 2) * 2);
  const margin = Math.round(width * (Number(opts.avatarMargin || 0.028)));
  const ax = Math.max(0, Math.min(1, Number(opts.avatarX ?? 1 - pct - margin / width)));
  const ay = Math.max(0, Math.min(1, Number(opts.avatarY ?? 1 - pct - margin / height * (width / height))));
  const ox = Math.round(ax * width / 2) * 2;
  const oy = Math.round(ay * height / 2) * 2;
  const key = (opts.chromaKeyRgb || [0, 177, 64]).map(v => Math.max(0, Math.min(255, Math.round(v))));
  const hex = '0x' + key.map(v => v.toString(16).padStart(2, '0')).join('').toUpperCase();
  // ffmpeg chromakey 的 similarity 是 YUV 色度距离阈值：绿幕越浅（饱和度越低），
  // 越必须收紧阈值，否则肤色/浅色衣服会被误判成背景、白衬衫和脸啃出破洞。
  // 按检测到的绿幕饱和度自适应：纯绿 (0,177,64) ≈0.114（与旧值一致），
  // 浅青绿幕 (75,158,110) ≈0.065（实测抠净且人像完整）。
  const sat = Math.max(0, (key[1] - Math.max(key[0], key[2])) / 255);
  const base = 0.03 + sat * 0.20;
  const strengthFactor = 0.6 + (Number(opts.chromaStrength ?? 45) / 100) * 0.8;
  const similarity = Math.max(0.02, Math.min(0.18, base * strengthFactor)).toFixed(3);
  const blend = (0.008 + (Number(opts.chromaSoftness ?? 35) / 100) * 0.032).toFixed(3);
  const cropMode = opts.avatarCrop || 'upper';
  // 与前端 teacherCropRect、测试台 adaptiveCrop 完全一致的横竖屏自适应取景几何：
  // 围绕检测到的人像包围盒取景，横屏(偏左/偏右)/竖屏都能完整框住上半身，正方形不变形。
  const tW = teacherInfo.width || info.width || 1280;
  const tH = teacherInfo.height || info.height || 720;
  const topTrim = Math.max(0, Math.min(0.55, Number(opts.avatarTopTrim || 0)));
  const even = (n) => Math.round(n / 2) * 2;   // 坐标也取偶数，但不强行抬高 y
  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
  const sbox = opts.subjectBox && opts.subjectBox.w > 0 ? opts.subjectBox : null;
  const short = Math.min(tW, tH);
  const scx = sbox ? clamp(Number(sbox.cx), 0.12, 0.88) : 0.5;
  const subW = sbox ? sbox.w * tW : tW;
  const subH = sbox ? sbox.h * tH : tH * Math.max(0.25, 1 - topTrim);
  const subTop = sbox ? sbox.y * tH : tH * topTrim;
  let side;
  if (cropMode === 'head') side = Math.min(short, Math.max(subW * 1.05, subH * 0.42));
  else if (cropMode === 'full') side = Math.min(short, Math.max(subW, subH) * 1.08);
  else side = Math.min(short, Math.max(subW * 1.18, subH * 0.62));
  side = Math.max(short * 0.28, Math.min(short, side));
  let cw = side, ch = side;
  let cx = clamp(scx * tW - side / 2, 0, tW - side);
  let cy = cropMode === 'full'
    ? clamp((sbox ? subTop + subH / 2 : tH / 2) - side / 2, 0, tH - side)
    : (sbox ? clamp(subTop - side * 0.005, 0, tH - side) : clamp(topTrim * tH, 0, tH - side));
  const cropExpr = `${Math.max(2, even(cw))}:${Math.max(2, even(ch))}:${Math.max(0, even(cx))}:${Math.max(0, even(cy))}`;
  job.log.push(`头像取景：${cropMode}，裁掉头顶上方 ${(topTrim * 100).toFixed(1)}%，crop=${cropExpr}`);
  // 头顶上方的真实背景（墙面/壁画/黑板）不是绿幕，色度键抠不掉。
  // 前端把取景框顶部擦成透明；服务端用 crop+pad 透明顶做同样处理，保证成片与预览一致。
  // drawbox=color=0x00000000 在 rgba 上不会写 alpha，必须用 pad 的透明色填充。
  const headClean = Math.max(0, Math.min(0.35, Number(opts.avatarHeadClean || 0)));
  const cleanH = headClean > 0 ? Math.max(2, Math.round(size * headClean / 2) * 2) : 0;
  const cleanFilter = (opts.chromaEnabled !== false && cleanH >= 2 && cleanH < size)
    ? `,crop=iw:ih-${cleanH}:0:${cleanH},pad=iw:ih+${cleanH}:0:${cleanH}:color=0x00000000`
    : '';
  if (cleanFilter) job.log.push(`清理头顶上方真实背景：取景框顶部 ${(headClean * 100).toFixed(1)}%（${cleanH}px）`);
  const avFilter = `[1:v]crop=${cropExpr},scale=${size}:${size}` +
    // despill 压掉绿幕在头发/头顶周围的反光绿边，与前端去绿溢色保持一致
    (opts.chromaEnabled === false ? '' : `,format=rgba,chromakey=${hex}:${similarity}:${blend},despill=green:mix=0.7${cleanFilter},format=yuva420p`) +
    '[av]';
  const q = qualityParams(opts.quality);
  const ln = loudnessFilter(opts);
  // 音频响度归一化：只有老师视频有音轨时才插入滤镜链，避免无音轨素材报错
  const teacherHasAudio = await hasAudio(teacher);
  const audioBranch = (teacherHasAudio && ln) ? `;[1:a]${ln}[anorm]` : '';
  const audioMap = (teacherHasAudio && ln) ? '[anorm]' : '1:a?';
  if (ln) job.log.push(`音频响度归一化：${ln}（目标 -16 LUFS）`);
  job.log.push(`画质档位：${opts.quality || 'standard'}（libx264 -preset ${q.preset} -crf ${q.crf}）`);

  // 自动字幕：云端 Whisper 兼容 ASR 识别老师讲解 -> 烧录到成片底部
  let sub = { applied: false, reason: '未开启自动字幕' };
  if (opts.subtitles && opts.subtitles.enabled) {
    try {
      sub = await generateSubtitles(teacher, dir, opts, width, height, job);
    } catch (e) {
      sub = { applied: false, reason: '语音识别失败：' + String(e.message || e).slice(0, 180) };
      job.log.push('字幕识别降级：' + sub.reason);
    }
    job.subtitleInfo = { applied: sub.applied, lines: (sub.segments || []).length, reason: sub.reason };
  }
  // ASS 滤镜路径转义（ffmpeg filter 中 ':' 与 '\' 需转义）
  const filterPath = (p) => p.replace(/\\/g, '/').replace(/:/g, '\\:').replace(/'/g, "\\'");
  const subtitleVf = sub.applied ? `,ass=filename='${filterPath(sub.ass)}'` : '';
  if (sub.applied) job.log.push(`自动字幕：已烧录 ${sub.segments.length} 条`);

  const fc = `${avFilter};[0:v][av]overlay=x=${ox}:y=${oy}:shortest=1:eval=init,format=yuv420p${subtitleVf}[out]${audioBranch}`;
  const out = path.join(dir, 'result.mp4');
  stage('服务端抠图与画中画合成…');
  await run('ffmpeg', ['-hide_banner', '-y', '-i', bg, '-i', teacher,
    '-filter_complex', fc, '-map', '[out]', '-map', audioMap,
    '-c:v', 'libx264', '-preset', q.preset, '-crf', q.crf, '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart', '-shortest',
    '-progress', 'pipe:1', '-nostats', out], {
    onProgress: (chunk) => {
      const m = /out_time_ms=(\d+)/.exec(chunk);
      if (m && job.total) job.progress = Math.min(99, Math.round(Number(m[1]) / 1e6 / job.total * 100));
    }
  }).catch(async (e) => {
    // 某些 ffmpeg 版本 chromakey 与 yuva420p 组合失败：降级为不抠图的画中画
    job.log.push('抠图滤镜降级：' + e.message.slice(0, 160));
    const fc2 = `[1:v]crop=${cropExpr},scale=${size}:${size}[av];[0:v][av]overlay=x=${ox}:y=${oy}:shortest=1:eval=init,format=yuv420p${subtitleVf}[out]${audioBranch}`;
    await run('ffmpeg', ['-hide_banner', '-y', '-i', bg, '-i', teacher, '-filter_complex', fc2,
      '-map', '[out]', '-map', audioMap, '-c:v', 'libx264', '-preset', q.preset, '-crf', q.crf,
      '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart', '-shortest', out]);
  });
  if (!fs.existsSync(out) || fs.statSync(out).size < 1024) throw new Error('合成结果为空');
  job.progress = 100; job.stage = '完成'; job.result = out; job.status = 'done';
  // 清理中间大文件，只留结果
  for (const f of await fsp.readdir(dir)) {
    if (!['result.mp4', 'log.txt'].includes(f)) await fsp.rm(path.join(dir, f), { force: true, recursive: true }).catch(() => {});
  }
  await fsp.writeFile(path.join(dir, 'log.txt'), job.log.join('\n'), 'utf8').catch(() => {});
}

function cleanupJobs() {
  const now = Date.now();
  for (const [id, j] of jobs) {
    if (now - j.created > 3600e3) {
      fsp.rm(path.join(JOBS, id), { force: true, recursive: true }).catch(() => {});
      jobs.delete(id);
    }
  }
}
setInterval(cleanupJobs, 600e3).unref();
// 下载托管文件 2 小时后清理，避免占用磁盘
setInterval(() => {
  const now = Date.now();
  for (const [id, rec] of downloads) {
    if (now - rec.created < 2 * 3600e3) continue;
    downloads.delete(id);
    fsp.unlink(rec.file).catch(() => {});
  }
}, 600e3).unref();

/* ---------- 路由 ---------- */
const server = http.createServer(async (req, res) => {
  cors(res);
  if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
  const u = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const p = u.pathname;

  try {
    if (p === '/api/health' && req.method === 'GET') {
      let ffmpeg = 'unknown';
      try { ffmpeg = (await run('ffmpeg', ['-version'])).out.split('\n')[0]; } catch (e) {}
      return json(res, 200, { ok: true, service: '微课工坊云端合成服务', version: SERVICE_VERSION, ffmpeg,
        features: ['trim-silence', 'chromakey', 'picture-in-picture', 'page-plan', 'loudnorm', 'quality-tiers', 'auto-subtitles', 'cloud-backup', 'ota-source', 'dlna-cast', 'download-bridge'],
        asrConfigured: !!ASR_ENV_URL, asrModel: ASR_ENV_MODEL,
        tokenRequired: !!TOKEN, ota: p === '/api/health' ? '/ota/version.json' : '' });
    }

    if (p === '/api/compose' && req.method === 'POST') {
      const body = await readBody(req);
      const parts = parseMultipart(body, req.headers['content-type']);
      const optPart = parts.find(x => x.name === 'options' && !x.filename);
      const id = uid();
      const job = { id, status: 'running', progress: 0, stage: '排队中', total: 0, duration: 0, created: Date.now(), log: [], result: null, error: null };
      jobs.set(id, job);
      json(res, 200, { ok: true, jobId: id, status: '/api/jobs/' + id });
      compose(job, parts, optPart ? optPart.data.toString('utf8') : '{}').catch((e) => {
        job.status = 'error'; job.error = e.message; job.log.push('ERROR ' + e.message);
        console.error('[compose]', e.message);
      });
      return;
    }
    let m = /^\/api\/jobs\/([A-Za-z0-9_]+)$/.exec(p);
    if (m && req.method === 'GET') {
      const j = jobs.get(m[1]);
      if (!j) return json(res, 404, { ok: false, error: '作业不存在或已过期' });
      return json(res, 200, { ok: true, id: j.id, status: j.status, progress: j.progress, stage: j.stage,
        total: j.total, error: j.error, trimInfo: j.trimInfo || null, subtitleInfo: j.subtitleInfo || null,
        resultUrl: j.status === 'done' ? `/api/jobs/${j.id}/result` : null });
    }
    m = /^\/api\/jobs\/([A-Za-z0-9_]+)\/result$/.exec(p);
    if (m && req.method === 'GET') {
      const j = jobs.get(m[1]);
      if (!j || j.status !== 'done' || !j.result || !fs.existsSync(j.result)) return json(res, 404, { ok: false, error: '结果不存在' });
      cors(res);
      res.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': fs.statSync(j.result).size,
        'Content-Disposition': `attachment; filename="microclass-${j.id}.mp4"` });
      return fs.createReadStream(j.result).pipe(res);
    }

    /* 云备份：PUT 上传 / GET 下载，X-Token 鉴权 */
    m = /^\/api\/backup\/([A-Za-z0-9_\-]{1,64})$/.exec(p);
    if (m) {
      if (TOKEN && req.headers['x-token'] !== TOKEN) return json(res, 401, { ok: false, error: '访问令牌无效' });
      const file = path.join(BACKUPS, m[1] + '.mcbackup');
      if (req.method === 'PUT') {
        const body = await readBody(req);
        if (body.length < 16) return json(res, 400, { ok: false, error: '备份文件为空' });
        await fsp.writeFile(file, body);
        return json(res, 200, { ok: true, key: m[1], size: body.length, updatedAt: Date.now() });
      }
      if (req.method === 'GET') {
        if (!fs.existsSync(file)) return json(res, 404, { ok: false, error: '云端暂无备份' });
        const st = await fsp.stat(file);
        cors(res);
        res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': st.size,
          'X-Backup-Updated': String(st.mtimeMs) });
        return fs.createReadStream(file).pipe(res);
      }
      return json(res, 405, { ok: false, error: '不支持的方法' });
    }

    /* ---------- 投屏（DLNA/UPnP）：发现 / 托管 / 控制 ---------- */
    if (p === '/api/cast/devices' && req.method === 'GET') {
      const refresh = u.searchParams.get('refresh') !== '0';
      const list = refresh ? await cast.discover(3200) : cast.deviceList();
      return json(res, 200, { ok: true, devices: list, count: list.length,
        hint: list.length ? '' : '未发现投屏设备：请确认电视/投影与本机在同一 WiFi，并开启设备的 DLNA / 多屏互动 / 投屏接收功能' });
    }
    if (p === '/api/cast/media' && req.method === 'POST') {
      const name = (u.searchParams.get('name') || '微课.mp4').replace(/[^\w.\-\u4e00-\u9fa5]/g, '_');
      const body = await readBody(req);
      if (body.length < 1024) return json(res, 400, { ok: false, error: '视频内容为空' });
      const rec = await cast.saveMedia(body, name);
      return json(res, 200, { ok: true, id: rec.id, size: rec.size,
        url: cast.mediaUrl(req, rec.id), name });
    }
    if (p === '/api/cast/control' && req.method === 'POST') {
      const body = JSON.parse((await readBody(req)).toString('utf8') || '{}');
      const r = await cast.control(body.deviceId, body.action, body);
      return json(res, 200, { ok: true, action: body.action, result: r });
    }
    if (p.startsWith('/cast/') && (req.method === 'GET' || req.method === 'HEAD')) {
      if (!cast.serveMedia(req, res, p.slice(6))) return json(res, 404, { ok: false, error: '投屏视频不存在或已过期' });
      return;
    }

    /* 安卓 WebView 下载兜底：<a download> 对 blob 大文件常失效，
       先由 APP 把文件托管到局域网，再交给系统浏览器按链接下载。 */
    if (p === '/api/download' && req.method === 'POST') {
      const name = (u.searchParams.get('name') || 'download.bin')
        .replace(/[^\w.\-\u4e00-\u9fa5]/g, '_').slice(0, 80);
      const buf = await readBody(req);
      if (!buf.length) return json(res, 400, { ok: false, error: '文件内容为空' });
      const id = crypto.randomBytes(6).toString('hex');
      const file = path.join(DOWNLOADS, id);
      await fsp.writeFile(file, buf);
      downloads.set(id, { file, name, size: buf.length, created: Date.now() });
      return json(res, 200, { ok: true, id, size: buf.length,
        url: `${cast.baseUrl(req)}/dl/${id}?name=${encodeURIComponent(name)}` });
    }
    if (p.startsWith('/dl/') && (req.method === 'GET' || req.method === 'HEAD')) {
      const id = /^([a-f0-9]+)$/.exec(p.slice(4) || '');
      const rec = id ? downloads.get(id[1]) : null;
      if (!rec || !fs.existsSync(rec.file)) return json(res, 404, { ok: false, error: '文件不存在或已过期' });
      cors(res);
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': rec.size,
        'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(rec.name)}`,
        'Accept-Ranges': 'none', 'Cache-Control': 'no-store'
      });
      if (req.method === 'HEAD') return res.end();
      return fs.createReadStream(rec.file).pipe(res);
    }

    /* 在线升级源：把 dist-ota/ 挂到 /ota/ */
    if (p.startsWith('/ota/') && req.method === 'GET') {
      const rel = p.slice(5).replace(/\.\./g, '');
      const file = path.join(OTA_DIR, rel);
      if (!file.startsWith(OTA_DIR) || !fs.existsSync(file) || !fs.statSync(file).isFile()) return json(res, 404, { ok: false, error: '文件不存在' });
      const ct = /\.json$/.test(rel) ? 'application/json; charset=utf-8'
        : /\.css$/.test(rel) ? 'text/css; charset=utf-8'
          : /\.js$/.test(rel) ? 'application/javascript; charset=utf-8'
            : /\.html$/.test(rel) ? 'text/html; charset=utf-8' : 'application/octet-stream';
      cors(res);
      res.writeHead(200, { 'Content-Type': ct, 'Cache-Control': 'no-cache' });
      return fs.createReadStream(file).pipe(res);
    }

    if (p === '/' || p === '/index.html') {
      cors(res);
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(`<!doctype html><meta charset="utf-8"><title>微课工坊 · 云端服务</title>
<h2>微课工坊 · 云端合成服务 v${SERVICE_VERSION}</h2>
<p>接口：<code>/api/health</code> · <code>/api/compose</code> · <code>/api/jobs/:id</code> · <code>/api/backup/:key</code> · <code>/api/cast/*</code> · <code>/api/download</code></p>
<p>在线升级源：<code>http://${req.headers.host}/ota/version.json</code></p>
<p>在 APP 的「在线升级 → 升级地址」中填入上面的升级源地址；在「云服务设置」中填入 <code>http://${req.headers.host}</code>，即可使用云端秒级合成、多端同步与<b>投屏到大屏</b>。</p>`);
    }
    return json(res, 404, { ok: false, error: '未知接口 ' + p });
  } catch (e) {
    console.error('[http]', e);
    return json(res, 500, { ok: false, error: e.message });
  }
});

server.listen(PORT, HOST, () => {
  console.log(`微课工坊云端合成服务已启动： http://localhost:${PORT}`);
  console.log(`在线升级源： http://<本机IP>:${PORT}/ota/version.json`);
  console.log(`云备份令牌： ${TOKEN ? '已启用' : '未设置（MICROCLASS_TOKEN）'}`);
});

/**
 * 微课工坊 · 电脑端桌面测试台
 * 直接在电脑上跑与 APK 原生 ComposeEngine.java 完全一致的合成命令，
 * 绕开浏览器/模拟器限制，上传真实素材即可预览、调参、出片。
 * 零依赖，仅调用系统 ffmpeg / ffprobe。
 *
 * 启动：node tools/desktop-lab/server.js   （默认 http://127.0.0.1:8790）
 */
const http = require('http');
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const { spawn } = require('child_process');

const ROOT = __dirname;
const DATA = path.join(ROOT, 'data');
const dataFileOf = (name, def) => {
  const f = typeof name === 'string' ? path.basename(name) : def;
  const safe = /^[a-z0-9_-]+\.(mp4|mov|mkv|webm|avi)$/i.test(f) ? f : def;
  return path.join(DATA, safe);
};
const slideFileOf = opts => dataFileOf(opts.slideFile, 'upload_slide.mp4');
const teacherFileOf = opts => dataFileOf(opts.teacherFile, 'upload_teacher.mp4');
const PORT = Number(process.env.LAB_PORT || 8790);
const FFMPEG = process.env.LAB_FFMPEG || 'ffmpeg';
const FFPROBE = process.env.LAB_FFPROBE || 'ffprobe';
const JOBS = new Map();
const PIP_CACHE = new Map();
const SUBJECT_CACHE = new Map();
async function teacherDetect(file) {
  const st = fs.statSync(file);
  const key = file + '|' + st.mtimeMs + '|' + st.size;
  if (SUBJECT_CACHE.has(key)) return SUBJECT_CACHE.get(key);
  const green = await detectGreen(file);
  const subjectBox = green ? await detectSubjectBox(file, green.keyRgb, green.wallRatio) : null;
  const r = { green, subjectBox, wallRatio: green ? green.wallRatio : 0 };
  SUBJECT_CACHE.clear(); SUBJECT_CACHE.set(key, r);
  return r;
}
async function slidePipCached(file, duration) {
  const st = fs.statSync(file);
  const key = file + '|' + st.mtimeMs + '|' + st.size;
  if (PIP_CACHE.has(key)) return PIP_CACHE.get(key);
  const r = await detectSlidePip(file, duration);
  PIP_CACHE.clear(); PIP_CACHE.set(key, r);
  return r;
}

function mime(p) {
  const e = path.extname(p).toLowerCase();
  return ({ '.html': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8', '.mp4': 'video/mp4', '.png': 'image/png',
    '.jpg': 'image/jpeg', '.json': 'application/json; charset=utf-8' })[e] || 'application/octet-stream';
}
function json(res, code, obj) {
  const b = Buffer.from(JSON.stringify(obj));
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': b.length,
    'Cache-Control': 'no-store' });
  res.end(b);
}
function run(cmd, args) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    p.stdout.on('data', d => out += d.toString());
    p.stderr.on('data', d => err += d.toString());
    p.on('error', reject);
    p.on('close', c => c === 0 ? resolve({ out, err }) : reject(new Error((err || out).slice(-1200))));
  });
}
async function probe(file) {
  const { out } = await run(FFPROBE, ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', file]);
  const j = JSON.parse(out);
  const v = (j.streams || []).find(s => s.codec_type === 'video') || {};
  const a = (j.streams || []).find(s => s.codec_type === 'audio') || null;
  return {
    codec: v.codec_name || 'unknown', profile: v.profile || '', pix_fmt: v.pix_fmt || '',
    width: v.width || 0, height: v.height || 0, fps: v.r_frame_rate || '',
    duration: Number(j.format && j.format.duration) || 0,
    hasAudio: !!a, audioCodec: a ? a.codec_name : '',
    size: (j.format && Number(j.format.size)) || 0
  };
}
/** 抽一帧并按原始宽高比缩放到长边 maxSide，返回 {W,H,data} */
async function grabFrame(file, t, maxSide) {
  const meta = await probe(file);
  const side = Math.max(2, meta.width, meta.height);
  const scale = maxSide / side;
  const W = Math.max(2, Math.round(meta.width * scale / 2) * 2);
  const H = Math.max(2, Math.round(meta.height * scale / 2) * 2);
  const stdout = await new Promise((resolve, reject) => {
    const p = spawn(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-ss', String(t), '-i', file,
      '-frames:v', '1', '-vf', `scale=${W}:${H}`, '-pix_fmt', 'rgb24', '-f', 'rawvideo', 'pipe:1'],
      { stdio: ['ignore', 'pipe', 'pipe'] });
    const chunks = []; p.stdout.on('data', c => chunks.push(c));
    p.on('error', reject);
    p.on('close', c => c === 0 ? resolve(Buffer.concat(chunks)) : reject(new Error('抽帧失败')));
  });
  return { W, H, data: stdout };
}
/** 自动检测绿幕参考色与头顶壁画高度：按原比例抽帧（横竖屏通用），取左右边缘绿色像素中位数 */
async function detectGreen(file) {
  try {
    const { W, H, data: stdout } = await grabFrame(file, 2, 240);
    if (stdout.length < W * H * 3) return null;
    const px = (x, y) => { const o = (y * W + x) * 3; return [stdout[o], stdout[o + 1], stdout[o + 2]]; };
    const greens = [];
    for (let y = Math.round(H * 0.15); y < Math.round(H * 0.86); y++) {
      for (const x of listEdge(W)) {
        const [r, g, b] = px(x, y);
        if (g > Math.max(r, b) + 22 && g > 70) greens.push([r, g, b]);
      }
    }
    if (greens.length < 40) return null;
    const med = k => { const a = greens.map(p => p[k]).sort((x, y) => x - y); return a[Math.floor(a.length / 2)]; };
    const keyRgb = [med(0), med(1), med(2)];
    // 从顶部逐行扫描：第一行「绿色占比 < 20%」的连续区域视为头顶壁画/非绿背景，给出建议裁切比例
    let wallRows = 0;
    for (let y = 0; y < Math.round(H * 0.35); y++) {
      let greenCnt = 0;
      for (let x = 6; x < W - 6; x += 2) {
        const [r, g, b] = px(x, y);
        if (g > Math.max(r, b) + 22 && g > 70) greenCnt++;
      }
      if (greenCnt / ((W - 12) / 2) < 0.2) wallRows++;
      else break;
    }
    const wallRatio = wallRows / H;
    return { keyRgb, wallRatio: Number(wallRatio.toFixed(4)), samples: greens.length };
  } catch (e) { return null; }
}
function listEdge(W) {
  const a = [];
  for (let x = 4; x < Math.round(W * 0.18); x += 2) a.push(x);
  for (let x = Math.round(W * 0.82); x < W - 4; x += 2) a.push(x);
  return a;
}
/** 检测老师人像前景包围盒（横竖屏通用）：忽略顶部壁画行，取非绿前景的水平/垂直范围 */
async function detectSubjectBox(file, keyRgb, wallRatio) {
  try {
    const { W, H, data } = await grabFrame(file, 2, 160);
    if (data.length < W * H * 3) return null;
    const px = (x, y) => { const o = (y * W + x) * 3; return [data[o], data[o + 1], data[o + 2]]; };
    // 相对绿度判据：绿幕（含阴影/褶皱）的 g 相对 max(r,b) 仍有明显优势，抗阴影干扰
    const isGreen = (r, g, b) => { const mx = Math.max(r, b); return g > mx + 16 && (g - mx) / Math.max(1, g) > 0.14; };
    const xs = [];
    let minY = H, maxY = 0;
    const y0 = Math.round(H * Math.min(0.4, Math.max(0, wallRatio || 0)));
    for (let y = y0; y < H; y++) for (let x = 0; x < W; x++) {
      const [r, g, b] = px(x, y);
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
  } catch (e) { return null; }
}
/** 多帧人像命中率投票，定位课件录屏自带的固定老师小窗（与 APK autoDetectSlideMask 同源） */
async function detectSlidePip(file, duration) {
  try {
    const W = 192, H = 108;
    const N = 22;
    const span = Math.max(1, duration || 0);
    const times = Array.from({ length: N }, (_, i) => Math.min(span - 0.1, Math.max(0.2, span * (0.02 + 0.96 * i / (N - 1)))));
    const freq = new Float32Array(W * H);
    const frames = [];
    for (const t of times) {
      const d = await grabRgb(file, t, W, H);
      if (!d || d.length < W * H * 3) continue;
      frames.push(d);
      for (let i = 0; i < W * H; i++) {
        const o = i * 3;
        if (isPersonRgb(d[o], d[o + 1], d[o + 2])) freq[i] += 1 / N;
      }
    }
    if (!frames.length) return null;
    const x0 = Math.floor(W * 0.60), y0 = Math.floor(H * 0.12);
    let minX = W, minY = H, maxX = 0, maxY = 0, hit = 0;
    for (let y = y0; y < H; y++) for (let x = x0; x < W; x++) {
      if (freq[y * W + x] <= 0.5) continue;
      hit++;
      if (x < minX) minX = x; if (x > maxX) maxX = x;
      if (y < minY) minY = y; if (y > maxY) maxY = y;
    }
    if (hit < 80 || maxX <= minX || maxY <= minY) return null;
    const padX = Math.max(2, Math.round(W * 0.015)), padY = Math.max(2, Math.round(H * 0.02));
    const bx = Math.max(0, minX - padX), by = Math.max(0, minY - padY);
    const bw = Math.min(W - bx, maxX - minX + padX * 2), bh = Math.min(H - by, maxY - minY + padY * 2);
    const rw = bw / W, rh = bh / H;
    if (rw < 0.07 || rw > 0.34 || rh < 0.18 || rh > 0.88) return null;
    const smp = (d, sx, sy) => {
      let R = 0, G = 0, B = 0, n = 0;
      for (let y = Math.max(0, sy - 2); y <= Math.min(H - 1, sy + 2); y++)
        for (let x = Math.max(0, sx - 2); x <= Math.min(W - 1, sx + 2); x++) {
          const o = (y * W + x) * 3; R += d[o]; G += d[o + 1]; B += d[o + 2]; n++;
        }
      return [R / n, G / n, B / n];
    };
    // 从各帧小窗左侧/上方取浅色中性课件底色中位数，自动跳过深绿封面帧
    const light = [];
    for (const d of frames) {
      for (const [sx, sy] of [[Math.max(0, bx - 8), Math.round(by + bh / 2)], [Math.round(bx + bw / 2), Math.max(0, by - 6)]]) {
        const c = smp(d, sx, sy);
        if (c[0] > 150 && c[1] > 150 && c[2] > 150 &&
            Math.abs(c[0] - c[1]) < 40 && Math.abs(c[1] - c[2]) < 40) light.push(c);
      }
    }
    let color = '#ffffff';
    if (light.length) {
      const med = k => { const a = light.map(c => c[k]).sort((u, v) => u - v); return Math.round(a[Math.floor(a.length / 2)]); };
      color = '#' + [med(0), med(1), med(2)].map(v => v.toString(16).padStart(2, '0')).join('');
    }
    // 定位小窗首次出现的时间（封面页通常没有小窗，不能全程盖）
    const regionCount = async t => {
      const d = await grabRgb(file, t, W, H);
      if (!d || d.length < W * H * 3) return 0;
      let c = 0;
      for (let y = Math.max(0, by); y < Math.min(H, by + bh); y++)
        for (let x = bx; x < Math.min(W, bx + bw); x++) {
          const o = (y * W + x) * 3;
          if (isPersonRgb(d[o], d[o + 1], d[o + 2])) c++;
        }
      return c;
    };
    const base = await regionCount(0.3);
    let start = 0;
    const limit = Math.min(90, span);
    for (let t = 2; t <= limit; t += 2) {
      if (await regionCount(t) > base + 400) {
        let lo = t - 2, hi = t;
        for (let k = 0; k < 3; k++) {
          const mid = (lo + hi) / 2;
          if (await regionCount(mid) > base + 400) hi = mid; else lo = mid;
        }
        start = Number(hi.toFixed(2));
        break;
      }
    }
    // 采样课件底部装饰条颜色，供遮挡框底段使用（避免盖住深绿条或露出黑裤子）
    let barColor = '#3b5642';
    const barFrame = await grabRgb(file, Math.min(span - 0.1, start + 10), W, H);
    if (barFrame && barFrame.length >= W * H * 3) {
      const c = smp(barFrame, Math.round(W * 0.62), Math.round(H * 0.93));
      if (c[1] >= c[0] && c[1] >= c[2] && c[1] < 150) {
        barColor = '#' + c.map(v => Math.round(v).toString(16).padStart(2, '0')).join('');
      }
    }
    return {
      x: +(bx / W).toFixed(3), y: +(by / H).toFixed(3), w: +rw.toFixed(3), h: +rh.toFixed(3),
      color, barColor, start, hit
    };
  } catch (e) { return null; }
}
function isPersonRgb(r, g, b) {
  if (g >= r - 4 && g >= b - 4) return false;
  if (r > 228 && g > 228 && b > 228) return false;
  if (r < 118 && g < 118 && b < 118 && r > 18 && g > 16 && b > 14) return true;
  return r > 85 && r > g + 9 && g > b + 4 && r - b > 26;
}
function grabRgb(file, t, W, H) {
  return new Promise((resolve, reject) => {
    const p = spawn(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-ss', t.toFixed(3), '-i', file,
      '-frames:v', '1', '-vf', `scale=${W}:${H}`, '-pix_fmt', 'rgb24', '-f', 'rawvideo', 'pipe:1'],
      { stdio: ['ignore', 'pipe', 'pipe'] });
    const chunks = []; p.stdout.on('data', c => chunks.push(c));
    p.on('error', reject);
    p.on('close', c => c === 0 ? resolve(Buffer.concat(chunks)) : reject(new Error('抽帧失败')));
  });
}
const even = n => Math.round(n / 2) * 2;
const num = (o, k, def) => { const v = Number(o && o[k]); return isFinite(v) ? v : def; };
const clamp = v => Math.max(0, Math.min(255, Math.round(v)));
const clampRange = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
function qualityParams(q) {
  if (q === 'ultra') return ['medium', '14'];
  if (q === 'high') return ['fast', '17'];
  return ['veryfast', '20'];
}
function transformMaskPages(opts, fn) {
  if (!opts || !opts.slideMask || !Array.isArray(opts.slideMask.pages)) return opts;
  return { ...opts, slideMask: { ...opts.slideMask,
    pages: opts.slideMask.pages.map(p => ({ ...p, start: fn(num(p, 'start', 0)), end: fn(num(p, 'end', 0)) })) } };
}
function maskColor(s) {
  let c = String(s == null ? '#ffffff' : s).replace('#', '').replace(/[^0-9a-fA-F]/g, '');
  if (c.length > 6) c = c.slice(0, 6);
  while (c.length < 6) c += 'F';
  return '0x' + c.toUpperCase();
}
function maskFilter(opts, W, H) {
  const m = opts.slideMask;
  if (!m || num(m, 'w', 0) <= 0) return '';
  const defColor = maskColor(m.color == null ? '#ffffff' : m.color);
  let sb = '';
  if (Array.isArray(m.pages) && m.pages.length) {
    for (const p of m.pages) {
      if (p.barPatch || num(p, 'w', 0) <= 0 || num(p, 'h', 0) <= 0) continue;
      const st = Math.max(0, num(p, 'start', 0));
      const en = Math.max(st + 0.01, num(p, 'end', st + 0.01));
      const col = maskColor(p.color == null ? defColor : p.color);
      sb += `,drawbox=x=${even(num(p, 'x', 0) * W)}:y=${even(num(p, 'y', 0) * H)}` +
        `:w=${even(num(p, 'w', 0) * W)}:h=${even(num(p, 'h', 0) * H)}` +
        `:color=${col}:t=fill:enable='between(t,${st.toFixed(3)},${en.toFixed(3)})'`;
    }
    return sb;
  }
  return `,drawbox=x=${even(num(m, 'x', 0) * W)}:y=${even(num(m, 'y', 0) * H)}` +
    `:w=${even(num(m, 'w', 0) * W)}:h=${even(num(m, 'h', 0) * H)}:color=${defColor}:t=fill`;
}
function assEscape(s) {
  return String(s).replace(/\\/g, '\\\\').replace(/\{/g, '\\{').replace(/\}/g, '\\}').replace(/\r?\n/g, '\\N');
}
function assTime(t) {
  const h = Math.floor(t / 3600), m = Math.floor(t % 3600 / 60), s = Math.floor(t % 60), cs = Math.round((t % 1) * 100);
  return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(cs).padStart(2, '0')}`;
}
function makeAss(text, W, H, dur) {
  const fsSize = Math.max(16, Math.round(H * 0.055));
  return `[Script Info]\nScriptType: v4.00+\nPlayResX: ${W}\nPlayResY: ${H}\nWrapStyle: 2\nScaledBorderAndShadow: yes\n\n` +
    `[V4+ Styles]\nFormat: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding\n` +
    `Style: Default,WenQuanYi Micro Hei,${fsSize},&H00FFFFFF,&H000000FF,&H00000000,&H64000000,0,0,0,0,100,100,0,0,1,2,1,2,32,32,16,1\n\n` +
    `[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n` +
    `Dialogue: 0,${assTime(0)},${assTime(dur)},Default,,0,0,0,,${assEscape(text)}\n`;
}
/** 自适应取景：以检测到的人像包围盒为准，横屏/竖屏、人像偏左/偏右都能完整框住上半身；
 *  始终正方形取景，画中画等比缩放不变形。四端（预览/测试台/云端/安卓）共用同一套几何。 */
function adaptiveCrop(tW, tH, cropMode, topTrim, sub) {
  const short = Math.min(tW, tH);
  const scx = sub ? clampRange(sub.cx, 0.12, 0.88) : 0.5;
  const subW = sub ? sub.w * tW : tW;
  const subH = sub ? sub.h * tH : tH * Math.max(0.25, 1 - topTrim);
  const subTop = sub ? sub.y * tH : tH * topTrim;
  let side;
  if (cropMode === 'head') side = Math.min(short, Math.max(subW * 1.05, subH * 0.42));
  else if (cropMode === 'full') side = Math.min(short, Math.max(subW, subH) * 1.08);
  else side = Math.min(short, Math.max(subW * 1.18, subH * 0.62)); // upper：上半身
  side = Math.max(short * 0.28, Math.min(short, side));
  let cx = clampRange(scx * tW - side / 2, 0, tW - side);
  let cy;
  if (cropMode === 'full') cy = clampRange((sub ? subTop + subH / 2 : tH / 2) - side / 2, 0, tH - side);
  // 上沿取「人像头顶」与「头顶壁画/留白线」两者较靠下者，避免露出壁画或绿幕装饰
  else cy = sub ? clampRange(Math.max(subTop, topTrim * tH), 0, tH - side) : clampRange(topTrim * tH, 0, tH - side);
  return { cw: side, ch: side, cx, cy };
}
/** 与 ComposeEngine.java compose() 逐行对齐的滤镜链构造 */
function buildGraph(opts, teacherMeta, slideMeta, withAudio = true) {
  const teacherDur = teacherMeta.duration;
  const W = Math.max(320, even(num(opts, 'width', 1280)));
  const H = Math.max(240, even(num(opts, 'height', 720)));
  const tW = teacherMeta.width || 1280, tH = teacherMeta.height || 720;
  const slidesDur = slideMeta.duration || 0;
  const videoSlides = slidesDur > 0;

  const pct = Math.min(0.48, Math.max(0.1, num(opts, 'avatarSizePct', 24) / 100));
  const size = Math.max(96, even(W * pct / 2) * 2);
  const margin = num(opts, 'avatarMargin', 0.028);
  const ax = Math.max(0, Math.min(1, num(opts, 'avatarX', 1 - pct - margin / W)));
  const ay = Math.max(0, Math.min(1, num(opts, 'avatarY', 1 - pct - margin / H * (W / H))));
  const ox = even(ax * W), oy = even(ay * H);

  const key = Array.isArray(opts.chromaKeyRgb) ? opts.chromaKeyRgb : [0, 177, 64];
  const kr = clamp(key[0]), kg = clamp(key[1]), kb = clamp(key[2]);
  const hex = '0x' + [kr, kg, kb].map(v => v.toString(16).padStart(2, '0').toUpperCase()).join('');
  // ffmpeg chromakey 的 similarity 是 YUV 色度距离阈值：绿幕越浅（饱和度越低），
  // 越必须收紧阈值，否则会误把肤白/浅色衣服啃出破洞。按检测到的绿幕饱和度自适应。
  const sat = Math.max(0, (kg - Math.max(kr, kb)) / 255);
  const base = 0.03 + sat * 0.20;
  const strengthFactor = 0.6 + (num(opts, 'chromaStrength', 45) / 100) * 0.8;
  const similarity = Math.max(0.02, Math.min(0.18, base * strengthFactor));
  const blend = 0.008 + (num(opts, 'chromaSoftness', 35) / 100) * 0.032;
  const cropMode = opts.avatarCrop || 'upper';
  const topTrim = Math.max(0, Math.min(0.55, num(opts, 'avatarTopTrim', 0)));
  const sub = opts.subjectBox && opts.subjectBox.w > 0 ? opts.subjectBox : null;
  const { cw, ch, cx, cy } = adaptiveCrop(tW, tH, cropMode, topTrim, sub);
  const cropExpr = `${Math.max(2, even(cw))}:${Math.max(2, even(ch))}:${Math.max(0, even(cx))}:${Math.max(0, even(cy))}`;
  const headClean = Math.max(0, Math.min(0.35, num(opts, 'avatarHeadClean', 0)));
  const cleanH = headClean > 0 ? Math.max(2, even(size * headClean / 2)) : 0;
  const chromaOn = opts.chromaEnabled !== false;
  const cleanFilter = (chromaOn && cleanH >= 2 && cleanH < size)
    ? `,crop=iw:ih-${cleanH}:0:${cleanH},pad=iw:ih+${cleanH}:0:${cleanH}:color=0x00000000` : '';
  const avFilter = `[1:v]crop=${cropExpr},scale=${size}:${size}` +
    (chromaOn ? `,format=rgba,chromakey=${hex}:${similarity.toFixed(3)}:${blend.toFixed(3)},despill=green:mix=0.7${cleanFilter},format=yuva420p` : '') + '[av]';
  const avFilterPlain = `[1:v]crop=${cropExpr},scale=${size}:${size}[av]`;

  const maskVf = maskFilter(opts, W, H);
  const [preset, crf] = qualityParams(opts.quality || 'standard');
  const ln = opts.loudnorm === false ? '' :
    `loudnorm=I=${Math.max(-24, Math.min(-12, num(opts, 'loudnormTarget', -16))).toFixed(0)}:TP=-1.5:LRA=11:linear=true`;
  const audioBranch = (withAudio && teacherMeta.hasAudio && ln) ? `;[1:a]${ln}[anorm]` : '';
  const audioMap = (withAudio && teacherMeta.hasAudio && ln) ? '[anorm]' : '1:a?';

  const subText = opts.subtitleText && String(opts.subtitleText).trim();
  const subFilter = subText ? `,ass=filename='${opts._assFile}'` : '';
  const rate = videoSlides ? teacherDur / slidesDur : 1;
  const pages = opts.slideMask && Array.isArray(opts.slideMask.pages) ? opts.slideMask.pages : [];
  const barSeg = pages.find(p => p.barPatch);
  let barBranch = '', bgFilter;
  if (barSeg) {
    // 从课件同帧左侧取一小条装饰条纹理，铺到遮挡区底段，颜色/压缩噪点与课件逐帧一致
    const bx = even(num(barSeg, 'x', 0) * W), by = even(num(barSeg, 'y', 0) * H);
    const bw = even(num(barSeg, 'w', 0) * W), bh = even(num(barSeg, 'h', 0) * H);
    const sx = even(tW * 0.50), sy = even(num(barSeg, 'y', 0) * tH);
    const sw = Math.max(2, even(tW * 0.04)), sh = Math.max(2, even(num(barSeg, 'h', 0) * tH));
    const st = Math.max(0, num(barSeg, 'start', 0)), en = Math.max(st + 0.01, num(barSeg, 'end', 99999));
    barBranch = `[0:v]split=2[bs0][bs1];[bs1]crop=${sw}:${sh}:${sx}:${sy},scale=${bw}:${bh},setpts=${rate.toFixed(6)}*PTS,fps=25[barpatch];`;
    bgFilter = `[bs0]scale=${W}:${H}:force_original_aspect_ratio=decrease,pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2:color=white,setpts=${rate.toFixed(6)}*PTS${maskVf},fps=25[bg0];` +
      `[bg0][barpatch]overlay=x=${bx}:y=${by}:enable='between(t,${st.toFixed(3)},${en.toFixed(3)})',format=yuv420p[bg]`;
  } else {
    bgFilter = `[0:v]scale=${W}:${H}:force_original_aspect_ratio=decrease,pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2:color=white,setpts=${rate.toFixed(6)}*PTS${maskVf},fps=25,format=yuv420p[bg]`;
  }
  // 课件录屏自带与讲解完全同步的老师画中画时，直接采用它，不再叠加第二层，彻底消除重影
  if (opts.useSlideTeacher) {
    const fcSelf = `${bgFilter};[bg]null${subFilter}[out]${audioBranch}`;
    return { W, H, teacherDur, rate, fc: fcSelf, fcPlain: fcSelf, preset, crf, audioMap, ox, oy, size, videoSlides };
  }
  const fc = `${barBranch}${bgFilter};${avFilter};[bg][av]overlay=x=${ox}:y=${oy}:shortest=1:eval=init,format=yuv420p${subFilter}[out]${audioBranch}`;
  const fcPlain = `${barBranch}${bgFilter};${avFilterPlain};[bg][av]overlay=x=${ox}:y=${oy}:shortest=1:eval=init,format=yuv420p${subFilter}[out]${audioBranch}`;
  return { W, H, teacherDur, rate, fc, fcPlain, preset, crf, audioMap, ox, oy, size, videoSlides };
}

function runFfmpeg(args, duration, onProgress) {
  return new Promise((resolve, reject) => {
    const p = spawn(FFMPEG, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let err = '';
    p.stdout.on('data', d => {
      const s = d.toString();
      const m = /out_time_us=(\d+)/.exec(s) || /out_time_ms=(\d+)/.exec(s);
      if (m && duration > 0 && onProgress) {
        const v = Number(m[1]) / (/out_time_us=/.test(s) ? 1e6 : 1e6);
        onProgress(Math.max(0, Math.min(99, Math.round(v / duration * 100))));
      }
    });
    p.stderr.on('data', d => err += d.toString());
    p.on('error', reject);
    p.on('close', c => c === 0 ? resolve() : reject(new Error(err.slice(-1500))));
  });
}

async function body(req, limit = 100 * 1024 * 1024) {
  const chunks = []; let n = 0;
  for await (const c of req) {
    n += c.length;
    if (n > limit) throw new Error('上传文件过大');
    chunks.push(c);
  }
  return Buffer.concat(chunks);
}
async function bodyJson(req) {
  const b = await body(req, 2 * 1024 * 1024);
  return JSON.parse(b.toString('utf8') || '{}');
}

const server = http.createServer(async (req, res) => {
  try {
    const u = new URL(req.url, `http://127.0.0.1:${PORT}`);
    const p = u.pathname;

    if (p === '/' || p === '/index.html') {
      const b = await fsp.readFile(path.join(ROOT, 'index.html'));
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); return res.end(b);
    }
    if (p === '/api/health') return json(res, 200, { ok: true, service: '微课工坊电脑端测试台', ffmpeg: FFMPEG });

    // 页面加载时恢复已上传素材与绿幕检测结果，免去重复上传大文件
    if (p === '/api/state' && req.method === 'GET') {
      const out = {};
      for (const kind of ['teacher', 'slide']) {
        const found = fs.existsSync(DATA) ? fs.readdirSync(DATA).find(n => n.startsWith(`upload_${kind}.`)) : null;
        if (found) {
          const file = path.join(DATA, found);
          try {
            const meta = await probe(file);
            const td = kind === 'teacher' ? await teacherDetect(file) : null;
            out[kind] = { file: found, meta,
              green: td ? td.green : null,
              subjectBox: td ? td.subjectBox : null,
              wallRatio: td ? td.wallRatio : 0,
              pip: kind === 'slide' ? await slidePipCached(file, meta.duration) : null };
          } catch (e) {}
        }
      }
      return json(res, 200, { ok: true, ...out });
    }

    // 二进制直传：/api/upload?kind=teacher|slide
    if (p === '/api/upload' && req.method === 'POST') {
      const kind = u.searchParams.get('kind') === 'teacher' ? 'teacher' : 'slide';
      const ext = (u.searchParams.get('ext') || 'mp4').replace(/[^a-z0-9]/gi, '').slice(0, 5) || 'mp4';
      const file = path.join(DATA, `upload_${kind}.${ext}`);
      const ws = fs.createWriteStream(file);
      let n = 0;
      for await (const c of req) { n += c.length; ws.write(c); }
      await new Promise((ok, bad) => ws.end(e => e ? bad(e) : ok()));
      if (n < 1024) return json(res, 400, { ok: false, error: '文件为空' });
      const meta = await probe(file);
      const td = kind === 'teacher' ? await teacherDetect(file) : null;
      const pip = kind === 'slide' ? await slidePipCached(file, meta.duration) : null;
      return json(res, 200, { ok: true, kind, file: path.basename(file), size: n, meta,
        green: td ? td.green : null, subjectBox: td ? td.subjectBox : null, pip });
    }

    // 单帧合成预览（与成片同一滤镜链，绕开浏览器 HEVC 解码限制）
    if (p === '/api/preview' && req.method === 'POST') {
      const opts = await bodyJson(req);
      const tf = teacherFileOf(opts);
      const sf = slideFileOf(opts);
      if (!fs.existsSync(tf) || !fs.existsSync(sf)) return json(res, 400, { ok: false, error: '请先上传老师视频与课件视频' });
      const [tm, sm] = await Promise.all([probe(tf), probe(sf)]);
      const td = await teacherDetect(tf);
      if (!opts.subjectBox) opts.subjectBox = td.subjectBox;
      if (!opts.chromaKeyRgb && td.green && td.green.keyRgb) opts.chromaKeyRgb = td.green.keyRgb;
      opts._assFile = path.join(DATA, 'preview.ass').replace(/'/g, "'\\''");
      if (opts.subtitleText && String(opts.subtitleText).trim()) {
        await fsp.writeFile(path.join(DATA, 'preview.ass'), makeAss(opts.subtitleText, 1280, 720, tm.duration));
      }
      const t = Math.max(0, Math.min(tm.duration - 0.1, num(opts, 'previewTime', 0)));
      const g = buildGraph(transformMaskPages(opts, v => v - t), tm, sm, false);
      const name = `preview_${Date.now()}.png`;
      const out = path.join(DATA, name);
      const args = ['-hide_banner', '-y', '-ss', t.toFixed(3), '-i', sf, '-ss', t.toFixed(3), '-i', tf,
        '-filter_complex', g.fc, '-map', '[out]', '-an', '-frames:v', '1', '-update', '1', out];
      try { await run(FFMPEG, args); }
      catch (e) { await run(FFMPEG, args.map((a, i) => a === g.fc ? g.fcPlain : a)); }
      return json(res, 200, { ok: true, url: '/media/' + name, info: { W: g.W, H: g.H, rate: g.rate, ox: g.ox, oy: g.oy } });
    }

    // 启动合成作业
    if (p === '/api/compose' && req.method === 'POST') {
      const opts = await bodyJson(req);
      const tf = teacherFileOf(opts);
      const sf = slideFileOf(opts);
      if (!fs.existsSync(tf) || !fs.existsSync(sf)) return json(res, 400, { ok: false, error: '请先上传老师视频与课件视频' });
      const [tm, sm] = await Promise.all([probe(tf), probe(sf)]);
      const td = await teacherDetect(tf);
      if (!opts.subjectBox) opts.subjectBox = td.subjectBox;
      if (!opts.chromaKeyRgb && td.green && td.green.keyRgb) opts.chromaKeyRgb = td.green.keyRgb;
      const id = 'j' + Date.now();
      const assPath = path.join(DATA, id + '.ass');
      opts._assFile = assPath.replace(/'/g, "'\\''");
      if (opts.subtitleText && String(opts.subtitleText).trim()) {
        await fsp.writeFile(assPath, makeAss(opts.subtitleText, num(opts, 'width', 1280), num(opts, 'height', 720), tm.duration));
      }
      const rate0 = sm.duration > 0 ? tm.duration / sm.duration : 1;
      const g = buildGraph(transformMaskPages(opts, v => v * rate0), tm, sm);
      const out = path.join(DATA, id + '.mp4');
      const job = { id, status: 'running', progress: 0, stage: '合成中…', out, assPath, log: '', meta: { W: g.W, H: g.H, preset: g.preset, crf: g.crf, rate: g.rate } };
      JOBS.set(id, job);
      const common = ['-hide_banner', '-y', '-i', sf, '-i', tf];
      const tail = ['-map', '[out]', '-map', g.audioMap, '-c:v', 'libx264', '-preset', g.preset, '-crf', g.crf,
        '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart', '-shortest',
        '-t', g.teacherDur.toFixed(3), '-progress', 'pipe:1', '-nostats', out];
      (async () => {
        try {
          await runFfmpeg([...common, '-filter_complex', g.fc, ...tail], g.teacherDur, v => { job.progress = v; });
          job.status = 'done'; job.progress = 100; job.stage = '完成';
          job.result = await probe(out);
        } catch (e) {
          job.stage = '降级重试（不抠图）'; job.log = e.message.slice(-600);
          try {
            await runFfmpeg([...common, '-filter_complex', g.fcPlain, ...tail], g.teacherDur, v => { job.progress = v; });
            job.status = 'done'; job.progress = 100; job.stage = '完成（抠图降级）';
            job.result = await probe(out);
          } catch (e2) {
            job.status = 'error'; job.error = e2.message.slice(-800); job.stage = '失败';
          }
        }
      })();
      return json(res, 200, { ok: true, jobId: id, info: job.meta });
    }

    if (p.startsWith('/api/job/') && req.method === 'GET') {
      const j = JOBS.get(p.slice(9));
      if (!j) return json(res, 404, { ok: false, error: '作业不存在' });
      return json(res, 200, { ok: true, id: j.id, status: j.status, progress: j.progress, stage: j.stage,
        error: j.error || null, log: j.log || '', result: j.result || null,
        resultUrl: j.status === 'done' ? '/media/' + path.basename(j.out) : null });
    }

    // 静态媒体：只允许 data 目录内文件
    if (p.startsWith('/media/')) {
      const name = path.basename(p.slice(7));
      const file = path.join(DATA, name);
      if (!fs.existsSync(file) || !fs.statSync(file).isFile()) return json(res, 404, { ok: false, error: '文件不存在' });
      const st = fs.statSync(file);
      const range = req.headers.range;
      if (range) {
        const m = /bytes=(\d+)-(\d*)/.exec(range);
        const start = Number(m[1]), end = m[2] ? Math.min(st.size - 1, Number(m[2])) : st.size - 1;
        res.writeHead(206, { 'Content-Type': mime(file), 'Content-Range': `bytes ${start}-${end}/${st.size}`,
          'Accept-Ranges': 'bytes', 'Content-Length': end - start + 1 });
        fs.createReadStream(file, { start, end }).pipe(res);
      } else {
        res.writeHead(200, { 'Content-Type': mime(file), 'Content-Length': st.size, 'Accept-Ranges': 'bytes' });
        fs.createReadStream(file).pipe(res);
      }
      return;
    }
    return json(res, 404, { ok: false, error: '未知接口 ' + p });
  } catch (e) {
    return json(res, 500, { ok: false, error: e.message });
  }
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`微课工坊电脑端测试台已启动： http://127.0.0.1:${PORT}`);
  console.log(`素材与成片目录： ${DATA}`);
});

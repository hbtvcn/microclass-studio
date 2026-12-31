/* ============================================================
   微课工坊 · 投屏模块（DLNA / UPnP，零依赖）
   ------------------------------------------------------------
   1) SSDP M-SEARCH 发现局域网里的 MediaRenderer（智能电视、投影盒子、
      支持 DLNA 的投影仪等），解析 description.xml 拿 AVTransport controlURL；
   2) 把 APP 合成好的视频托管到局域网 HTTP（支持 Range，电视可拖动进度）；
   3) 用 SOAP 控制 SetAVTransportURI / Play / Pause / Stop / Seek /
      GetPositionInfo，实现一键投屏与播放控制。
   这套逻辑放在服务端，好处是 Windows EXE 与安卓 WebView 都不需要原生插件，
   也不受浏览器 CORS/UDP 限制，前端只发普通 HTTP 请求即可。
   ============================================================ */
'use strict';
const dgram = require('dgram');
const http = require('http');
const https = require('https');
const os = require('os');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');

const SSDP_ADDR = '239.255.255.250';
const SSDP_PORT = 1900;
const AVT = 'urn:schemas-upnp-org:service:AVTransport:1';

class CastService {
  constructor(dataDir, port) {
    this.dataDir = dataDir;
    this.castDir = path.join(dataDir, 'cast');
    this.port = port;
    this.devices = new Map();   // id -> device
    this.media = new Map();     // id -> {file, size, created, name}
    fs.mkdirSync(this.castDir, { recursive: true });
    this._restoreMedia();
    setInterval(() => this._gc(), 600e3).unref();
  }

  lanIp() {
    const ifs = os.networkInterfaces();
    const cand = [];
    for (const name of Object.keys(ifs)) {
      for (const a of ifs[name] || []) {
        if (a.family === 'IPv4' && !a.internal) {
          if (/^192\.168\./.test(a.address) || /^10\./.test(a.address) || /^172\.(1[6-9]|2\d|3[01])\./.test(a.address)) cand.push(a.address);
        }
      }
    }
    return cand[0] || '127.0.0.1';
  }
  // 让电视能访问的基址：优先用请求里的局域网主机名，localhost 时回退本机 LAN IP
  baseUrl(req) {
    let host = (req && req.headers && req.headers.host) || '';
    let hostname = host.split(':')[0];
    const port = host.includes(':') ? Number(host.split(':')[1]) : this.port;
    if (!hostname || hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '::1') hostname = this.lanIp();
    return `http://${hostname}:${port || this.port}`;
  }

  /* ---------- SSDP 发现 ---------- */
  discover(timeout = 3200) {
    return new Promise((resolve) => {
      const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
      const found = new Map();
      const search = (st) => Buffer.from([
        'M-SEARCH * HTTP/1.1', `HOST: ${SSDP_ADDR}:${SSDP_PORT}`,
        'MAN: "ssdp:discover"', 'MX: 2', `ST: ${st}`, '', ''
      ].join('\r\n'));
      sock.on('error', () => {});
      sock.on('message', (msg, rinfo) => {
        const s = msg.toString('utf8');
        const loc = /\bLOCATION:\s*(\S+)/i.exec(s);
        const st = /\bST:\s*(\S+)/i.exec(s);
        const usn = /\bUSN:\s*([^\r\n]+)/i.exec(s);
        const server = /\bSERVER:\s*([^\r\n]+)/i.exec(s);
        if (!loc) return;
        const key = (usn && usn[1].trim()) || loc[1];
        if (!found.has(key)) found.set(key, { location: loc[1], ip: rinfo.address,
          st: st ? st[1] : '', server: server ? server[1].trim() : '' });
      });
      sock.bind(0, () => {
        try {
          sock.setMulticastTTL(2);
          sock.addMembership(SSDP_ADDR);
        } catch (e) {}
        for (const st of ['urn:schemas-upnp-org:device:MediaRenderer:1',
          'urn:schemas-upnp-org:service:AVTransport:1',
          'upnp:rootdevice', 'ssdp:all']) {
          sock.send(search(st), SSDP_PORT, SSDP_ADDR);
        }
        // 稍后再发一轮，降低 UDP 丢包影响
        setTimeout(() => {
          for (const st of ['urn:schemas-upnp-org:device:MediaRenderer:1', 'upnp:rootdevice']) {
            try { sock.send(search(st), SSDP_PORT, SSDP_ADDR); } catch (e) {}
          }
        }, 700);
      });
      setTimeout(async () => {
        try { sock.close(); } catch (e) {}
        const list = Array.from(found.values());
        const described = await Promise.all(list.map(d => this.describe(d).catch(() => null)));
        const out = [];
        const seen = new Set();
        for (const d of described.filter(Boolean)) {
          // 只包含真正带 AVTransport 服务的媒体渲染器，过滤网关/路由器等 UPnP 设备
          if (!d.controlUrl || !d.isRenderer) continue;
          const id = crypto.createHash('md5').update(d.location || (d.ip + d.name)).digest('hex').slice(0, 12);
          if (seen.has(id)) continue; // 多个 ST 查询会收到同一设备的多次响应
          seen.add(id);
          const dev = { ...d, id };
          this.devices.set(id, dev);
          out.push(dev);
        }
        // 保留上次已发现的设备（本机重启/网络抖动时仍可选择），但标注是否本轮在线
        resolve(out.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN')));
      }, timeout);
    });
  }
  httpGet(url, timeout = 3500) {
    return new Promise((resolve, reject) => {
      const lib = url.startsWith('https') ? https : http;
      const req = lib.get(url, { timeout }, (res) => {
        const chunks = [];
        res.on('data', c => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
      });
      req.on('timeout', () => { req.destroy(); reject(new Error('超时')); });
      req.on('error', reject);
    });
  }
  async describe(d) {
    const r = await this.httpGet(d.location);
    const xml = r.body || '';
    const tag = (name) => { const m = new RegExp(`<\\s*(?:[A-Za-z0-9]+:)?${name}[^>]*>([\\s\\S]*?)<\\s*/\\s*(?:[A-Za-z0-9]+:)?${name}>`, 'i').exec(xml); return m ? m[1].trim() : ''; };
    const name = tag('friendlyName') || d.server || d.ip;
    const baseMatch = /<\s*URLBase[^>]*>([\s\S]*?)<\s*\/\s*URLBase>/i.exec(xml);
    let base = baseMatch ? baseMatch[1].trim() : '';
    if (!base) { const u = new URL(d.location); base = `${u.protocol}//${u.host}`; }
    if (!base.endsWith('/')) base += '/';
    // 找到 AVTransport 服务的 controlURL
    let controlUrl = '', isRenderer = false;
    const svcRe = /<service>([\s\S]*?)<\/service>/gi;
    let m;
    while ((m = svcRe.exec(xml))) {
      const svc = m[1];
      if (/urn:schemas-upnp-org:service:AVTransport:1/i.test(svc) || /AVTransport/i.test(svc)) {
        isRenderer = true;
        const c = /<controlURL>([\s\S]*?)<\/controlURL>/i.exec(svc);
        if (c) { controlUrl = c[1].trim(); break; }
      }
    }
    if (!isRenderer && /MediaRenderer/i.test(xml)) {
      isRenderer = true;
      const any = /<controlURL>([\s\S]*?)<\/controlURL>/i.exec(xml);
      if (any) controlUrl = any[1].trim();
    }
    let full = '';
    if (controlUrl) {
      try { full = new URL(controlUrl, base).href; } catch (e) { full = base + controlUrl.replace(/^\//, ''); }
    }
    return { name, ip: d.ip, location: d.location, server: d.server,
      manufacturer: tag('manufacturer') || '', model: tag('modelName') || '',
      controlUrl: full, base, isRenderer };
  }

  /* ---------- SOAP 控制 ---------- */
  soap(controlUrl, action, body) {
    const xml = `<?xml version="1.0" encoding="utf-8"?>` +
      `<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/">` +
      `<s:Body><u:${action} xmlns:u="${AVT}"><InstanceID>0</InstanceID>${body}</u:${action}></s:Body></s:Envelope>`;
    return new Promise((resolve, reject) => {
      const u = new URL(controlUrl);
      const req = http.request({ hostname: u.hostname, port: u.port || 80, path: u.pathname + u.search,
        method: 'POST', timeout: 6000,
        headers: { 'Content-Type': 'text/xml; charset="utf-8"',
          'SOAPACTION': `"${AVT}#${action}"`, 'Content-Length': Buffer.byteLength(xml),
          'Connection': 'close' } }, (res) => {
        const chunks = [];
        res.on('data', c => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          if (res.statusCode >= 400) reject(new Error(`设备返回 ${res.statusCode}：${text.slice(0, 200)}`));
          else resolve(text);
        });
      });
      req.on('timeout', () => { req.destroy(); reject(new Error('设备响应超时')); });
      req.on('error', reject);
      req.end(xml);
    });
  }
  didl(url, title) {
    const esc = (s) => String(s).replace(/[<>&"']/g, c => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' }[c]));
    return `&lt;DIDL-Lite xmlns="urn:schemas-upnp-org:metadata-1-0/DIDL-Lite/" ` +
      `xmlns:upnp="urn:schemas-upnp-org:metadata-1-0/upnp/" xmlns:dc="http://purl.org/dc/elements/1.1/"&gt;` +
      `&lt;item id="microclass" parentID="0" restricted="1"&gt;` +
      `&lt;dc:title&gt;${esc(title || '微课工坊')}&lt;/dc:title&gt;` +
      `&lt;upnp:class&gt;object.item.videoItem.movie&lt;/upnp:class&gt;` +
      `&lt;res protocolInfo="http-get:*:video/mp4:DLNA.ORG_OP=01;DLNA.ORG_CI=0"&gt;${esc(url)}&lt;/res&gt;` +
      `&lt;/item&gt;&lt;/DIDL-Lite&gt;`;
  }
  async setUri(dev, url, title) {
    return this.soap(dev.controlUrl, 'SetAVTransportURI',
      `<CurrentURI>${url.replace(/&/g, '&amp;')}</CurrentURI><CurrentURIMetaData>${this.didl(url, title)}</CurrentURIMetaData>`);
  }
  async control(deviceId, action, args = {}) {
    const dev = this.devices.get(deviceId);
    if (!dev || !dev.controlUrl) throw new Error('投屏设备不存在或已离线，请刷新设备');
    switch (action) {
      case 'play':
        if (args.url) { await this.setUri(dev, args.url, args.title); await new Promise(r => setTimeout(r, 350)); }
        return this.soap(dev.controlUrl, 'Play', '<Speed>1</Speed>');
      case 'pause': return this.soap(dev.controlUrl, 'Pause', '');
      case 'stop': return this.soap(dev.controlUrl, 'Stop', '');
      case 'seek': {
        const t = Math.max(0, Number(args.seconds || 0));
        const hh = String(Math.floor(t / 3600)).padStart(2, '0');
        const mm = String(Math.floor((t % 3600) / 60)).padStart(2, '0');
        const ss = String(Math.floor(t % 60)).padStart(2, '0');
        return this.soap(dev.controlUrl, 'Seek', `<Unit>REL_TIME</Unit><Target>${hh}:${mm}:${ss}</Target>`);
      }
      case 'status': {
        const xml = await this.soap(dev.controlUrl, 'GetPositionInfo', '');
        const g = (n) => { const m = new RegExp(`<${n}>([\\s\\S]*?)<\\/${n}>`, 'i').exec(xml); return m ? m[1].trim() : ''; };
        const toSec = (s) => { const p = String(s || '').split(':').map(Number); return p.length === 3 ? p[0] * 3600 + p[1] * 60 + p[2] : 0; };
        return { relTime: g('RelTime'), trackDuration: g('TrackDuration'),
          seconds: toSec(g('RelTime')), duration: toSec(g('TrackDuration')), state: g('TransportState') };
      }
      default: throw new Error('不支持的投屏操作：' + action);
    }
  }
  deviceList() {
    return Array.from(this.devices.values()).map(({ id, name, ip, manufacturer, model, server }) =>
      ({ id, name, ip, manufacturer, model, server }));
  }

  /* ---------- 局域网媒体托管（支持 Range） ---------- */
  async _restoreMedia() {
    try {
      for (const f of await fsp.readdir(this.castDir)) {
        if (!f.endsWith('.mp4') && !f.endsWith('.webm')) continue;
        const st = await fsp.stat(path.join(this.castDir, f));
        this.media.set(f.split('.')[0], { file: path.join(this.castDir, f), size: st.size, created: st.mtimeMs, name: f });
      }
    } catch (e) {}
  }
  async saveMedia(buf, name) {
    const id = crypto.randomBytes(6).toString('hex');
    const ext = /\.webm$/i.test(name || '') ? 'webm' : 'mp4';
    const file = path.join(this.castDir, `${id}.${ext}`);
    await fsp.writeFile(file, buf);
    this.media.set(id, { file, size: buf.length, created: Date.now(), name: `${id}.${ext}` });
    return { id, size: buf.length, ext };
  }
  mediaUrl(req, id) { return `${this.baseUrl(req)}/cast/${this.media.get(id) ? this.media.get(id).name : id + '.mp4'}`; }
  serveMedia(req, res, name) {
    const m = /^([A-Za-z0-9]+)\.(mp4|webm)$/.exec(name || '');
    if (!m) return false;
    const rec = this.media.get(m[1]);
    if (!rec || !fs.existsSync(rec.file)) return false;
    const type = m[2] === 'webm' ? 'video/webm' : 'video/mp4';
    const size = rec.size;
    const range = req.headers.range;
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Content-Type', type);
    res.setHeader('Content-Length', size);
    if (range) {
      const p = /bytes=(\d*)-(\d*)/.exec(range);
      let start = p && p[1] ? Number(p[1]) : 0;
      let end = p && p[2] ? Number(p[2]) : size - 1;
      if (start >= size) { res.writeHead(416, { 'Content-Range': `bytes */${size}` }); return res.end(); }
      end = Math.min(end, size - 1);
      res.writeHead(206, { 'Content-Range': `bytes ${start}-${end}/${size}`, 'Content-Length': end - start + 1 });
      if (req.method === 'HEAD') return res.end();
      return fs.createReadStream(rec.file, { start, end }).pipe(res);
    }
    res.writeHead(200);
    if (req.method === 'HEAD') return res.end();
    fs.createReadStream(rec.file).pipe(res);
    return true;
  }
  _gc() {
    const now = Date.now();
    for (const [id, rec] of this.media) {
      if (now - rec.created > 7200e3) { fsp.rm(rec.file, { force: true }).catch(() => {}); this.media.delete(id); }
    }
  }
}

module.exports = { CastService };

// MicroClass Studio local launcher (Node.js, zero dependencies)
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const cp = require('child_process');

const root = __dirname;
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.png': 'image/png', '.svg': 'image/svg+xml', '.ico': 'image/x-icon'
};

const server = http.createServer((req, res) => {
  let p;
  try { p = decodeURIComponent(req.url.split('?')[0]); } catch (e) { res.writeHead(400); return res.end(); }
  if (p === '/') p = '/index.html';
  const f = path.join(root, path.normalize(p).replace(/^([/\\])+/, ''));
  if (!f.startsWith(root)) { res.writeHead(403); return res.end('Forbidden'); }
  fs.readFile(f, (err, data) => {
    if (err) { res.writeHead(404); return res.end('Not found'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(f)] || 'application/octet-stream' });
    res.end(data);
  });
});

server.listen(0, '0.0.0.0', () => {
  const port = server.address().port;
  const nets = Object.values(os.networkInterfaces()).flat();
  const lan = (nets.find(i => i.family === 'IPv4' && !i.internal) || {}).address || '127.0.0.1';
  console.log('='.repeat(56));
  console.log('  MicroClass Studio  is running');
  console.log('  PC browser : http://127.0.0.1:' + port);
  console.log('  Phone      : http://' + lan + ':' + port + '   (same WiFi)');
  console.log('  Keep this window open. Press Ctrl+C to stop.');
  console.log('='.repeat(56));
  try {
    const cmd = process.platform === 'win32' ? `start "" "http://127.0.0.1:${port}"` : `open "http://127.0.0.1:${port}"`;
    cp.execSync(cmd);
  } catch (e) {}
});

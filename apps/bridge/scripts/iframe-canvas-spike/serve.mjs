// Spike: two static servers (parent + cross-origin child) for the iframe/canvas probes.
import http from 'node:http'; import fs from 'node:fs'; import path from 'node:path';
const [P, X] = [Number(process.argv[2] || 18431), Number(process.argv[3] || 18432)];
const dir = path.join(path.dirname(new URL(import.meta.url).pathname), 'www');
const types = { '.html': 'text/html', '.svg': 'image/svg+xml', '.mp4': 'video/mp4' };
for (const port of [P, X]) http.createServer((q, s) => {
  const f = path.join(dir, decodeURIComponent(new URL(q.url, 'http://x').pathname).replace(/^\/$/, '/index.html'));
  if (!f.startsWith(dir) || !fs.existsSync(f)) { s.writeHead(404); return s.end(); }
  let b = fs.readFileSync(f); if (f.endsWith('.html')) b = Buffer.from(b.toString().replaceAll('XPORT', String(X)));
  s.writeHead(200, { 'content-type': types[path.extname(f)] || 'application/octet-stream' }); s.end(b);
}).listen(port, '127.0.0.1');
console.log('serving', P, X);

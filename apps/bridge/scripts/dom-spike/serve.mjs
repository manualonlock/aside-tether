// Serves iphone-check.html on 127.0.0.1:<port> and appends POST /report bodies to <out>.
//   node apps/bridge/scripts/dom-spike/serve.mjs <port> <out.jsonl>
import { createServer } from 'node:http';
import { readFileSync, appendFileSync } from 'node:fs';

const [port, out] = [Number(process.argv[2]), process.argv[3]];
const html = readFileSync(new URL('./iphone-check.html', import.meta.url));
createServer((req, res) => {
  const path = new URL(req.url ?? '/', 'http://x').pathname;
  if (req.method === 'POST' && path.endsWith('/report')) {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (c) => { if (body.length < 64_000) body += c; });
    req.on('end', () => {
      appendFileSync(out, JSON.stringify({ at: new Date().toISOString(), ...JSON.parse(body || '{}') }) + '\n');
      res.writeHead(204).end();
    });
    return;
  }
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' }).end(html);
}).listen(port, '127.0.0.1', () => console.log(`iphone-check on http://127.0.0.1:${port}`));

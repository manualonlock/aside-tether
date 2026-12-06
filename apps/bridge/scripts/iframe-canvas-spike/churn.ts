/**
 * Churn probe: a phone-like WS client (acks every batch, never scrolls unless told) that records per
 * batch op histograms, bytes and repeated subtrees. Control file: one command per line, polled.
 *   node probe.ts <port> <token> <url|tab:ID> <outDir>
 * commands (write to <outDir>/cmd): close | quit | dump | scroll <node> <x> <y> | snap
 */
import { appendFileSync, readFileSync, writeFileSync, existsSync, unlinkSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { BinKind, decodeFrame, type DomNode, type DomPatch, type DomSnapshot } from '@aside-tether/protocol';
import { parseHTML } from 'linkedom';
import WebSocket from 'ws';
import { DomMirror } from '../../../client/src/domview/dom-apply.ts';

const [port, token, target, out] = process.argv.slice(2) as [string, string, string, string];
const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
let nextId = 1;
const pending = new Map<string, (m: any) => void>();
const request = (t: string, params: object) =>
  new Promise<any>((resolve, reject) => {
    const id = String(nextId++);
    pending.set(id, (m) => (m.ok === false ? reject(new Error(JSON.stringify(m.error))) : resolve(m.data)));
    ws.send(JSON.stringify({ ...params, t, id }));
  });
const log = (s: string) => {
  const line = `[${new Date().toISOString().slice(11, 19)}] ${s}`;
  console.log(line);
  appendFileSync(`${out}/probe.log`, line + '\n');
};

function newMirror() {
  const { document } = parseHTML('<!doctype html><html><head></head><body></body></html>');
  const m = new DomMirror(document as unknown as Document);
  const docs = new Map<Element, Document>();
  m.frameDocOf = (host) => {
    let d = docs.get(host);
    if (!d) docs.set(host, (d = parseHTML('<!doctype html><html><head></head><body></body></html>').document as unknown as Document));
    return d;
  };
  return { m, doc: document as unknown as Document, docs };
}
let live = newMirror();
let streamId = 0;
let tabId = '';
const count = (n: DomNode): number => 1 + (n.c ?? []).reduce((s, c) => s + count(c), 0);
let win = { batches: 0, bytes: 0, snaps: 0, ops: {} as Record<string, number>, addNodes: 0, addRoots: new Map<string, number>(), attrs: new Map<string, number>(), scrolls: [] as string[], pics: 0 };
const reset = () => (win = { batches: 0, bytes: 0, snaps: 0, ops: {}, addNodes: 0, addRoots: new Map(), attrs: new Map(), scrolls: [], pics: 0 });
const recent: any[] = [];
const describe = (n: DomNode) => `${n.n}${n.a?.class ? '.' + String(n.a.class).split(/\s+/).slice(0, 2).join('.') : ''}${n.a?.id ? '#' + n.a.id : ''}`;

ws.on('message', (data, isBinary) => {
  if (isBinary) {
    const { header, payload } = decodeFrame(new Uint8Array(data as Buffer));
    if (header.kind !== BinKind.DomSnapshot && header.kind !== BinKind.DomPatch) return;
    const json = JSON.parse(gunzipSync(payload).toString());
    win.batches++;
    win.bytes += payload.byteLength;
    if (header.kind === BinKind.DomSnapshot) {
      win.snaps++;
      live = newMirror();
      live.m.load(json as DomSnapshot);
      recent.push({ t: Date.now(), seq: header.seq, snap: true, bytes: payload.byteLength, nodes: count((json as DomSnapshot).root), scrolls: (json as DomSnapshot).scrolls });
    } else {
      const p = json as DomPatch;
      const r = live.m.apply(p);
      if (!r.ok) log('PATCH DID NOT FIT');
      for (const op of p.ops) {
        const k = op.o + (op.o === 'kids' && op.add?.some((n) => n.n === '#doc') ? '+#doc' : '');
        win.ops[k] = (win.ops[k] ?? 0) + 1;
        if (op.o === 'kids' && op.add) {
          for (const a of op.add) {
            win.addNodes += count(a);
            const key = describe(a);
            win.addRoots.set(key, (win.addRoots.get(key) ?? 0) + count(a));
          }
        }
        if (op.o === 'attr') win.attrs.set(op.k + (op.k === 'style' || op.k === 'class' ? '' : '=' + String(op.v).slice(0, 30)), (win.attrs.get(op.k) ?? 0) + 1);
        if (op.o === 'scroll') win.scrolls.push(`${op.i}:${op.x},${op.y}`);
        if (op.o === 'pic') win.pics++;
      }
      recent.push({ t: Date.now(), seq: header.seq, bytes: payload.byteLength, ops: p.ops.map((o: any) => (o.o === 'kids' ? { ...o, add: o.add?.map((a: DomNode) => ({ root: describe(a), i: a.i, nodes: count(a), json: JSON.stringify(a).slice(0, 400) })) } : o.o === 'css' || o.o === 'styles' ? { o: o.o, i: o.i, len: JSON.stringify(o).length } : o)) });
    }
    if (recent.length > 400) recent.shift();
    ws.send(JSON.stringify({ t: 'dom.ack', streamId: header.streamId, seq: header.seq }));
    return;
  }
  const m = JSON.parse(String(data));
  if (m.id && pending.has(m.id)) {
    pending.get(m.id)!(m);
    pending.delete(m.id);
  }
  if (m.t === 'dom.state') log(`dom.state ${m.status} ${m.reason ?? ''} ${JSON.stringify(m).slice(0, 200)}`);
  if (m.t === 'view.started') log(`view.started ${JSON.stringify(m).slice(0, 200)}`);
  if (m.t === 'view.stopped') log(`view.stopped ${JSON.stringify(m)}`);
});

setInterval(() => {
  const top = [...win.addRoots.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([k, v]) => `${k}×${v}`).join(' ');
  const attrs = [...win.attrs.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([k, v]) => `${k}×${v}`).join(' ');
  log(`2s: ${win.batches} batches (${win.snaps} snap) ${(win.bytes / 1024).toFixed(1)} KB ops=${JSON.stringify(win.ops)} addNodes=${win.addNodes} top=[${top}] attrs=[${attrs}] scrolls=[${win.scrolls.slice(-6).join(' ')}] pics=${win.pics}`);
  reset();
}, 2000);

setInterval(async () => {
  const f = `${out}/cmd`;
  if (!existsSync(f)) return;
  const cmds = readFileSync(f, 'utf8').split('\n').filter(Boolean);
  unlinkSync(f);
  for (const c of cmds) {
    const [k, ...a] = c.split(' ');
    log(`cmd ${c}`);
    if (k === 'dump') writeFileSync(`${out}/recent.json`, JSON.stringify(recent, null, 1));
    if (k === 'scroll') ws.send(JSON.stringify({ t: 'dom.scroll', streamId, doc: live.m.docId, node: Number(a[0]), x: Number(a[1]), y: Number(a[2]) }));
    if (k === 'snap') await request('view.mode', { mode: 'dom' });
    if (k === 'html') writeFileSync(`${out}/mirror.html`, live.doc.documentElement.outerHTML);
    if (k === 'stop') ws.send(JSON.stringify({ t: 'view.stop' }));
    if (k === 'start') {
      const st = await request('view.start', { tabId, viewport: { width: 411, height: 690, dpr: 2.6, mobile: true }, mode: 'dom' });
      streamId = st.streamId;
    }
    if (k === 'close' || k === 'quit') {
      ws.send(JSON.stringify({ t: 'view.stop' }));
      if (k === 'close') await request('tabs.close', { tabId }).catch((e) => log('close failed ' + e.message));
      setTimeout(() => process.exit(0), 300);
    }
  }
}, 500);

ws.on('open', async () => {
  ws.send(JSON.stringify({ t: 'hello', protocol: 1, token, clientVersion: '0.1.0' }));
  await new Promise((r) => setTimeout(r, 1000));
  if (target.startsWith('tab:')) tabId = target.slice(4);
  else {
    const tab = await request('tabs.create', { url: target });
    tabId = tab.tabId ?? tab.id ?? tab.targetId;
  }
  writeFileSync(`${out}/tabid`, tabId);
  log(`tab ${tabId}`);
  await new Promise((r) => setTimeout(r, 4000));
  // A bridge started a moment ago may not list the tab yet.
  for (let k = 0; ; k++) {
    try {
      const st = await request('view.start', { tabId, viewport: { width: 411, height: 690, dpr: 2.6, mobile: true }, mode: 'dom' });
      streamId = st.streamId;
      break;
    } catch (e) {
      if (k >= 10) throw e;
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
  log(`streamId ${streamId}`);
});

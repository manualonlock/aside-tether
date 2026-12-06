/**
 * F1 live check (dev only): a WebSocket client of a running bridge (`--dom`, REPL driver) that opens
 * its own tab, mirrors it into the phone's DomMirror (linkedom, frames get their own documents),
 * taps buttons inside frames, scrolls a frame window and a box in a frame, and replay-checks the
 * patched mirror against fresh snapshots. Closes its tab at the end.
 *
 *   node apps/bridge/scripts/iframe-canvas-spike/check.ts <port> <token> <url> [tap ids as frameDocId:#elementId,...]
 */
import { gunzipSync } from 'node:zlib';
import { BinKind, decodeFrame, domTextKey, type DomPatch, type DomSnapshot } from '@aside-tether/protocol';
import { parseHTML } from 'linkedom';
import WebSocket from 'ws';
import { DomMirror } from '../../../client/src/domview/dom-apply.ts';

const [port, token, url, tapsArg = '', wait = '3000'] = process.argv.slice(2);
const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
let nextId = 1;
const pending = new Map<string, (m: any) => void>();
const listeners: ((m: any) => void)[] = [];
const request = (t: string, params: object) =>
  new Promise<any>((resolve, reject) => {
    const id = String(nextId++);
    pending.set(id, (m) => (m.ok === false ? reject(new Error(JSON.stringify(m.error))) : resolve(m.data)));
    ws.send(JSON.stringify({ ...params, t, id }));
  });
const next = (pred: (m: any) => boolean, ms = 8000) =>
  new Promise<any>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timed out waiting')), ms);
    const fn = (m: any) => {
      if (!pred(m)) return;
      clearTimeout(timer);
      listeners.splice(listeners.indexOf(fn), 1);
      resolve(m);
    };
    listeners.push(fn);
  });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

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
/** Every document of a mirror as text (frames inlined at their host). */
function dump(t: ReturnType<typeof newMirror>): string {
  const walk = (el: Element): string => {
    if (el.localName === 'iframe') {
      const d = t.docs.get(el);
      return `<iframe ${el.getAttribute('class') ?? ''}>${d ? walk(d.documentElement) : ''}</iframe>`;
    }
    let s = `<${el.localName}${[...el.attributes].filter((a) => a.name !== 'data-tether').map((a) => ` ${a.name}="${a.value}"`).join('')}>`;
    for (let c = el.firstChild; c; c = c.nextSibling) {
      if (c.nodeType === 3) s += (c as Text).data;
      else if (c.nodeType === 1 && !(c as Element).hasAttribute('data-tether')) s += walk(c as Element);
    }
    return s + `</${el.localName}>`;
  };
  // The fixture's tickers change every second: a snapshot may be a tick ahead of the last patch.
  return walk(t.doc.documentElement).replace(/tick \d+/g, "tick N").replace(/\/res\/[\w-]+\/S\w+/g, "/res/STILL");
}

let live = newMirror();
let snapAt = 0;
let lastSnap: DomSnapshot | null = null;
let patches = 0;
let snapsUnasked = 0;
let streamId = 0;
const opsSeen: string[] = [];
ws.on('message', (data, isBinary) => {
  if (isBinary) {
    const { header, payload } = decodeFrame(new Uint8Array(data as Buffer));
    if (header.kind !== BinKind.DomSnapshot && header.kind !== BinKind.DomPatch) return;
    const json = JSON.parse(gunzipSync(payload).toString());
    if (header.kind === BinKind.DomSnapshot) {
      if (!pendingSnapMirror) snapsUnasked++;
      lastSnap = json;
      snapAt = Date.now();
      if (!pendingSnapMirror) live = newMirror(), live.m.load(json);
      else pendingSnapMirror(json);
    } else if (header.kind === BinKind.DomPatch) {
      patches++;
      const r = live.m.apply(json as DomPatch);
      for (const op of (json as DomPatch).ops) opsSeen.push(op.o + (op.o === 'kids' && op.add?.some((n) => n.n === '#doc') ? '+#doc' : ''));
      if (!r.ok) console.log('PATCH DID NOT FIT', JSON.stringify(json).slice(0, 300));
      for (const s of [...(r.scroll ? [{ i: 0, ...r.scroll }] : []), ...r.scrolls]) scrollsSeen.push(s);
    }
    ws.send(JSON.stringify({ t: 'dom.ack', streamId: header.streamId, seq: header.seq }));
    return;
  }
  const m = JSON.parse(String(data));
  if (m.id && pending.has(m.id)) {
    pending.get(m.id)!(m);
    pending.delete(m.id);
  }
  for (const l of [...listeners]) l(m);
});
let pendingSnapMirror: ((s: DomSnapshot) => void) | null = null;
const scrollsSeen: { i: number; x: number; y: number }[] = [];

/** A fresh snapshot, built into its own mirror (the live one goes on with patches). */
async function freshSnapshot(): Promise<ReturnType<typeof newMirror>> {
  const t = newMirror();
  const got = new Promise<void>((resolve) => {
    pendingSnapMirror = (s) => {
      t.m.load(s);
      live = newMirror();
      live.m.load(s);
      pendingSnapMirror = null;
      resolve();
    };
  });
  await request('view.mode', { mode: 'dom' });
  await got;
  return t;
}

/** `sel` is a CSS selector, or `tag~text` (the first such element whose text contains `text`). */
const query = (d: Document, sel: string): Element | null => {
  const [tag, text] = sel.split('~');
  if (text === undefined) return d.querySelector(sel);
  return [...d.querySelectorAll(tag!)].find((e) => (e.textContent ?? '').includes(text)) ?? null;
};
const findIn = (t: ReturnType<typeof newMirror>, sel: string, frameClass?: string): Element | null => {
  if (!frameClass) return query(t.doc, sel);
  for (const [host, d] of t.docs) if (host.isConnected && (host.getAttribute('id') === frameClass || host.getAttribute('class') === frameClass)) return query(d, sel);
  return null;
};

ws.on('open', async () => {
  ws.send(JSON.stringify({ t: 'hello', protocol: 1, token, clientVersion: '0.1.0' }));
  await next((m) => m.t === 'driver.state' || m.t === 'hello', 5000).catch(() => {});
  const tab = await request('tabs.create', { url });
  const tabId = tab.tabId ?? tab.id ?? tab.targetId;
  console.log('tab', tabId);
  let failed = false;
  try {
    await sleep(Number(wait));
    const started = Date.now();
    if (process.env.MODE === 'frames') {
      // Picture mode only: how many pictures arrive in 5 s.
      let n = 0;
      ws.on('message', (_d, bin) => void (bin && n++));
      await request('view.start', { tabId, viewport: { width: 411, height: 800, dpr: 2, mobile: true }, mode: 'frames' });
      await sleep(5000);
      console.log('pictures in 5 s:', n);
      return;
    }
    const st = await request('view.start', { tabId, viewport: { width: 411, height: 800, dpr: 2, mobile: true }, mode: 'dom' });
    streamId = st.streamId;
    const state = await next((m) => m.t === 'dom.state', 30000);
    console.log('dom.state', state.status, state.reason ?? '', `${Date.now() - started} ms`);
    if (state.status !== 'live') {
      // Unavailable: the phone goes back to pictures; does the bridge stop its takes?
      await request('view.mode', { mode: 'frames' });
      const shot = await new Promise<number>((resolve) => {
        const t0 = Date.now();
        ws.once('message', (_d, bin) => resolve(bin ? Date.now() - t0 : -1));
      });
      console.log('picture frame after the switch:', shot, 'ms');
      return;
    }
    await next(() => !!lastSnap, 10000).catch(() => {});
    await sleep(300);
    console.log('snapshot', lastSnap ? `${snapAt - started} ms after view.start` : 'none');
    const hosts = [...live.docs.keys()].filter((h) => h.isConnected);
    console.log('frame hosts filled:', hosts.length, hosts.map((h) => `${h.getAttribute('id') ?? '?'}: "${(live.docs.get(h)!.body?.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 40)}"`).join(' | '));
    console.log('placeholders:', live.doc.querySelectorAll('[data-tether-box]').length);
    for (const h of hosts) {
      const bs = [...live.docs.get(h)!.querySelectorAll('button')].map((b) => (b.textContent ?? '').trim()).filter(Boolean);
      if (bs.length) console.log(`buttons in ${h.getAttribute('id')}:`, JSON.stringify(bs.slice(0, 8)));
    }
    // Taps: "hostId:#elementId" inside a frame, or "#id" in the page.
    for (const spec of tapsArg.split(',').filter(Boolean)) {
      const [frame, sel] = spec.includes(':') ? spec.split(':') : [undefined, spec];
      const el = findIn(live, sel!, frame);
      const node = el ? live.m.idOf(el) : undefined;
      if (!el || node === undefined) {
        console.log('TAP', spec, 'not found');
        failed = true;
        continue;
      }
      // The element or its frame document as the phone shows it (an expander changes aria-expanded, not text).
      const view = () => {
        const e = findIn(live, sel!, frame);
        return e ? (e.ownerDocument.body?.outerHTML ?? '') : '';
      };
      const before = view();
      const t0 = Date.now();
      ws.send(JSON.stringify({ t: 'dom.tap', streamId, doc: live.m.docId, node, fx: 0.5, fy: 0.5, text: domTextKey(el), tap: nextId++ }));
      const ans = await next((m) => m.t === 'dom.tapped', 8000);
      let changed = '';
      for (let k = 0; k < 40 && !changed; k++) {
        await sleep(50);
        const now = view();
        if (now !== before) changed = (findIn(live, sel!, frame)?.textContent ?? '').trim().slice(0, 40) + ` (frame document changed, ${now.length - before.length >= 0 ? '+' : ''}${now.length - before.length} chars)`;
      }
      console.log('TAP', spec, `node ${node}`, ans.ok ? 'ok' : `refused ${ans.reason}`, `→ "${changed || '(no change)'}" in ${Date.now() - t0} ms`);
      if (!ans.ok || !changed) failed = true;
    }
    // Scroll a frame window and a box inside a frame; the laptop must report the same positions in a fresh snapshot.
    const sd = [...live.docs.entries()].find(([h]) => h.getAttribute('id') === 'sd');
    const same = [...live.docs.entries()].find(([h]) => h.getAttribute('id') === 'same');
    const scrollChecks: [number, number][] = [];
    if (sd) {
      const di = live.m.idOf(sd[1])!;
      ws.send(JSON.stringify({ t: 'dom.scroll', streamId, doc: live.m.docId, node: di, x: 0, y: 150 }));
      scrollChecks.push([di, 150]);
    }
    const box = same?.[1].getElementById('box');
    if (box) {
      const bi = live.m.idOf(box)!;
      ws.send(JSON.stringify({ t: 'dom.scroll', streamId, doc: live.m.docId, node: bi, x: 0, y: 40 }));
      scrollChecks.push([bi, 40]);
    }
    const xbox = [...live.docs.entries()].find(([h]) => h.getAttribute('id') === 'xsame')?.[1].getElementById('box');
    if (xbox) {
      const bi = live.m.idOf(xbox)!;
      ws.send(JSON.stringify({ t: 'dom.scroll', streamId, doc: live.m.docId, node: bi, x: 0, y: 30 }));
      scrollChecks.push([bi, 30]);
    }
    await sleep(1500);
    const echo = scrollsSeen.filter((s) => scrollChecks.some(([i]) => i === s.i));
    console.log('scroll echoes from the laptop:', echo.length);
    // Replay check: the patched mirror equals fresh snapshots (frames tick every second).
    let equal = 0;
    let diffs = 0;
    const p0 = patches;
    for (let k = 0; k < 5; k++) {
      await sleep(1100);
      const a = dump(live);
      const fresh = await freshSnapshot();
      const ss = lastSnap!.scrolls ?? [];
      if (k === 0) for (const [i, y] of scrollChecks) console.log(`laptop scroll of ${i}:`, JSON.stringify(ss.find((s) => s.i === i) ?? 'none'), `(asked ${y})`);
      const b = dump(fresh);
      if (a === b) equal++;
      else {
        diffs++;
        let j = 0;
        while (j < a.length && a[j] === b[j]) j++;
        console.log('DIFF at', j, '\n live:', a.slice(j - 80, j + 120), '\n snap:', b.slice(j - 80, j + 120));
      }
    }
    console.log(`replay: ${equal}/${equal + diffs} snapshots equal the patched mirror (${patches - p0} patches between them, ${patches} total)`);
    const kinds: Record<string, number> = {};
    for (const o of opsSeen) kinds[o] = (kinds[o] ?? 0) + 1;
    console.log('ops seen:', JSON.stringify(kinds), `· snapshots the check did not ask for: ${snapsUnasked}`);
    if (diffs) failed = true;
  } catch (e) {
    console.log('ERROR', (e as Error).message);
    failed = true;
  } finally {
    ws.send(JSON.stringify({ t: 'view.stop' }));
    await request('tabs.close', { tabId }).catch((e) => console.log('close failed', e.message));
    console.log(failed ? 'RESULT: FAIL' : 'RESULT: OK');
    ws.close();
    setTimeout(() => process.exit(0), 200);
  }
});

/**
 * F2 live check (dev only): a WebSocket client of a running bridge (`--dom`, REPL driver) that opens
 * its own tab, mirrors it into the phone's DomMirror (linkedom) and watches the canvas/video
 * pictures: how often each placeholder gets one, whether it is read back or cropped from the
 * viewport shot, that every still serves as image/jpeg from /res, and that a shot crop follows a
 * window scroll. Closes its tab at the end (KEEP=1 leaves it open and prints its id).
 *
 *   node apps/bridge/scripts/iframe-canvas-spike/check-f2.ts <port> <token> <url> [seconds] [scrollY]
 */
import { gunzipSync } from 'node:zlib';
import { BinKind, decodeFrame, type DomOp, type DomPatch, type DomPic, type DomSnapshot } from '@aside-tether/protocol';
import { parseHTML } from 'linkedom';
import WebSocket from 'ws';
import { DomMirror } from '../../../client/src/domview/dom-apply.ts';

const [port, token, url, secs = '10', scrollY = '300'] = process.argv.slice(2);
/** `close <tabId>`: only close a tab this script left open (KEEP=1). */
const closeOnly = url === 'close' ? secs : null;
const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
let nextId = 1;
const pending = new Map<string, (m: any) => void>();
const request = (t: string, params: object) =>
  new Promise<any>((resolve, reject) => {
    const id = String(nextId++);
    pending.set(id, (m) => (m.ok === false ? reject(new Error(JSON.stringify(m.error))) : resolve(m.data)));
    ws.send(JSON.stringify({ ...params, t, id }));
  });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const { document } = parseHTML('<!doctype html><html><head></head><body></body></html>');
const mirror = new DomMirror(document as unknown as Document);
const frameDocs = new Map<Element, Document>();
mirror.frameDocOf = (host) => {
  let d = frameDocs.get(host);
  if (!d) frameDocs.set(host, (d = parseHTML('<!doctype html><html><head></head><body></body></html>').document as unknown as Document));
  return d;
};
/** Pictures per node id: when, and what. */
const pics = new Map<number, { at: number; pic: DomPic }[]>();
let snapAt = 0;
let streamId = 0;
const note = (i: number, pic: DomPic | null | undefined) => {
  if (!pic) return;
  let l = pics.get(i);
  if (!l) pics.set(i, (l = []));
  l.push({ at: Date.now(), pic });
};
const walkPics = (n: DomSnapshot['root']) => {
  if (n.pic) note(n.i, n.pic);
  for (const c of n.c ?? []) walkPics(c);
};

ws.on('message', (data, isBinary) => {
  if (isBinary) {
    const { header, payload } = decodeFrame(new Uint8Array(data as Buffer));
    if (header.kind !== BinKind.DomSnapshot && header.kind !== BinKind.DomPatch) return;
    const json = JSON.parse(gunzipSync(payload).toString());
    if (header.kind === BinKind.DomSnapshot) {
      snapAt ||= Date.now();
      mirror.load(json as DomSnapshot);
      walkPics((json as DomSnapshot).root);
    } else {
      const r = mirror.apply(json as DomPatch);
      if (!r.ok) console.log('PATCH DID NOT FIT');
      for (const op of (json as DomPatch).ops as DomOp[]) if (op.o === 'pic') note(op.i, op.pic);
    }
    ws.send(JSON.stringify({ t: 'dom.ack', streamId: header.streamId, seq: header.seq }));
    return;
  }
  const m = JSON.parse(String(data));
  if (m.id && pending.has(m.id)) {
    pending.get(m.id)!(m);
    pending.delete(m.id);
  }
  if (m.t === 'log' || m.t === 'notice') console.log('bridge:', JSON.stringify(m).slice(0, 200));
});

/** The placeholders of the mirror, by the page's element id (or `#n` when it has none). */
const boxes = () => [...document.querySelectorAll('[data-tether-box]')].map((el, k) => ({ el, name: el.getAttribute('id') ?? `${el.getAttribute('data-tether-box')}#${k}`, id: mirror.idOf(el)! }));

function report(from: number, to: number, label: string) {
  console.log(`--- ${label} (${((to - from) / 1000).toFixed(1)} s)`);
  for (const b of boxes()) {
    const l = (pics.get(b.id) ?? []).filter((p) => p.at >= from && p.at <= to);
    const kind = l.length ? (l.at(-1)!.pic.crop ? `shot crop ${JSON.stringify(l.at(-1)!.pic.crop)}` : 'read back') : 'none';
    const gaps = l.slice(1).map((p, k) => p.at - l[k]!.at);
    const minGap = gaps.length ? Math.min(...gaps) : 0;
    console.log(`${b.name.padEnd(10)} ${b.el.getAttribute('data-tether-box')!.padEnd(7)} ${String(l.length).padStart(3)} pics, ${(l.length / ((to - from) / 1000)).toFixed(2)}/s, min gap ${minGap} ms, ${kind}, painted=${b.el.hasAttribute('data-tether-pic')}`);
  }
}

ws.on('open', async () => {
  ws.send(JSON.stringify({ t: 'hello', protocol: 1, token, clientVersion: '0.1.0' }));
  await sleep(500);
  if (closeOnly) {
    await request('tabs.close', { tabId: closeOnly }).then(() => console.log('closed', closeOnly), (e) => console.log('close failed', e.message));
    return process.exit(0);
  }
  const tab = await request('tabs.create', { url });
  const tabId = tab.tabId ?? tab.id ?? tab.targetId;
  console.log('tab', tabId);
  let failed = false;
  try {
    await sleep(2500);
    const t0 = Date.now();
    const st = await request('view.start', { tabId, viewport: { width: 411, height: 800, dpr: 2, mobile: true }, mode: 'dom' });
    streamId = st.streamId;
    await sleep(Number(secs) * 1000);
    const t1 = Date.now();
    console.log('snapshot', snapAt ? `${snapAt - t0} ms after view.start` : 'NONE');
    report(t0, t1, 'at the top');
    // Every still the phone was given serves as a JPEG with the sandbox headers (the latest ones; older versions may be gone).
    let served = 0;
    let bad = 0;
    let bytes = 0;
    for (const l of pics.values()) {
      const r = await fetch(`http://127.0.0.1:${port}${l.at(-1)!.pic.src}`);
      const b = Buffer.from(await r.arrayBuffer());
      if (r.status === 200 && r.headers.get('content-type') === 'image/jpeg' && r.headers.get('content-security-policy') === 'sandbox' && r.headers.get('x-content-type-options') === 'nosniff' && b[0] === 0xff && b[1] === 0xd8) {
        served++;
        bytes += b.length;
      } else bad++;
    }
    console.log(`latest stills served: ${served} ok (${Math.round(bytes / Math.max(1, served) / 1024)} KB avg), ${bad} bad`);
    if (bad) failed = true;
    // TAP=fx,fy: a plain tap on the first canvas goes to the laptop as a click (a chart's legend), and its still changes.
    if (process.env.TAP) {
      const [fx, fy] = process.env.TAP.split(',').map(Number);
      const c = boxes().find((b) => b.el.getAttribute('data-tether-box') === 'canvas');
      if (c) {
        const n0 = pics.get(c.id)?.length ?? 0;
        const tapped = new Promise<any>((resolve) => ws.on('message', (d, bin) => !bin && JSON.parse(String(d)).t === 'dom.tapped' && resolve(JSON.parse(String(d)))));
        const at = Date.now();
        ws.send(JSON.stringify({ t: 'dom.tap', streamId, doc: mirror.docId, node: c.id, fx, fy, text: '', tap: 1 }));
        const ans = await tapped;
        await sleep(2500);
        const after = pics.get(c.id) ?? [];
        console.log(`tap on ${c.name}: ${ans.ok ? 'clicked' : 'refused ' + ans.reason}; ${after.length - n0} new stills, first ${after[n0] ? after[n0]!.at - at : '-'} ms after the tap`);
        if (!ans.ok || after.length === n0) failed = true;
      }
    }
    if (Number(scrollY) > 0) {
      const before = new Map(boxes().map((b) => [b.id, pics.get(b.id)?.at(-1)?.pic.crop?.[1]]));
      ws.send(JSON.stringify({ t: 'dom.scroll', streamId, doc: mirror.docId, node: 0, x: 0, y: Number(scrollY) }));
      await sleep(6000);
      report(t1, Date.now(), `after scrolling the window to y=${scrollY}`);
      for (const b of boxes()) {
        const was = before.get(b.id);
        const now = pics.get(b.id)?.at(-1)?.pic.crop?.[1];
        if (was !== undefined && now !== undefined) console.log(`${b.name}: crop y ${was} → ${now} (moved ${was - now}, want ${scrollY})`);
      }
    }
  } catch (e) {
    console.log('ERROR', (e as Error).message);
    failed = true;
  } finally {
    ws.send(JSON.stringify({ t: 'view.stop' }));
    if (process.env.KEEP) console.log('KEEP tab', tabId);
    else await request('tabs.close', { tabId }).catch((e) => console.log('close failed', e.message));
    console.log(failed ? 'RESULT: FAIL' : 'RESULT: OK');
    ws.close();
    setTimeout(() => process.exit(0), 200);
  }
});

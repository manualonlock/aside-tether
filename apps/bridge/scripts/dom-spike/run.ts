// M16 Phase 0 spike: measure DOM mirroring over the stock `aside mcp` REPL.
//   node apps/bridge/scripts/dom-spike/run.ts --profile <id> --site name=url [--site …] [--seconds 10]
// Opens each URL in a bridge-owned background tab at 390×844, then measures:
//   JPEG baseline, snapshot size/time, idle and scrolling patch rate, a patch-replay correctness check,
//   and the stdio cost of 1 MB / 5 MB REPL results. Prints numbers only (no page content).
import { gzipSync } from 'node:zlib';
import { parseArgs } from 'node:util';
import { McpStdioClient } from '../../src/browser/mcp-stdio.ts';
import { tetherDomTake } from './helper.mjs';

const MARK = '@@SPIKE@@';
const { values } = parseArgs({
  options: {
    profile: { type: 'string' },
    site: { type: 'string', multiple: true },
    seconds: { type: 'string', default: '10' },
    settle: { type: 'string', default: '5000' },
    bin: { type: 'string', default: 'aside' },
  },
});
const seconds = Number(values.seconds);
const sites = (values.site ?? []).map((s) => {
  const eq = s.indexOf('=');
  return { name: s.slice(0, eq), url: s.slice(eq + 1) };
});
if (!sites.length) throw new Error('pass --site name=url');

const mcp = await McpStdioClient.start(values.bin, ['mcp', ...(values.profile ? ['--profile', values.profile] : [])]);
async function exec(code: string, title: string, timeoutMs = 60_000): Promise<{ parts: string[]; ms: number; bytes: number }> {
  const t0 = performance.now();
  const r = await mcp.callTool('repl', { title, code }, timeoutMs);
  const ms = performance.now() - t0;
  const text = r.content.filter((c) => c.type === 'text').map((c) => c.text ?? '').join('\n');
  if (r.isError || /^Error: /m.test(text)) throw new Error(text.slice(0, 400));
  const parts = text.split('\n').filter((l) => l.startsWith(MARK)).map((l) => l.slice(MARK.length));
  return { parts, ms, bytes: text.length };
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const kb = (n: number) => Math.round(n / 102.4) / 10;
const pct = (xs: number[], p: number) => {
  if (!xs.length) return 0;
  const s = [...xs].sort((a, b) => a - b);
  return Math.round(s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))]!);
};

await exec(`globalThis.__dspk = { take: ${tetherDomTake.toString()}, pages: {} }; console.log('${MARK}ok');`, 'DOM spike setup');

// ---------- mirror model in Node: apply patches, compare with a fresh snapshot ----------
type N = { i: number; n: string; a?: Record<string, string>; v?: string; c?: N[]; box?: number[]; p?: unknown };
class Mirror {
  byId = new Map<number, N>();
  root: N | null = null;
  missing = 0;
  load(root: N) {
    this.byId.clear();
    this.root = root;
    this.reg(root);
  }
  reg(n: N) {
    this.byId.set(n.i, n);
    for (const k of n.c ?? []) this.reg(k);
  }
  apply(ops: any[]) {
    for (const op of ops) {
      if (op.o === 'scroll') continue;
      const t = this.byId.get(op.i);
      if (!t) {
        this.missing++;
        continue;
      }
      if (op.o === 'kids') {
        for (const a of op.add ?? []) this.reg(a);
        t.c = op.ids.map((id: number) => this.byId.get(id) ?? (this.missing++, { i: id, n: '?' }));
        if (!t.c!.length) delete t.c;
      } else if (op.o === 'attr') {
        t.a ??= {};
        if (op.v === null) delete t.a[op.k];
        else t.a[op.k] = op.v;
      } else if (op.o === 'text' || op.o === 'css') t.v = op.v;
    }
  }
}
function canon(n: N): unknown {
  const a = n.a ? Object.fromEntries(Object.entries(n.a).sort(([x], [y]) => (x < y ? -1 : 1))) : undefined;
  return [n.i, n.n, a && Object.keys(a).length ? a : undefined, n.v, (n.c ?? []).map(canon)];
}
function diffCount(x: N, y: N): number {
  if (x.i !== y.i || x.n !== y.n || x.v !== y.v || JSON.stringify(canon({ ...x, c: [] })) !== JSON.stringify(canon({ ...y, c: [] }))) return 1;
  const xc = x.c ?? [];
  const yc = y.c ?? [];
  if (xc.length !== yc.length || xc.some((k, j) => k.i !== yc[j]!.i)) return 1;
  let d = 0;
  for (let j = 0; j < xc.length; j++) d += diffCount(xc[j]!, yc[j]!);
  return d;
}

// ---------- large results over stdio ----------
const big: Record<string, number> = {};
for (const mb of [1, 5]) {
  const r = await exec(`{ const s = 'x'.repeat(${mb * 1_000_000}); console.log('${MARK}' + s); }`, `DOM spike ${mb} MB`, 60_000);
  big[`${mb}MB_ms`] = Math.round(r.ms);
}
console.log('stdio', JSON.stringify(big));

// ---------- per site ----------
for (const site of sites) {
  const out: Record<string, unknown> = { site: site.name };
  try {
    await exec(
      `{ const p = await openTab(${JSON.stringify(site.url)}); await p.setViewportSize({ width: 390, height: 844 });
         __dspk.pages[${JSON.stringify(site.name)}] = p; console.log('${MARK}ok'); }`,
      `DOM spike open ${site.name}`,
    );
    await sleep(Number(values.settle));
    const P = `__dspk.pages[${JSON.stringify(site.name)}]`;

    // JPEG baseline (quality 60 = TETHER_JPEG_QUALITY default), transferred as base64 like the bridge does.
    const jpeg: number[] = [];
    const jpegMs: number[] = [];
    for (let k = 0; k < 3; k++) {
      const r = await exec(`{ const b = await ${P}.screenshot({ type: 'jpeg', quality: 60 }); console.log('${MARK}' + b.length); console.log('${MARK}' + b.toString('base64')); }`, 'DOM spike jpeg');
      jpeg.push(Number(r.parts[0]));
      jpegMs.push(r.ms);
    }
    const jpegAvg = jpeg.reduce((a, b) => a + b, 0) / jpeg.length;
    out.jpeg = { kb: kb(jpegAvg), rtt_ms: pct(jpegMs, 50), kbps_at_15fps: Math.round((jpegAvg * 15) / 1024) };

    // Snapshot
    const snaps: { raw: number; gz: number; rtt: number; inPage: number }[] = [];
    let snap: any;
    for (let k = 0; k < 3; k++) {
      const r = await exec(`console.log('${MARK}' + await ${P}.evaluate(__dspk.take, { snap: true }))`, 'DOM spike snapshot', 60_000);
      const raw = r.parts[0]!;
      snap = JSON.parse(raw);
      snaps.push({ raw: raw.length, gz: gzipSync(raw).length, rtt: r.ms, inPage: snap.stats.ms });
    }
    out.snapshot = {
      raw_kb: kb(snaps[2]!.raw),
      gzip_kb: kb(snaps[2]!.gz),
      rtt_ms: pct(snaps.map((s) => s.rtt), 50),
      in_page_ms: pct(snaps.map((s) => s.inPage), 50),
      stats: snap.stats,
    };
    const mirror = new Mirror();
    mirror.load(snap.root);
    let rev = snap.rev as number;
    let doc = snap.doc as number;

    // Patch loops: idle, then scrolling. 150 ms start-to-start, like the planned pacing.
    for (const phase of ['idle', 'scroll'] as const) {
      const sizes: number[] = [];
      const rtts: number[] = [];
      let snapsTaken = 0;
      let ops = 0;
      const end = Date.now() + seconds * 1000;
      while (Date.now() < end) {
        const t0 = Date.now();
        const pre = phase === 'scroll' ? `await ${P}.mouse.move(195, 420); await ${P}.mouse.wheel(0, 350);` : '';
        const r = await exec(`{ ${pre} console.log('${MARK}' + await ${P}.evaluate(__dspk.take, { ack: ${rev} })); }`, 'DOM spike take');
        const raw = r.parts[0]!;
        const m = JSON.parse(raw);
        rtts.push(r.ms);
        if (m.doc !== doc || m.k === 'snap') {
          snapsTaken++;
          doc = m.doc;
          mirror.load(m.root);
        } else if (m.k === 'patch') {
          mirror.apply(m.ops);
          ops += m.ops.length;
        }
        if (m.k !== 'none') sizes.push(gzipSync(raw).length);
        rev = m.rev;
        const wait = 150 - (Date.now() - t0);
        if (wait > 0) await sleep(wait);
      }
      const total = sizes.reduce((a, b) => a + b, 0);
      out[phase] = {
        takes: rtts.length,
        nonempty: sizes.length,
        resnaps: snapsTaken,
        ops,
        gzip_kbps: Math.round((total / seconds / 1024) * 10) / 10,
        max_patch_gzip_kb: kb(Math.max(0, ...sizes)),
        rtt_p50: pct(rtts, 50),
        rtt_p95: pct(rtts, 95),
      };
    }

    // Correctness: last patch + fresh snapshot in one synchronous call; mirror must equal the snapshot.
    const v = JSON.parse((await exec(`console.log('${MARK}' + await ${P}.evaluate(__dspk.take, { ack: ${rev}, verify: true }))`, 'DOM spike verify', 60_000)).parts[0]!);
    if (v.patch.k === 'patch') mirror.apply(v.patch.ops);
    else if (v.patch.k === 'snap') mirror.load(v.patch.root);
    out.verify = { diff_nodes: diffCount(mirror.root!, v.snap.root), missing_refs: mirror.missing, patch_kind: v.patch.k };
  } catch (e) {
    out.error = String((e as Error).message).slice(0, 300);
  } finally {
    try {
      await exec(`{ const p = __dspk.pages[${JSON.stringify(site.name)}]; if (p) await closeTab(p); delete __dspk.pages[${JSON.stringify(site.name)}]; console.log('${MARK}ok'); }`, 'DOM spike close');
    } catch {}
  }
  console.log(JSON.stringify(out));
}
mcp.close();

/**
 * HTML mode (M16): every URL in a DOM batch becomes a bridge capability URL before it leaves the
 * Mac. The phone's mirror frame has no cookies and a deny-by-default CSP, so it can only load what
 * the bridge registered (`/res/<runKey>/<id>`, see resources.ts), `data:` URLs and `#fragments`.
 *
 * Absolute http(s) URLs (attributes, `srcset`, CSS `url()` and `@import`) are resolved against the
 * document's base and registered; so are `blob:` images (read inside the page when served); oversized
 * `data:` URLs are dropped with a `data-tether-placeholder` marker; any other scheme is dropped.
 * Links are inert in v1, so `<a href>` goes away. This is not the security boundary (the phone's
 * sanitizer and the frame's sandbox and CSP are), it is what makes resources load at all.
 *
 * F1: a frame's document (`#doc`) has its own base (`b`). Its subtree resolves against it, and the
 * base of every node under it is remembered (`noteBase`) for later ops that name those nodes. A
 * frame host's own `src`, `srcdoc`, `sandbox`, `allow` and `name` never leave the Mac.
 */
import type { DomNode, DomOp } from '@aside-tether/protocol';

export type ResourceKind = 'css' | 'asset';

export interface RewriteCtx {
  /** Base URL of the document (`document.baseURI`). */
  base: string;
  /**
   * Register an absolute http(s) or `blob:` URL; returns its capability path, or null when it cannot be served.
   * `warm`: a stylesheet the page loads (`<link rel=stylesheet>`, `@import`), worth fetching before the phone asks.
   */
  register: (url: string, kind: ResourceKind, warm?: boolean) => string | null;
  /** Tag of a node the phone already has (patches name nodes by id only). */
  tagOf: (id: number) => string | undefined;
  /** Remember the tag of a node that is being sent. */
  noteTag: (id: number, tag: string) => void;
  /** F1: the base of a node inside a frame document (undefined: the page's `base`). */
  baseOf?: (id: number) => string | undefined;
  /** F1: remember the base of a node inside a frame document. */
  noteBase?: (id: number, base: string) => void;
  /** `data:` URLs longer than this become placeholders. */
  maxDataUrl?: number;
}

const MAX_DATA_URL = 256 * 1024;
/** Attributes that only point somewhere the mirror never goes (navigation, forms, pings, plugins). */
const DROP = new Set(['action', 'formaction', 'ping', 'manifest', 'codebase', 'archive', 'cite', 'longdesc', 'srcdoc', 'integrity', 'nonce', 'target', 'download']);
const PLACEHOLDER = 'data-tether-placeholder';
/** A frame host's attributes that would load, name or empower something: the phone's frame has none. */
const FRAME_DROP = new Set(['src', 'srcdoc', 'sandbox', 'allow', 'name', 'allowfullscreen', 'allowpaymentrequest', 'csp', 'credentialless', 'loading', 'referrerpolicy', 'fetchpriority', 'browsingtopics']);

type Url = { ok: true; value: string } | { ok: false; placeholder: boolean };

/** One URL as the mirror may use it. */
export function rewriteUrl(raw: string, ctx: Pick<RewriteCtx, 'base' | 'register' | 'maxDataUrl'>, kind: ResourceKind = 'asset', warm = false): Url {
  const s = raw.trim();
  if (!s) return { ok: false, placeholder: false };
  if (s.startsWith('#')) return { ok: true, value: s };
  if (/^data:/i.test(s)) return s.length <= (ctx.maxDataUrl ?? MAX_DATA_URL) ? { ok: true, value: s } : { ok: false, placeholder: true };
  if (/^blob:/i.test(s)) {
    // The bytes live in the laptop page: /res reads them there (resources.ts). Images only.
    const path = kind === 'asset' ? ctx.register(s, kind) : null;
    return path ? { ok: true, value: path } : { ok: false, placeholder: true };
  }
  let u: URL;
  try {
    u = new URL(s, ctx.base);
  } catch {
    return { ok: false, placeholder: false };
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return { ok: false, placeholder: false };
  const hash = u.hash;
  u.hash = '';
  const path = ctx.register(u.href, kind, warm);
  return path ? { ok: true, value: path + hash } : { ok: false, placeholder: true };
}

/** `srcset` / `imagesrcset`: each candidate's URL rewritten, candidates that cannot load dropped. */
export function rewriteSrcset(v: string, ctx: Pick<RewriteCtx, 'base' | 'register' | 'maxDataUrl'>): string | null {
  const out: string[] = [];
  let pos = 0;
  while (pos < v.length) {
    while (pos < v.length && /[\s,]/.test(v[pos]!)) pos++;
    if (pos >= v.length) break;
    let end = pos;
    while (end < v.length && !/\s/.test(v[end]!)) end++;
    let url = v.slice(pos, end);
    pos = end;
    let descriptor = '';
    if (url.endsWith(',')) url = url.replace(/,+$/, '');
    else {
      // Descriptors run to the next comma outside parentheses.
      let depth = 0;
      const start = pos;
      while (pos < v.length && (v[pos] !== ',' || depth > 0)) {
        if (v[pos] === '(') depth++;
        else if (v[pos] === ')') depth = Math.max(0, depth - 1);
        pos++;
      }
      descriptor = v.slice(start, pos).trim();
      pos++;
    }
    const r = rewriteUrl(url, ctx);
    if (r.ok) out.push(descriptor ? `${r.value} ${descriptor}` : r.value);
  }
  return out.length ? out.join(', ') : null;
}

const CSS_URL = /url\(\s*(?:"((?:[^"\\\n]|\\.)*)"|'((?:[^'\\\n]|\\.)*)'|([^)"'\s]*))\s*\)/gi;
const CSS_IMPORT = /@import\s+(["'])((?:(?!\1)[^\\\n]|\\.)*)\1/gi;
const unescapeCss = (s: string) => s.replace(/\\([0-9a-fA-F]{1,6}\s?|[^])/g, (_m, c: string) => (/^[0-9a-fA-F]/.test(c) ? String.fromCodePoint(Math.min(0x10ffff, parseInt(c, 16)) || 0xfffd) : c));
/** A CSS string token (JSON escapes are not CSS escapes). */
const cssQuote = (s: string) => '"' + s.replace(/[\\"]/g, '\\$&').replace(/[\n\r\f]/g, (c) => '\\' + c.charCodeAt(0).toString(16) + ' ') + '"';

/**
 * P-cache-res M4: offsets of the `@import` rules a browser loads, the only ones whose stylesheet is
 * warmed: at the top of a stylesheet, before any other rule (only @charset and, before the first
 * @import, @layer statements may come first), never text inside a comment, a string or a block.
 */
function realImports(css: string): Set<number> {
  const at = new Set<number>();
  const n = css.length;
  let i = 0;
  let imported = false;
  for (;;) {
    // Whitespace, comments and the CDO/CDC tokens between rules.
    for (;;) {
      while (i < n && /\s/.test(css[i]!)) i++;
      if (css.startsWith('/*', i)) {
        const end = css.indexOf('*/', i + 2);
        i = end < 0 ? n : end + 2;
      } else if (css.startsWith('<!--', i)) i += 4;
      else if (css.startsWith('-->', i)) i += 3;
      else break;
    }
    const rule = /^@(charset|layer|import)(?![\w-])/i.exec(css.slice(i, i + 9))?.[1]?.toLowerCase();
    if (!rule || (rule === 'layer' && imported)) return at;
    const start = i;
    // The statement ends at a `;` outside strings, comments and parentheses; a block ends the prelude.
    let depth = 0;
    for (i += rule.length + 1; i < n; i++) {
      const ch = css[i];
      if (ch === '"' || ch === "'") {
        for (i++; i < n && css[i] !== ch && css[i] !== '\n'; i++) if (css[i] === '\\') i++;
      } else if (ch === '/' && css[i + 1] === '*') {
        const end = css.indexOf('*/', i + 2);
        i = end < 0 ? n : end + 1;
      } else if (ch === '\\') i++;
      else if (ch === '(') depth++;
      else if (ch === ')') depth = Math.max(0, depth - 1);
      else if (depth === 0 && (ch === ';' || ch === '{' || ch === '}')) break;
    }
    if (i >= n || css[i] !== ';') {
      // A statement cut off at the end still counts (the browser closes it); a block does not.
      if (i >= n && rule === 'import') at.add(start);
      return at;
    }
    if (rule === 'import') {
      at.add(start);
      imported = true;
    }
    i++;
  }
}

/** CSS text with every `url()` and `@import` resolved against `base` and rewritten. */
export function rewriteCss(css: string, base: string, ctx: Pick<RewriteCtx, 'register' | 'maxDataUrl'>, inline = false): string {
  const c = { ...ctx, base };
  // An inline style is a declaration list: no @import in it is ever loaded.
  const imports = !inline && css.includes('@') ? realImports(css) : null;
  const urls = css.replace(CSS_URL, (_m, dq: string | undefined, sq: string | undefined, bare: string | undefined, offset: number, all: string) => {
    const raw = unescapeCss(dq ?? sq ?? bare ?? '');
    // `@import url(…)` loads CSS, every other url() an image or a font.
    const before = all.slice(Math.max(0, offset - 16), offset);
    const imp = /@import\s*$/i.exec(before);
    const kind = imp ? 'css' : 'asset';
    return `url(${cssQuote(cssTarget(raw, c, kind, !!imp && !!imports?.has(offset - before.length + imp.index)))})`;
  });
  // After url(): the rewritten `@import url("/res/…")` must not be resolved a second time.
  const imports2 = !inline && urls.includes('@') ? realImports(urls) : null;
  return urls.replace(CSS_IMPORT, (_m, _q, url: string, offset: number) => `@import url(${cssQuote(cssTarget(unescapeCss(url), c, 'css', !!imports2?.has(offset)))})`);
}

function cssTarget(raw: string, ctx: Pick<RewriteCtx, 'base' | 'register' | 'maxDataUrl'>, kind: ResourceKind, warm = false): string {
  const r = rewriteUrl(raw, ctx, kind, warm);
  // An empty data: URL keeps the declaration valid and loads nothing.
  return r.ok ? r.value : 'data:,';
}

const placeholderWanted = new WeakSet<object>();

/** undefined: unchanged; null: remove the attribute; a string: the new value. */
function rewriteAttr(tag: string, name: string, value: string, ctx: RewriteCtx, owner?: Record<string, string>): string | null | undefined {
  const k = name.toLowerCase();
  if (DROP.has(k) || k.startsWith('on')) return null;
  if ((tag === 'iframe' || tag === 'frame') && FRAME_DROP.has(k)) return null;
  if (k === 'style') return rewriteCss(value, ctx.base, ctx, true);
  if (k === 'srcset' || k === 'imagesrcset') return rewriteSrcset(value, ctx);
  if (k === 'crossorigin') return null; // capability URLs are same-origin for the mirror
  const isLink = tag === 'a' || tag === 'area' || tag === 'svg:a';
  if (k === 'href' || k === 'xlink:href') {
    if (isLink || tag === 'base') return null; // links are inert in the mirror (a tap goes to the laptop)
    // P-cache-res M4: only a stylesheet is warmed (not a preconnect, icon or manifest <link>).
    const rel = tag === 'link' && owner ? Object.entries(owner).find(([n]) => n.toLowerCase() === 'rel')?.[1] : undefined;
    const r = rewriteUrl(value, ctx, tag === 'link' ? 'css' : 'asset', !!rel && /(^|\s)stylesheet(\s|$)/i.test(rel));
    return r.ok ? r.value : null;
  }
  if (k === 'src' || k === 'poster' || k === 'background' || k === 'data') {
    const r = rewriteUrl(value, ctx);
    if (r.ok) return r.value;
    if (r.placeholder && owner) placeholderWanted.add(owner);
    return null;
  }
  return undefined;
}

/** The context for nodes under `id` (a frame document's base, if it is in one). */
function ctxFor(id: number, ctx: RewriteCtx): RewriteCtx {
  const b = ctx.baseOf?.(id);
  return b && b !== ctx.base ? { ...ctx, base: b } : ctx;
}

/** A frame document's base, when it is one that resolves (about:srcdoc has its parent's). */
function docBase(b: string | undefined, ctx: RewriteCtx): string {
  if (!b) return ctx.base;
  try {
    const u = new URL(b);
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.href : ctx.base;
  } catch {
    return ctx.base;
  }
}

/**
 * A DomNode subtree, rewritten in place; also records the tag of every node in it (and the base of
 * every node inside a frame document). `inDoc`: the subtree is inside one.
 */
export function rewriteNode(n: DomNode, ctx: RewriteCtx, inDoc = false): void {
  if (n.n === '#doc') {
    const c = { ...ctx, base: docBase(n.b, ctx) };
    c.noteTag(n.i, n.n);
    c.noteBase?.(n.i, c.base);
    if (n.v !== undefined) n.v = rewriteCss(n.v, c.base, c);
    for (const k of n.c ?? []) rewriteNode(k, c, true);
    return;
  }
  ctx.noteTag(n.i, n.n);
  if (inDoc) ctx.noteBase?.(n.i, ctx.base);
  if (n.a) {
    const a = n.a;
    for (const k of Object.keys(a)) {
      const v = rewriteAttr(n.n, k, a[k]!, ctx, a);
      if (v === undefined) continue;
      if (v === null) delete a[k];
      else a[k] = v;
    }
    if (placeholderWanted.has(a)) {
      placeholderWanted.delete(a);
      a[PLACEHOLDER] = '';
    }
    if (!Object.keys(a).length) delete n.a;
  }
  if (n.v !== undefined && (n.n === 'style' || n.n === 'svg:style' || n.n === '#shadow')) n.v = rewriteCss(n.v, ctx.base, ctx);
  for (const c of n.c ?? []) rewriteNode(c, ctx, inDoc);
}

/** A patch's ops, rewritten in place (attribute ops need the tag the phone has for that node). */
export function rewriteOps(ops: DomOp[], ctx: RewriteCtx): void {
  for (const op of ops) {
    switch (op.o) {
      case 'kids': {
        const c = ctxFor(op.i, ctx);
        for (const n of op.add ?? []) rewriteNode(n, c, ctx.baseOf?.(op.i) !== undefined);
        break;
      }
      case 'attr': {
        if (op.v === null) break;
        const v = rewriteAttr(ctx.tagOf(op.i) ?? '', op.k, op.v, ctxFor(op.i, ctx));
        if (v !== undefined) op.v = v;
        break;
      }
      case 'css': {
        const c = ctxFor(op.i, ctx);
        op.v = rewriteCss(op.v, c.base, c);
        break;
      }
      case 'styles':
        op.v = op.v.map((s) => rewriteCss(s, ctx.base, ctx));
        break;
    }
  }
}

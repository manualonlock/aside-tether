/**
 * HTML mode (M16): what the mirror may build. The mirror frame is `sandbox="allow-same-origin"`
 * without `allow-scripts`, so page JavaScript cannot run there anyway, and its CSP allows only this
 * origin and `data:`. This is the layer in front of both: whatever the bridge sends, no script, no
 * event handler, no `javascript:` URL, no `<base>`, no plugin, no form target and no URL other than
 * a bridge capability URL (`/res/…`), a `data:` image or font, or a `#fragment` reaches the DOM.
 * Pure: no DOM access, so it runs under `node --test`.
 */

export const SVG_NS = 'http://www.w3.org/2000/svg';
export const MATH_NS = 'http://www.w3.org/1998/Math/MathML';
export const XLINK_NS = 'http://www.w3.org/1999/xlink';

/** Elements that are never built (their subtree neither). */
const DROP_TAGS = new Set([
  'script', 'noscript', 'template', 'base', 'meta', 'object', 'embed', 'applet', 'param', 'frame', 'frameset', 'portal',
  'fencedframe', 'iframe',
]);
/** Elements that show a placeholder of their size instead (DomNode.box). */
export const BOX_TAGS = new Set(['canvas', 'video', 'audio', 'iframe', 'frame', 'object', 'embed']);
const URL_ATTRS = new Set(['href', 'src', 'poster', 'background', 'xlink:href', 'lowsrc', 'dynsrc', 'usemap']);
/** Never set, whatever the value. */
const DROP_ATTRS = new Set([
  'action', 'formaction', 'method', 'formmethod', 'target', 'formtarget', 'ping', 'srcdoc', 'http-equiv', 'manifest', 'codebase', 'archive',
  'data', 'cite', 'longdesc', 'integrity', 'nonce', 'crossorigin', 'autofocus', 'contenteditable', 'download',
]);

export interface Tag {
  ns: string | null;
  local: string;
  /** As in DomNode.n, lower case for HTML. */
  name: string;
}

/**
 * A DomNode.n that may be built: `div`, `svg:path`, `math:mi`, `my-element`; null for anything else.
 * Another prefix (`o:p`, `st1:city` in Word and Outlook mail) is an inert `<span>` (B-024): its text
 * and children show, with the attributes a span may have.
 */
export function parseTag(n: string): Tag | null {
  const m = /^(?:([A-Za-z][A-Za-z0-9._-]*):)?([A-Za-z][A-Za-z0-9._-]*)$/.exec(n);
  if (!m) return null;
  // The reserved prefixes only in their canonical case (as before B-024); `SVG:a` is another prefix.
  const prefix = m[1];
  const ns = prefix === 'svg' ? SVG_NS : prefix === 'math' ? MATH_NS : null;
  if (DROP_TAGS.has(m[2]!.toLowerCase())) return null;
  if (prefix && !ns) return { ns: null, local: 'span', name: 'span' };
  const local = ns ? m[2]! : m[2]!.toLowerCase();
  return { ns, local, name: n };
}

/**
 * SMIL can point an animation at `href` and set it to anything at run time: such an element is
 * dropped whole. `attrs` are the element's attributes as sent.
 */
export function allowElement(tag: Tag, attrs: Record<string, string> | undefined): boolean {
  if (tag.ns === SVG_NS && /^(set|animate|animateMotion|animateTransform|animateColor)$/i.test(tag.local)) {
    const target = (attrs?.attributeName ?? attrs?.attributename ?? '').trim().toLowerCase();
    if (target.includes('href') || target.startsWith('on')) return false;
  }
  return true;
}

const RES = /^\/res\/[A-Za-z0-9_-]+\/[A-Za-z0-9]+(?:#[^\s]*)?$/;
const DATA_OK = /^data:(?:image\/(?:png|jpe?g|gif|webp|avif|svg\+xml|x-icon|vnd\.microsoft\.icon|bmp|apng)|font\/[a-z0-9.+-]+|application\/(?:font-woff2?|x-font-[a-z]+|font-sfnt|vnd\.ms-fontobject|octet-stream))[;,]/i;

/** A URL the mirror may load: a bridge capability URL, a `data:` image or font, or a `#fragment`. */
export function safeUrl(v: string): boolean {
  const s = v.trim();
  return s.startsWith('#') || RES.test(s) || DATA_OK.test(s) || s === 'data:,';
}

/** A srcset with only safe candidates, or null when none is left (parsed as the HTML spec does: URL, then descriptors to the next comma). */
export function safeSrcset(v: string): string | null {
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
    if (safeUrl(url) && /^[\w\s.]*$/.test(descriptor)) out.push(descriptor ? `${url} ${descriptor}` : url);
  }
  return out.length ? out.join(', ') : null;
}

/** CSS with every url() that is not safe replaced by an empty data: URL, and `@import` of anything else dropped. */
export function sanitizeCss(css: string): string {
  return css
    .replace(/url\(\s*(?:"((?:[^"\\\n]|\\.)*)"|'((?:[^'\\\n]|\\.)*)'|([^)"'\s]*))\s*\)/gi, (m, dq: string | undefined, sq: string | undefined, bare: string | undefined) => {
      const raw = (dq ?? sq ?? bare ?? '').replace(/\\(["'\\])/g, '$1');
      return safeUrl(raw) ? m : 'url("data:,")';
    })
    .replace(/@import\s+(["'])(.*?)\1/gi, (m, _q, u: string) => (safeUrl(u) ? m : '/* import dropped */'))
    // Old engines only, but never meant for a mirror.
    .replace(/expression\s*\(/gi, 'x(')
    .replace(/-moz-binding/gi, 'x-binding');
}

/** The page's `contenteditable` value (the mirror never sets the real one). */
export const EDITABLE_ATTR = 'data-tether-editable';
/** The page's own `readonly` on a form control (the mirror sets `readonly` on all of them). */
export const READONLY_ATTR = 'data-tether-readonly';
const FORM_TAGS = new Set(['input', 'textarea', 'select']);

/** The attribute the mirror uses for a page attribute (for removing it again). */
export function mirrorAttrName(tag: string, name: string): string {
  const k = name.toLowerCase();
  if (k === 'contenteditable') return EDITABLE_ATTR;
  if (k === 'readonly' && FORM_TAGS.has(tag)) return READONLY_ATTR;
  return name;
}

export interface SafeAttr {
  ns: string | null;
  name: string;
  value: string;
}

/** An attribute as the mirror may set it, or null to leave it off. `tag` as in DomNode.n. */
export function safeAttr(tag: string, name: string, value: string): SafeAttr | null {
  if (!/^[A-Za-z_][A-Za-z0-9_.:-]*$/.test(name)) return null;
  const k = name.toLowerCase();
  // The mirror is never editable itself (input goes to the laptop), but the phone needs to know
  // what is: a tap there opens the keyboard. A page's own readonly is kept apart from the mirror's.
  if (k === 'contenteditable') return { ns: null, name: EDITABLE_ATTR, value: String(value) };
  if (k === 'readonly' && FORM_TAGS.has(tag)) return { ns: null, name: READONLY_ATTR, value: '' };
  if (k.startsWith('on') || k === 'xmlns' || k.startsWith('xmlns:') || DROP_ATTRS.has(k)) return null;
  if (typeof value !== 'string') return null;
  if (k === 'style') return { ns: null, name, value: sanitizeCss(value) };
  if (k === 'srcset' || k === 'imagesrcset') {
    const v = safeSrcset(value);
    return v === null ? null : { ns: null, name, value: v };
  }
  if (k === 'href' && (tag === 'a' || tag === 'area' || tag === 'svg:a')) return null; // links are inert in v1
  if (URL_ATTRS.has(k)) {
    if (!safeUrl(value)) return null;
    return k === 'xlink:href' ? { ns: XLINK_NS, name: 'xlink:href', value: value.trim() } : { ns: null, name, value: value.trim() };
  }
  if (k === 'rel' && tag === 'link') {
    // Only stylesheets do something in a mirror; prefetch, preload, import and friends do not.
    return /\bstylesheet\b/i.test(value) ? { ns: null, name, value: 'stylesheet' } : null;
  }
  if (k.startsWith('xlink:')) return { ns: XLINK_NS, name, value };
  if (k.startsWith('xml:')) return { ns: 'http://www.w3.org/XML/1998/namespace', name, value };
  if (k.includes(':')) return null;
  return { ns: null, name, value };
}

/** F1: what a mirrored frame host may carry besides the mirror's own `sandbox` (no src, srcdoc, allow, name…). */
const FRAME_HOST_ATTRS = new Set(['class', 'id', 'style', 'width', 'height', 'title', 'frameborder', 'hidden', 'data-tether-hidden']);

/** Whether a frame host may carry this attribute at all (so that removing or invalidating it takes it off). */
export function isFrameHostAttr(name: string): boolean {
  return FRAME_HOST_ATTRS.has(String(name).toLowerCase());
}

/** An attribute of a frame host as the mirror may set it, or null to leave it off (also when removing). */
export function frameHostAttr(name: string, value: string): SafeAttr | null {
  const k = String(name).toLowerCase();
  if (!FRAME_HOST_ATTRS.has(k) || typeof value !== 'string') return null;
  if (k === 'style') return { ns: null, name: k, value: sanitizeCss(value) };
  if (k === 'width' || k === 'height' || k === 'frameborder') return /^\s*\d+(?:\.\d+)?%?\s*$/.test(value) ? { ns: null, name: k, value: value.trim() } : null;
  return { ns: null, name: k, value };
}

/** F2: a still's URL: a bridge capability URL and nothing else (no fragment, no query, no data: URL). */
const PIC_SRC = /^\/res\/[A-Za-z0-9_-]{1,64}\/[A-Za-z0-9]{1,32}$/;
const finite = (v: unknown, lo: number, hi: number): number | null => (typeof v === 'number' && Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : null);

/** M3: a bridge capability URL (`/res/<runKey>/<id>`) and nothing else: what a video's poster may show. */
export function safeResSrc(v: unknown): string | null {
  return typeof v === 'string' && PIC_SRC.test(v) ? v : null;
}

/** A canvas or video picture as the mirror shows it, or null for anything else (`pic.src` only `/res/…`, `crop` only numbers). */
export function safePic(p: unknown): { src: string; w: number; h: number; crop: [number, number, number, number] | null; clip?: [number, number, number, number] } | null {
  if (!p || typeof p !== 'object') return null;
  const o = p as Record<string, unknown>;
  if (typeof o.src !== 'string' || !PIC_SRC.test(o.src)) return null;
  const w = finite(o.w, 0, 100_000);
  const h = finite(o.h, 0, 100_000);
  if (w === null || h === null) return null;
  if (o.crop === undefined) return { src: o.src, w, h, crop: null };
  if (!Array.isArray(o.crop) || o.crop.length !== 4) return null;
  const c = [finite(o.crop[0], -1e6, 1e6), finite(o.crop[1], -1e6, 1e6), finite(o.crop[2], 1, 100_000), finite(o.crop[3], 1, 100_000)];
  if (c.some((v) => v === null)) return null;
  // The part of the box that shows the shot (a canvas a frame clips): junk is no picture at all, so
  // the page around the frame never shows in it.
  if (o.clip === undefined) return { src: o.src, w, h, crop: c as [number, number, number, number] };
  if (!Array.isArray(o.clip) || o.clip.length !== 4) return null;
  const k = [finite(o.clip[0], 0, 100_000), finite(o.clip[1], 0, 100_000), finite(o.clip[2], 0, 100_000), finite(o.clip[3], 0, 100_000)];
  if (k.some((v) => v === null)) return null;
  return { src: o.src, w, h, crop: c as [number, number, number, number], clip: k as [number, number, number, number] };
}

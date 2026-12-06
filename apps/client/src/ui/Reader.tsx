import type { ComponentChildren } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import { IconCheck, IconClose } from './icons.tsx';
import { Portal } from './RunOptions.tsx';
import { ICON_COPY } from './markdown.ts';

/** What the reader shows: a whole answer, one code block, or one table. */
export type ReaderDoc =
  | { kind: 'md'; title: string; body: ComponentChildren; copy: string }
  | { kind: 'code'; lang: string; code: string }
  | { kind: 'table'; body: ComponentChildren; copy: string };

const FONT_KEY = 'tether.readerFont';
const FONT = { md: { min: 13, max: 24, def: 17 }, code: { min: 10, max: 20, def: 13 } } as const;

function loadFont(): Record<'md' | 'code', number> {
  try {
    const v = JSON.parse(localStorage.getItem(FONT_KEY) ?? 'null') as Partial<Record<'md' | 'code', number>> | null;
    return { md: v?.md ?? FONT.md.def, code: v?.code ?? FONT.code.def };
  } catch {
    return { md: FONT.md.def, code: FONT.code.def };
  }
}

/** Readers open on top of each other (a code block inside an answer in the reader); each owns one history entry. */
let depth = 0;

/**
 * Full-screen reader for agent output: bigger type that can be resized, the whole width of the
 * phone, copy, and for code a wrap toggle and line numbers. The phone's Back button closes it.
 */
export function Reader({ doc, onClose }: { doc: ReaderDoc; onClose: () => void }) {
  const [font, setFont] = useState(loadFont);
  const [wrap, setWrap] = useState(false);
  const [copied, setCopied] = useState(false);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  const ref = useRef<HTMLDivElement>(null);
  const kind = doc.kind === 'code' ? 'code' : 'md';

  useEffect(() => {
    const level = ++depth;
    let popped = false;
    try {
      history.pushState({ ...(history.state ?? {}), tetherReader: level }, '');
    } catch {}
    const onPop = () => {
      if (((history.state as { tetherReader?: number } | null)?.tetherReader ?? 0) < level) {
        popped = true;
        closeRef.current();
      }
    };
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && level === depth && closeRef.current();
    addEventListener('popstate', onPop);
    document.addEventListener('keydown', onKey);
    ref.current?.focus();
    return () => {
      depth--;
      removeEventListener('popstate', onPop);
      document.removeEventListener('keydown', onKey);
      if (!popped && (history.state as { tetherReader?: number } | null)?.tetherReader === level) history.back();
    };
  }, []);

  // Each reader writes only its own size over what is stored now: a nested reader may have changed the other.
  const size = (d: number) =>
    setFont((f) => {
      const value = Math.min(FONT[kind].max, Math.max(FONT[kind].min, f[kind] + d));
      try {
        localStorage.setItem(FONT_KEY, JSON.stringify({ ...loadFont(), [kind]: value }));
      } catch {}
      return { ...f, [kind]: value };
    });
  const copy = async () => {
    if (await copyText(doc.kind === 'code' ? doc.code : doc.copy)) {
      setCopied(true);
      setTimeout(() => setCopied(false), 1400);
    }
  };
  const title = doc.kind === 'code' ? doc.lang || 'Code' : doc.kind === 'table' ? 'Table' : doc.title;

  return (
    <Portal>
      <div ref={ref} tabIndex={-1} class={`reader reader-${doc.kind}`} role="dialog" aria-modal="true" aria-label={title}>
        <div class="reader-bar">
          <button type="button" class="reader-btn" aria-label="Close reader" onClick={onClose}>
            <IconClose size={20} />
          </button>
          <strong class="ellipsis">{title}</strong>
          <span class="spacer" />
          <button type="button" class="reader-btn" aria-label="Smaller text" disabled={font[kind] <= FONT[kind].min} onClick={() => size(-1)}>
            <span class="aa small-a">A</span>
          </button>
          <button type="button" class="reader-btn" aria-label="Bigger text" disabled={font[kind] >= FONT[kind].max} onClick={() => size(1)}>
            <span class="aa">A</span>
          </button>
          {doc.kind === 'code' && (
            <button type="button" class={`reader-btn${wrap ? ' on' : ''}`} aria-pressed={wrap} aria-label="Wrap lines" onClick={() => setWrap((w) => !w)}>
              <WrapIcon />
            </button>
          )}
          <button type="button" class="reader-btn" aria-label={copied ? 'Copied' : 'Copy'} onClick={copy}>
            {copied ? <IconCheck size={20} /> : <span class="ico" dangerouslySetInnerHTML={{ __html: ICON_COPY }} />}
          </button>
        </div>
        <div class="reader-body" style={{ fontSize: `${font[kind]}px` }}>
          {doc.kind !== 'code' && <div class="reader-md md">{doc.body}</div>}
          {doc.kind === 'code' && <CodeLines code={doc.code} wrap={wrap} />}
        </div>
      </div>
    </Portal>
  );
}

function CodeLines({ code, wrap }: { code: string; wrap: boolean }) {
  const lines = code.replace(/\n$/, '').split('\n');
  const digits = String(lines.length).length;
  return (
    <pre class={`code-lines${wrap ? ' wrap' : ''}`} style={{ '--ln': `${digits + 1}ch` }}>
      <code>
        {lines.map((l, i) => (
          <span key={i} class="cl">
            <span class="ln" aria-hidden="true">
              {i + 1}
            </span>
            <span class="ct">{l || ' '}</span>
          </span>
        ))}
      </code>
    </pre>
  );
}

const WrapIcon = () => (
  <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
    <path d="M4 6h16M4 12h13a3 3 0 0 1 0 6h-4M4 18h5" />
    <path d="M15 16l-2 2 2 2" />
  </svg>
);

/** Clipboard write with the old execCommand path for browsers that refuse the async API. */
export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.cssText = 'position:fixed;top:0;left:0;opacity:0';
    document.body.append(ta);
    ta.select();
    let ok = false;
    try {
      ok = document.execCommand('copy');
    } catch {}
    ta.remove();
    return ok;
  }
}

/** A table as tab-separated text (pastes into a spreadsheet). */
export function tableText(table: HTMLTableElement): string {
  return [...table.rows].map((r) => [...r.cells].map((c) => (c.textContent ?? '').trim().replace(/\s+/g, ' ')).join('\t')).join('\n');
}

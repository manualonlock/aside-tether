import type { AgentOptions, HistoryImage, HistoryTurn, RunMeta, TabInfo, TrailItem } from '@aside-tether/protocol';
import type { ComponentChildren } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import type { BridgeConnection } from '../net/connection.ts';
import { formatRunCaption } from '../state/options.ts';
import { ICON_COPY, ICON_EXPAND, inlineImageNames, renderMarkdown, stripCitations } from './markdown.ts';
import { copyText, Reader, tableText, type ReaderDoc } from './Reader.tsx';
import { Portal } from './RunOptions.tsx';
import { FileCards, parseTetherContext, TabCards, type FileRef, type TabRef } from './tabs.tsx';

/** Past turns of a session from Aside's transcript: prompt, steps, images, answer. */
export function HistoryTurns({
  conn,
  turns,
  tabs,
  opts,
  sessionMeta,
  onImage,
}: {
  conn: BridgeConnection;
  turns: HistoryTurn[];
  tabs: TabInfo[];
  opts?: AgentOptions | null;
  sessionMeta?: RunMeta;
  onImage: (img: HistoryImage) => void;
}) {
  return (
    <>
      {turns.map((t) => (
        <article key={t.index} class="turn">
          <UserMessage text={t.user ?? ''} refs={t.attachments} open={tabs} captionMeta={t.index === 0 ? sessionMeta : undefined} opts={opts} />
          {(t.steps > 0 || t.notes.length > 0) &&
            (t.trail?.length || t.notes.length ? (
              <Steps
                summary={`${t.steps} step${t.steps === 1 ? '' : 's'}${t.notes.length ? ` · ${t.notes.length} note${t.notes.length === 1 ? '' : 's'}` : ''}`}
              >
                {t.trail?.length ? (
                  <Trail conn={conn} items={t.trail} onImage={onImage} />
                ) : (
                  t.notes.map((n, i) => <Markdown key={i} conn={conn} text={n} class="note md" onImage={onImage} />)
                )}
              </Steps>
            ) : (
              // An older bridge sends only the count: nothing to unfold.
              <p class="steps-plain">
                {t.steps} step{t.steps === 1 ? '' : 's'}
              </p>
            ))}
          {t.images.some((i) => !inlineImageNames(t.answer ?? '').has(i.name)) && (
            <div class="thumbs">
              {t.images.filter((i) => !inlineImageNames(t.answer ?? '').has(i.name)).map((img) => (
                <MediaThumb key={img.path} conn={conn} img={img} onOpen={() => onImage(img)} />
              ))}
            </div>
          )}
          {t.answer && <Markdown conn={conn} text={t.answer} class="bubble agent md" onImage={onImage} actions />}
        </article>
      ))}
    </>
  );
}

/**
 * The fold-out list of a turn's steps. Its open state is ours, not the browser's: the summary toggles
 * it (some phones never closed a native `<details>` again), and the body only renders while open.
 * `defaultOpen` follows the run (open while it works) until the user taps.
 */
export function Steps({ summary, defaultOpen = false, children }: { summary: ComponentChildren; defaultOpen?: boolean; children: ComponentChildren }) {
  const [userOpen, setUserOpen] = useState<boolean | null>(null);
  const open = userOpen ?? defaultOpen;
  return (
    <details class="steps" open={open}>
      <summary
        aria-expanded={open}
        onClick={(e) => {
          e.preventDefault();
          setUserOpen(!open);
        }}
      >
        <span class="steps-label">{summary}</span>
      </summary>
      {open && <div class="steps-body">{children}</div>}
    </details>
  );
}

/** Notes and tool steps in order: consecutive steps become one numbered list. Notes are Markdown like answers. */
function Trail({ conn, items, onImage }: { conn: BridgeConnection; items: TrailItem[]; onImage: (img: HistoryImage) => void }) {
  const groups: { note?: string; steps?: { n: number; text: string }[] }[] = [];
  let n = 0;
  for (const it of items) {
    if (it.kind === 'note') groups.push({ note: it.text });
    else {
      const last = groups[groups.length - 1];
      const step = { n: ++n, text: it.text };
      if (last?.steps) last.steps.push(step);
      else groups.push({ steps: [step] });
    }
  }
  return (
    <>
      {groups.map((g, i) =>
        g.note !== undefined ? (
          <Markdown key={i} conn={conn} text={g.note} class="note md" onImage={onImage} />
        ) : (
          <ol key={i} class="trail-steps" start={g.steps![0]!.n}>
            {g.steps!.map((s) => (
              <li key={s.n}>{s.text}</li>
            ))}
          </ol>
        ),
      )}
    </>
  );
}

/**
 * A user turn the way Aside shows it: attached tabs as icon cards above the bubble, and the
 * `[Context from Aside Tether]` preamble folded into those cards (and a skills caption) instead of raw text.
 */
export function UserMessage({
  text,
  refs,
  open,
  captionMeta,
  opts,
  files,
}: {
  text: string;
  refs: TabRef[];
  open: TabInfo[];
  captionMeta?: RunMeta;
  opts?: AgentOptions | null;
  /** Files sent with the message (a live run's meta); else parsed from the prompt's context block. */
  files?: FileRef[];
}) {
  const ctx = parseTetherContext(text);
  const seen = new Set<string>();
  const cards = [...refs, ...ctx.tabs].filter((t) => {
    const k = t.id ?? t.url;
    if (seen.has(k) || seen.has(t.url)) return false;
    seen.add(k).add(t.url);
    return true;
  });
  const body = ctx.text.trim();
  const fileCards = (files?.length ? files : ctx.files).map((f, i) => ({ ...f, key: `${i}:${f.name}` }));
  const caption = formatRunCaption(captionMeta, opts ?? null, ctx.skills);
  return (
    <>
      <TabCards tabs={cards} open={open} align="end" />
      <FileCards files={fileCards} align="end" />
      {body ? <p class="bubble user">{body}</p> : !cards.length && !fileCards.length && <p class="muted small right">(message without text)</p>}
      {caption && (
        <div class="caption">
          <small>{caption}</small>
        </div>
      )}
    </>
  );
}

/**
 * Rendered Markdown whose inline session images (`data-media`) are fetched with the token and
 * open the viewer on tap. Code blocks and tables have copy and reader buttons; with `actions`
 * (an agent answer) a bar under it copies the whole answer or opens it in the reader.
 */
export function Markdown({
  conn,
  text,
  class: cls,
  onImage,
  actions = false,
}: {
  conn: BridgeConnection;
  text: string;
  class: string;
  onImage: (img: HistoryImage) => void;
  actions?: boolean;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [reader, setReader] = useState<ReaderDoc | null>(null);
  const [copied, setCopied] = useState(false);
  useEffect(() => wireMarkdown(ref.current!, conn, onImage, (act) => void blockAction(act, setReader, conn, onImage)), [conn, text]);
  const copyAnswer = async () => {
    if (await copyText(plainAnswer(text))) {
      setCopied(true);
      setTimeout(() => setCopied(false), 1400);
    }
  };
  return (
    <>
      <div ref={ref} class={cls} dangerouslySetInnerHTML={{ __html: renderMarkdown(text) }} />
      {actions && (
        <div class="answer-bar">
          <button type="button" aria-label={copied ? 'Copied' : 'Copy answer'} onClick={copyAnswer}>
            <span class="ico" dangerouslySetInnerHTML={{ __html: ICON_COPY }} />
            {copied ? 'Copied' : 'Copy'}
          </button>
          <button
            type="button"
            aria-label="Open answer in reader"
            onClick={() => setReader({ kind: 'md', title: 'Answer', copy: plainAnswer(text), body: <Markdown conn={conn} text={text} class="reader-answer" onImage={onImage} /> })}
          >
            <span class="ico" dangerouslySetInnerHTML={{ __html: ICON_EXPAND }} />
            Reader
          </button>
        </div>
      )}
      {reader && <Reader doc={reader} onClose={() => setReader(null)} />}
    </>
  );
}

/**
 * Rendered Markdown's behaviour: inline session images (`data-media`) are fetched with the token and
 * open the viewer on tap; `onAct` gets tapped code/table buttons. Returns the cleanup.
 */
function wireMarkdown(el: HTMLElement, conn: BridgeConnection, onImage: (img: HistoryImage) => void, onAct?: (btn: HTMLElement) => void): () => void {
  for (const btn of el.querySelectorAll<HTMLElement>('[data-media]')) {
    const path = btn.dataset.media!;
    conn.fetchMedia(path).then((src) => {
      const img = document.createElement('img');
      img.src = src;
      img.alt = btn.getAttribute('aria-label') ?? '';
      btn.replaceChildren(img);
    }, () => {});
  }
  const onClick = (e: Event) => {
    const target = e.target as HTMLElement;
    const act = target.closest<HTMLElement>('[data-act]');
    if (act && el.contains(act)) {
      e.preventDefault();
      onAct?.(act);
      return;
    }
    const btn = target.closest<HTMLElement>('[data-media]');
    if (btn) onImage({ path: btn.dataset.media!, name: btn.dataset.media!.split('/').pop()! });
  };
  el.addEventListener('click', onClick);
  return () => el.removeEventListener('click', onClick);
}

/** A table copied into the Table reader, wired like the bubble: its session images load and open the viewer. */
function ReaderTable({ conn, html, onImage }: { conn: BridgeConnection; html: string; onImage: (img: HistoryImage) => void }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => wireMarkdown(ref.current!, conn, onImage), [conn, html]);
  return <div ref={ref} dangerouslySetInnerHTML={{ __html: html }} />;
}

/** The answer as Markdown text, without Aside's citation tags (code keeps its own). */
const plainAnswer = stripCitations;

/** A tapped copy / reader button of a code block or table. */
async function blockAction(btn: HTMLElement, open: (doc: ReaderDoc) => void, conn: BridgeConnection, onImage: (img: HistoryImage) => void): Promise<void> {
  const code = btn.closest<HTMLElement>('.code-block');
  const table = btn.closest<HTMLElement>('.md-table')?.querySelector('table');
  if (btn.dataset.act === 'open') {
    if (code) open({ kind: 'code', lang: code.dataset.lang ?? '', code: code.querySelector('pre')?.textContent ?? '' });
    else if (table) open({ kind: 'table', body: <ReaderTable conn={conn} html={table.outerHTML} onImage={onImage} />, copy: tableText(table) });
    return;
  }
  const value = code ? (code.querySelector('pre')?.textContent ?? '') : table ? tableText(table) : '';
  if (!(await copyText(value))) return;
  btn.classList.add('copied');
  setTimeout(() => btn.classList.remove('copied'), 1400);
}

export function MediaThumb({ conn, img, onOpen }: { conn: BridgeConnection; img: HistoryImage; onOpen: () => void }) {
  const src = useMedia(conn, img.path);
  return (
    <button type="button" class="thumb" onClick={onOpen} title={img.name} aria-label={`Open image ${img.name}`}>
      {src ? <img src={src} alt={img.name} loading="lazy" /> : <span class="muted small">…</span>}
    </button>
  );
}

export function ImageViewer({ conn, img, onClose }: { conn: BridgeConnection; img: HistoryImage; onClose: () => void }) {
  const src = useMedia(conn, img.path);
  // On <body> like the reader (and above it): an image tapped in the Answer reader opens on top of it.
  return (
    <Portal>
      <div class="viewer" role="dialog" aria-label={img.name} onClick={onClose}>
        {src && <img src={src} alt={img.name} />}
        <div class="viewer-bar" onClick={(e) => e.stopPropagation()}>
          <span class="ellipsis">{img.name}</span>
          {src && (
            <a class="pill small ghost" href={src} download={img.name}>
              Save
            </a>
          )}
          <button class="pill small" onClick={onClose}>
            Close
          </button>
        </div>
      </div>
    </Portal>
  );
}

function useMedia(conn: BridgeConnection, path: string): string | null {
  const [src, setSrc] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    conn.fetchMedia(path).then((u) => alive && setSrc(u), () => {});
    return () => {
      alive = false;
    };
  }, [conn, path]);
  return src;
}

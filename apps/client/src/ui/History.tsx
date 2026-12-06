import type { AgentOptions, HistoryImage, HistoryTurn, RunMeta, TabInfo } from '@aside-tether/protocol';
import { useEffect, useRef, useState } from 'preact/hooks';
import type { BridgeConnection } from '../net/connection.ts';
import { formatRunCaption } from '../state/options.ts';
import { inlineImageNames, renderMarkdown } from './markdown.ts';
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
          {(t.steps > 0 || t.notes.length > 0) && (
            <details class="steps">
              <summary>
                {t.steps} step{t.steps === 1 ? '' : 's'}
                {t.notes.length ? ` · ${t.notes.length} note${t.notes.length === 1 ? '' : 's'}` : ''}
              </summary>
              {t.notes.map((n, i) => (
                <div key={i} class="note md" dangerouslySetInnerHTML={{ __html: renderMarkdown(n) }} />
              ))}
            </details>
          )}
          {t.images.some((i) => !inlineImageNames(t.answer ?? '').has(i.name)) && (
            <div class="thumbs">
              {t.images.filter((i) => !inlineImageNames(t.answer ?? '').has(i.name)).map((img) => (
                <MediaThumb key={img.path} conn={conn} img={img} onOpen={() => onImage(img)} />
              ))}
            </div>
          )}
          {t.answer && <Markdown conn={conn} text={t.answer} class="bubble agent md" onImage={onImage} />}
        </article>
      ))}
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
 * open the viewer on tap.
 */
export function Markdown({ conn, text, class: cls, onImage }: { conn: BridgeConnection; text: string; class: string; onImage: (img: HistoryImage) => void }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = ref.current!;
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
      const btn = (e.target as HTMLElement).closest<HTMLElement>('[data-media]');
      if (btn) onImage({ path: btn.dataset.media!, name: btn.dataset.media!.split('/').pop()! });
    };
    el.addEventListener('click', onClick);
    return () => el.removeEventListener('click', onClick);
  }, [conn, text]);
  return <div ref={ref} class={cls} dangerouslySetInnerHTML={{ __html: renderMarkdown(text) }} />;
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
  return (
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

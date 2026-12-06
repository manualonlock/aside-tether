import type { TabInfo } from '@aside-tether/protocol';
import { useState } from 'preact/hooks';
import { IconClose, IconFile } from './icons.tsx';

export interface TabRef {
  id?: string;
  title: string;
  url: string;
  faviconUrl?: string;
}

/**
 * Split the `[Context from …]` preamble the bridge prepends to prompts (see bridge
 * `buildPrompt`) back into the user's text, the referenced tabs and the requested skills.
 */
export function parseTetherContext(text: string): { text: string; tabs: TabRef[]; skills: string[]; files: FileRef[] } {
  const m = /^\[Context from [^\]\n]+\]\n([\s\S]*?)\n\[\/Context\]\n*/.exec(text);
  if (!m) return { text, tabs: [], skills: [], files: [] };
  const tabs: TabRef[] = [];
  const files: FileRef[] = [];
  let skills: string[] = [];
  for (const line of m[1]!.split('\n')) {
    const tab = /^\[\d+\] (.*) \| (\S+) \| targetId (\S+)$/.exec(line);
    if (tab) tabs.push({ title: tab[1]!, url: tab[2]!, id: tab[3]! });
    const file = !tab && /^\[\d+\] (.*\/attachments\/(.+)) \| ([^|\s]+) \| ([^|]+)$/.exec(line);
    if (file) files.push({ name: file[2]!, mime: file[3]!, sizeLabel: file[4]!.trim() });
    const sk = /^Use these Aside skills for this task: (.*)\.$/.exec(line);
    if (sk) skills = sk[1]!.split(',').map((s) => s.trim()).filter(Boolean);
  }
  return { text: text.slice(m[0].length), tabs, skills, files };
}

/** A file sent with a message: from the run's meta (`size`) or parsed back from the prompt (`sizeLabel`). */
export interface FileRef {
  name: string;
  mime: string;
  size?: number;
  sizeLabel?: string;
}

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

/** "PDF", "PNG", … from the name, else the mime subtype. */
export function fileKind(name: string, mime: string): string {
  const ext = /\.([A-Za-z0-9]{1,6})$/.exec(name)?.[1];
  return (ext ?? mime.split('/')[1] ?? 'file').toUpperCase();
}

export interface FileCardItem extends FileRef {
  key: string;
  status?: 'uploading' | 'ready' | 'failed';
  progress?: number;
  error?: string;
}

/** Attachment cards for files, styled like the tab cards. Failed ones retry on tap. */
export function FileCards({ files, onRemove, onRetry, align = 'start' }: { files: FileCardItem[]; onRemove?: (key: string) => void; onRetry?: (key: string) => void; align?: 'start' | 'end' }) {
  if (!files.length) return null;
  return (
    <div class={`tab-cards ${align}`}>
      {files.map((f) => {
        const meta =
          f.status === 'uploading'
            ? `Uploading${f.progress !== undefined ? ` ${Math.round(f.progress * 100)}%` : '…'}`
            : f.status === 'failed'
              ? (f.error ?? 'Upload failed')
              : [fileKind(f.name, f.mime), f.size !== undefined ? formatBytes(f.size) : f.sizeLabel].filter(Boolean).join(' · ');
        const failed = f.status === 'failed';
        return (
          <span key={f.key} class={`tab-card file-card${failed ? ' failed' : ''}${f.status === 'uploading' ? ' uploading' : ''}`} title={f.name}>
            <span class="tab-card-icon" style={f.status === 'uploading' && f.progress !== undefined ? { '--p': `${Math.round(f.progress * 100)}%` } : undefined}>
              <IconFile size={18} />
            </span>
            {failed && onRetry ? (
              <button type="button" class="tab-card-text file-retry" aria-label={`Retry ${f.name}`} onClick={() => onRetry(f.key)}>
                <strong>{f.name}</strong>
                <small>{meta} · tap to retry</small>
              </button>
            ) : (
              <span class="tab-card-text">
                <strong>{f.name}</strong>
                <small>{meta}</small>
              </span>
            )}
            {onRemove && (
              <button type="button" class="tab-card-x" aria-label={`Remove ${f.name}`} onClick={() => onRemove(f.key)}>
                <IconClose size={12} />
              </button>
            )}
          </span>
        );
      })}
    </div>
  );
}

export function hostOf(url: string): string {
  try {
    return new URL(url).host.replace(/^www\./, '');
  } catch {
    return url;
  }
}

/** Best favicon for a referenced tab: the live tab's own, another open tab on that host, else the site's /favicon.ico. */
export function withFavicon(ref: TabRef, open: TabInfo[]): TabRef {
  if (ref.faviconUrl) return ref;
  const host = hostOf(ref.url);
  const hit = open.find((t) => ref.id && t.id === ref.id && t.faviconUrl) ?? open.find((t) => t.faviconUrl && hostOf(t.url) === host);
  if (hit?.faviconUrl) return { ...ref, faviconUrl: hit.faviconUrl };
  try {
    const u = new URL(ref.url);
    if (u.protocol === 'https:' || u.protocol === 'http:') return { ...ref, faviconUrl: `${u.origin}/favicon.ico` };
  } catch {
    // not a URL: letter tile
  }
  return ref;
}

/** Page icon with a letter-tile fallback when there is none or it fails to load. */
export function Favicon({ src, url, size = 16 }: { src?: string; url: string; size?: number }) {
  const [broken, setBroken] = useState(false);
  if (src && !broken) {
    return <img class="favicon" src={src} alt="" width={size} height={size} referrerpolicy="no-referrer" onError={() => setBroken(true)} />;
  }
  return (
    <span class="favicon letter" style={{ width: `${size}px`, height: `${size}px`, fontSize: `${Math.round(size * 0.62)}px` }} aria-hidden="true">
      {(hostOf(url)[0] ?? '?').toUpperCase()}
    </span>
  );
}

/** Aside-style attachment cards: icon tile, short title, host. Horizontally scrollable. */
export function TabCards({ tabs, open = [], onRemove, align = 'start' }: { tabs: TabRef[]; open?: TabInfo[]; onRemove?: (id: string) => void; align?: 'start' | 'end' }) {
  if (!tabs.length) return null;
  return (
    <div class={`tab-cards ${align}`}>
      {tabs.map((raw, i) => {
        const t = withFavicon(raw, open);
        return (
          <span key={t.id ?? i} class="tab-card" title={t.url}>
            <span class="tab-card-icon">
              <Favicon src={t.faviconUrl} url={t.url} size={18} />
            </span>
            <span class="tab-card-text">
              <strong>{t.title || 'Untitled'}</strong>
              <small>{hostOf(t.url)}</small>
            </span>
            {onRemove && t.id && (
              <button type="button" class="tab-card-x" aria-label={`Remove ${t.title}`} onClick={() => onRemove(t.id!)}>
                <IconClose size={12} />
              </button>
            )}
          </span>
        );
      })}
    </div>
  );
}

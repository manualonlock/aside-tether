import type { TabInfo } from '@aside-tether/protocol';
import { useState } from 'preact/hooks';
import { IconClose } from './icons.tsx';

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
export function parseTetherContext(text: string): { text: string; tabs: TabRef[]; skills: string[] } {
  const m = /^\[Context from [^\]\n]+\]\n([\s\S]*?)\n\[\/Context\]\n*/.exec(text);
  if (!m) return { text, tabs: [], skills: [] };
  const tabs: TabRef[] = [];
  let skills: string[] = [];
  for (const line of m[1]!.split('\n')) {
    const tab = /^\[\d+\] (.*) \| (\S+) \| targetId (\S+)$/.exec(line);
    if (tab) tabs.push({ title: tab[1]!, url: tab[2]!, id: tab[3]! });
    const sk = /^Use these Aside skills for this task: (.*)\.$/.exec(line);
    if (sk) skills = sk[1]!.split(',').map((s) => s.trim()).filter(Boolean);
  }
  return { text: text.slice(m[0].length), tabs, skills };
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

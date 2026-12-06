/**
 * Appearance (Menu → Appearance): follow the phone's setting, or always light / always dark.
 * Pure logic plus its storage; `applyTheme` is the only DOM touch and takes the document it changes.
 */

export type ThemePref = 'system' | 'light' | 'dark';

const THEME_KEY = 'tether.theme.v1';

/** Browser chrome colour of each theme (keep in sync with --bg in styles.css and the metas in index.html). */
export const THEME_COLOR = { light: '#d5dff2', dark: '#0c111d' } as const;

export function parseTheme(raw: string | null): ThemePref {
  return raw === 'light' || raw === 'dark' ? raw : 'system';
}

export function loadTheme(): ThemePref {
  try {
    return parseTheme(localStorage.getItem(THEME_KEY));
  } catch {
    return 'system';
  }
}

export function saveTheme(v: ThemePref): void {
  try {
    if (v === 'system') localStorage.removeItem(THEME_KEY);
    else localStorage.setItem(THEME_KEY, v);
  } catch {
    /* private mode: the choice lasts for this page only */
  }
}

/**
 * Sets `data-theme` on <html> (none: the CSS follows prefers-color-scheme) and points the browser's
 * theme-color metas at the chosen theme, so the status bar matches the app.
 */
export function applyTheme(doc: Document, v: ThemePref): void {
  const root = doc.documentElement;
  if (v === 'system') root.removeAttribute('data-theme');
  else root.setAttribute('data-theme', v);
  for (const meta of doc.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]')) {
    const own = /dark/.test(meta.media) ? THEME_COLOR.dark : THEME_COLOR.light;
    meta.content = v === 'system' ? own : THEME_COLOR[v];
  }
}

import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import type { BookmarkNode, PinnedTab, UrlSuggestion } from '@aside-tether/protocol';
import { flattenBookmarks, parseBookmarkTree, parsePinnedTabs } from './bookmarks.ts';

/** A pinned tile's icon larger than this is left out (Chromium keeps them at 16-64 px, a few KB). */
const MAX_ICON_BYTES = 64 * 1024;

/** PNG almost always (Chromium re-encodes bitmaps); ICO/JPEG/GIF/WebP by their magic bytes. */
function iconMime(b: Uint8Array): string {
  if (b[0] === 0xff && b[1] === 0xd8) return 'image/jpeg';
  if (b[0] === 0x47 && b[1] === 0x49) return 'image/gif';
  if (b[0] === 0x00 && b[1] === 0x00 && b[2] === 0x01) return 'image/x-icon';
  if (b[0] === 0x52 && b[1] === 0x49 && b[8] === 0x57) return 'image/webp';
  return 'image/png';
}

/** One page the address bar could suggest, before ranking. */
export interface Candidate {
  url: string;
  title: string;
  visits: number;
  /** Times the address was typed into the omnibox (Chromium's strongest intent signal). */
  typed: number;
  /** Unix ms; 0 when never visited (a bookmark only). */
  lastVisitMs: number;
  bookmarked: boolean;
}

export const MAX_QUERY = 200;
const MAX_TOKENS = 6;
const SQL_CANDIDATES = 300;
/** Chromium stores times as microseconds since 1601-01-01 (the query turns them into ms). */
const CHROMIUM_EPOCH_OFFSET_MS = 11_644_473_600_000;
const DAY_MS = 86_400_000;
/** A Chromium profile directory name ("Default", "Profile 2"); never `.` or `..`. */
const PROFILE_DIR = /^(?!\.\.?$)[A-Za-z0-9 _.-]{1,64}$/;

/** Address without scheme and leading `www.`, lowercased: what people type. */
export function bareUrl(url: string): string {
  return url.trim().replace(/^[a-z][a-z0-9+.-]*:\/\//i, '').replace(/^www\./i, '').toLowerCase();
}

function hostOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, '').toLowerCase();
  } catch {
    return '';
  }
}

/** Same page for de-duplication: no scheme, `www.`, fragment or trailing slash. */
function pageKey(url: string): string {
  return bareUrl(url).replace(/#.*$/, '').replace(/\/$/, '');
}

const SUGGESTABLE = /^(https?|file):\/\//i;

/** Text compared case- and normalization-insensitively: "é" typed precomposed (NFC) equals one stored decomposed (NFD). */
function fold(text: string): string {
  return text.toLowerCase().normalize('NFC');
}

/** The query as people type it: trimmed, lowercased, NFC, without a typed scheme or `www.`. */
export function normalizeQuery(q: string): string {
  return fold(bareUrl(q.slice(0, MAX_QUERY)));
}

function tokensOf(q: string): string[] {
  return q.split(/\s+/).filter(Boolean).slice(0, MAX_TOKENS);
}

/** Starts at a word boundary of `text` (start, or after a character that is not a letter or digit in any script). */
function atBoundary(text: string, token: string): boolean {
  let i = text.indexOf(token);
  while (i >= 0) {
    if (i === 0 || !/[\p{L}\p{N}]/u.test(text[i - 1]!)) return true;
    i = text.indexOf(token, i + 1);
  }
  return false;
}

/**
 * How well a page matches, 0 = not at all. An address that starts with the query is what the user
 * is typing (it can be completed inline), then a host label ("ycombinator" in news.ycombinator.com),
 * then every word at a word start in the title or address, then every word anywhere.
 */
export function matchScore(query: string, c: Pick<Candidate, 'url' | 'title'>): number {
  const q = fold(query);
  if (!q) return 0;
  const bare = fold(bareUrl(c.url));
  if (bare.startsWith(q)) return 100;
  const host = hostOf(c.url);
  if (host && !q.includes(' ') && host.split('.').some((_, i, parts) => parts.slice(i).join('.').startsWith(q))) return 60;
  const tokens = tokensOf(q);
  const title = fold(c.title);
  if (tokens.every((t) => atBoundary(title, t) || atBoundary(bare, t))) return 40;
  if (tokens.every((t) => title.includes(t) || bare.includes(t))) return 15;
  return 0;
}

/**
 * While a host is being typed ("git"), its root page ("https://github.com/") stands for all its
 * pages, as in Chrome: one entry with their visits summed, even if the root itself was never opened.
 */
function hostRoots(q: string, candidates: Candidate[]): Candidate[] {
  if (/[\s/]/.test(q)) return [];
  const roots = new Map<string, Candidate>();
  const present = new Set<string>();
  for (const c of candidates) {
    if (!SUGGESTABLE.test(c.url) || c.url.startsWith('file:')) continue;
    let u: URL;
    try {
      u = new URL(c.url);
    } catch {
      continue;
    }
    const host = u.hostname.replace(/^www\./, '').toLowerCase();
    if (!host.startsWith(q)) continue;
    if (pageKey(c.url) === host) present.add(host);
    const r = roots.get(host);
    if (!r) roots.set(host, { url: `${u.protocol}//${u.host}/`, title: '', visits: c.visits, typed: c.typed, lastVisitMs: c.lastVisitMs, bookmarked: false });
    else {
      r.visits += c.visits;
      r.typed += c.typed;
      r.lastVisitMs = Math.max(r.lastVisitMs, c.lastVisitMs);
    }
  }
  return [...roots].filter(([host]) => !present.has(host)).map(([, r]) => r);
}

/** Best first: match quality × how often and how recently the page was used. */
export function rankCandidates(query: string, candidates: Candidate[], nowMs: number, limit: number): UrlSuggestion[] {
  const q = normalizeQuery(query);
  if (!q) return [];
  const best = new Map<string, { c: Candidate; score: number }>();
  for (const c of [...candidates, ...hostRoots(q, candidates)]) {
    if (!SUGGESTABLE.test(c.url)) continue;
    const m = matchScore(q, c);
    if (!m) continue;
    const use = 1 + Math.log1p(c.visits) + 2 * Math.log1p(c.typed) + (c.bookmarked ? 2 : 0);
    const ageDays = c.lastVisitMs ? Math.max(0, nowMs - c.lastVisitMs) / DAY_MS : 365;
    const recency = 0.5 + 0.5 / (1 + ageDays / 30);
    const score = m * use * recency;
    const key = pageKey(c.url);
    const prev = best.get(key);
    // The same page twice (http/https, trailing slash): keep the better-scored one, with the title of either.
    if (!prev || score > prev.score || (score === prev.score && c.url.length < prev.c.url.length)) {
      best.set(key, { c: { ...c, title: c.title || prev?.c.title || '' }, score });
    } else if (!prev.c.title && c.title) {
      prev.c = { ...prev.c, title: c.title };
    }
  }
  return [...best.values()]
    .sort((a, b) => b.score - a.score || a.c.url.length - b.c.url.length)
    .slice(0, limit)
    .map(({ c }) => ({ url: c.url, title: c.title, source: c.bookmarked && !c.visits ? 'bookmark' : 'history' }));
}

/** Cached JSON file, re-read when its mtime changes. */
class JsonFile<T> {
  private mtime = -1;
  private value: T | null = null;
  private path: string;
  private parse: (raw: unknown) => T;
  constructor(path: string, parse: (raw: unknown) => T) {
    this.path = path;
    this.parse = parse;
  }
  get(): T | null {
    try {
      const m = statSync(this.path).mtimeMs;
      if (m !== this.mtime) {
        this.value = this.parse(JSON.parse(readFileSync(this.path, 'utf8')));
        this.mtime = m;
      }
      return this.value;
    } catch {
      return null;
    }
  }
}

interface ProfileMap {
  /** Aside profile id → Chromium profile directory ("Profile 2"). */
  dirs: Map<string, string>;
  lastUsed: string | null;
}

function parseLocalState(raw: unknown): ProfileMap {
  const r = raw as { aside?: { chromium_profiles?: Record<string, { chromiumProfileId?: unknown }> }; profile?: { last_used?: unknown } };
  const dirs = new Map<string, string>();
  for (const [dir, v] of Object.entries(r.aside?.chromium_profiles ?? {})) {
    if (typeof v?.chromiumProfileId === 'string' && PROFILE_DIR.test(dir)) dirs.set(v.chromiumProfileId, dir);
  }
  const lastUsed = typeof r.profile?.last_used === 'string' && PROFILE_DIR.test(r.profile.last_used) ? r.profile.last_used : null;
  return { dirs, lastUsed };
}


/**
 * Address-bar suggestions from an Aside (Chromium) profile's own `History` database and `Bookmarks`
 * file, read-only. The profile directory is found through `Local State`. History is opened as an
 * immutable snapshot, so Aside's lock on it is never touched; a read that collides with a write
 * just yields no history rows this time.
 */
export class UrlSuggester {
  private localState: JsonFile<ProfileMap> | null = null;
  private bookmarks = new Map<string, JsonFile<BookmarkNode[]>>();
  private pins = new Map<string, JsonFile<PinnedTab[]>>();
  /** Pins with their icons, per profile directory, for the list last read (the phone asks every few seconds). */
  private pinIcons = new Map<string, { src: PinnedTab[]; out: PinnedTab[] }>();
  private userDataDir: string;

  constructor(userDataDir: string) {
    this.userDataDir = userDataDir;
  }

  /** The Chromium profile directory for an Aside profile id; null id = the last used profile. */
  profileDir(profileId: string | null): string | null {
    if (!this.userDataDir) return null;
    this.localState ??= new JsonFile(join(this.userDataDir, 'Local State'), parseLocalState);
    const map = this.localState.get();
    const dir = profileId ? map?.dirs.get(profileId) : (map?.lastUsed ?? 'Default');
    if (!dir) return null;
    const path = join(this.userDataDir, dir);
    return existsSync(path) ? path : null;
  }

  suggest(profileId: string | null, query: string, limit = 8, nowMs = Date.now()): UrlSuggestion[] {
    const q = normalizeQuery(query);
    const dir = this.profileDir(profileId);
    if (!q || !dir) return [];
    const candidates = [...this.historyRows(dir, q)];
    const byUrl = new Map(candidates.map((c) => [c.url, c]));
    for (const b of this.bookmarkRows(dir)) {
      const hit = byUrl.get(b.url);
      if (hit) hit.bookmarked = true;
      else candidates.push({ url: b.url, title: b.title, visits: 0, typed: 0, lastVisitMs: 0, bookmarked: true });
    }
    return rankCandidates(q, candidates, nowMs, limit);
  }

  private historyRows(dir: string, q: string): Candidate[] {
    const file = join(dir, 'History');
    if (!existsSync(file)) return [];
    const tokens = tokensOf(q);
    let db: DatabaseSync | null = null;
    try {
      db = new DatabaseSync(`${pathToFileURL(file).href}?immutable=1`, { readOnly: true });
      // SQLite's LIKE folds ASCII case only ("яндекс" would miss "Яндекс"), so match in JS: every
      // word occurs, literally, case- and normalization-insensitively, in the address or the title.
      db.function('tether_match', { deterministic: true }, (url, title) => {
        const u = fold(String(url ?? ''));
        const ti = fold(String(title ?? ''));
        return tokens.every((t) => u.includes(t) || ti.includes(t)) ? 1 : 0;
      });
      const rows = db
        .prepare(
          `SELECT url, title, visit_count, typed_count, last_visit_time / 1000 AS last_visit_ms FROM urls WHERE hidden = 0 AND tether_match(url, title)
           ORDER BY typed_count DESC, visit_count DESC, last_visit_time DESC LIMIT ${SQL_CANDIDATES}`,
        )
        .all() as { url: string; title: string | null; visit_count: number; typed_count: number; last_visit_ms: number }[];
      return rows.map((r) => ({
        url: r.url,
        title: r.title ?? '',
        visits: Number(r.visit_count) || 0,
        typed: Number(r.typed_count) || 0,
        lastVisitMs: r.last_visit_ms > 0 ? r.last_visit_ms - CHROMIUM_EPOCH_OFFSET_MS : 0,
        bookmarked: false,
      }));
    } catch {
      return [];
    } finally {
      db?.close();
    }
  }

  /**
   * The profile's bookmark tree (see `parseBookmarkTree`); null id = the last used profile. Empty
   * when the profile or its `Bookmarks` file is unknown or unreadable. Re-read when the file changes.
   */
  bookmarkTree(profileId: string | null): BookmarkNode[] {
    const dir = this.profileDir(profileId);
    return dir ? this.bookmarkFile(dir) : [];
  }

  /**
   * The profile's pinned tiles (see `parsePinnedTabs`); null id = the last used profile. Empty when
   * the profile or its `Secure Preferences` is unknown or unreadable. Re-read when the file changes.
   */
  pinnedTabs(profileId: string | null): PinnedTab[] {
    const dir = this.profileDir(profileId);
    if (!dir) return [];
    let f = this.pins.get(dir);
    if (!f) this.pins.set(dir, (f = new JsonFile(join(dir, 'Secure Preferences'), parsePinnedTabs)));
    const pins = f.get() ?? [];
    if (!pins.length) return pins;
    const hit = this.pinIcons.get(dir);
    if (hit?.src === pins) return hit.out;
    const out = this.withIcons(dir, pins);
    this.pinIcons.set(dir, { src: pins, out });
    return out;
  }

  /**
   * Each pin's icon from the profile's `Favicons` store, as a `data:` URL: the page's own, else the
   * newest one of its site (a pinned Gmail inbox is stored under many addresses). The phone cannot
   * load a site's icon itself for a page that is not open. Pins without one keep none.
   */
  private withIcons(dir: string, pins: PinnedTab[]): PinnedTab[] {
    const file = join(dir, 'Favicons');
    if (!existsSync(file)) return pins;
    let db: DatabaseSync | null = null;
    try {
      db = new DatabaseSync(`${pathToFileURL(file).href}?immutable=1`, { readOnly: true });
      const pick = `SELECT b.image_data AS data FROM icon_mapping m JOIN favicon_bitmaps b ON b.icon_id = m.icon_id`;
      const order = `ORDER BY (b.width BETWEEN 16 AND 64) DESC, b.width DESC, b.last_updated DESC LIMIT 1`;
      const exact = db.prepare(`${pick} WHERE m.page_url = ? ${order}`);
      const site = db.prepare(`${pick} WHERE substr(m.page_url, 1, ?) = ? ${order}`);
      return pins.map((p) => {
        let origin = '';
        try {
          origin = `${new URL(p.url).origin}/`;
        } catch {
          return p;
        }
        const row = (exact.get(p.url) ?? site.get(origin.length, origin)) as { data?: Uint8Array } | undefined;
        if (!row?.data?.length || row.data.length > MAX_ICON_BYTES) return p;
        return { ...p, iconUrl: `data:${iconMime(row.data)};base64,${Buffer.from(row.data).toString('base64')}` };
      });
    } catch {
      return pins;
    } finally {
      db?.close();
    }
  }

  private bookmarkFile(dir: string): BookmarkNode[] {
    let f = this.bookmarks.get(dir);
    if (!f) this.bookmarks.set(dir, (f = new JsonFile(join(dir, 'Bookmarks'), parseBookmarkTree)));
    return f.get() ?? [];
  }

  private bookmarkRows(dir: string): { url: string; title: string }[] {
    return flattenBookmarks(this.bookmarkFile(dir));
  }
}

import { execFile } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, readFileSync, readdirSync, statSync, watch, type FSWatcher } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { ModelInfo, ModelRef, ProfileInfo, SkillInfo } from '@aside-tether/protocol';
import { listAllProfiles, type ExecFile, type ProfileListing } from './accounts.ts';

const run: ExecFile = promisify(execFile);

// ---------------------------------------------------------------------------
// Profiles: `aside host profiles --json` of every Aside account (see accounts.ts)
// ---------------------------------------------------------------------------

export class ProfileCatalog {
  private bin: string;
  private cache: { at: number; listing: ProfileListing } | null = null;
  private exec: ExecFile;

  constructor(bin: string, exec: ExecFile = run) {
    this.bin = bin;
    this.exec = exec;
  }

  async list({ fresh = false } = {}): Promise<ProfileInfo[]> {
    return (await this.listing({ fresh })).profiles;
  }

  /** Profiles with the accounts they belong to; cached for a minute like `list`. */
  async listing({ fresh = false } = {}): Promise<ProfileListing> {
    if (!fresh && this.cache && Date.now() - this.cache.at < 60_000) return this.cache.listing;
    const listing = await listAllProfiles(this.exec, this.bin);
    this.cache = { at: Date.now(), listing };
    return listing;
  }

  /** Last listing without asking the CLI (null before the first one). */
  cached(): ProfileListing | null {
    return this.cache?.listing ?? null;
  }
}

// ---------------------------------------------------------------------------
// Models: Aside's own catalog cache (undocumented, read-only)
// ---------------------------------------------------------------------------

/** Connected provider name (models.json) -> provider-catalog key in cache/models.json. */
const CATALOG_FOR_PROVIDER: Record<string, string> = {
  'openai-codex': 'openai-codex',
  'claude-code': 'anthropic',
  anthropic: 'anthropic',
  openai: 'openai',
};

const ALL_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

interface CatalogModel {
  id: string;
  name?: string;
  supportsFastMode?: boolean;
  thinkingLevelMap?: Record<string, string | null>;
}

/**
 * Builds the model picker from `<asideHome>/models.json` (which providers are connected, and for
 * some the account's allowed model ids), the provider keys of `<asideHome>/credentials.json`
 * (providers signed in without a models.json entry, e.g. openai-codex) and
 * `<asideHome>/cache/models.json` (per-provider catalogs + `aside-catalog v2` with display names
 * and thinking levels). Re-read on mtime change of any of the three.
 */
export class ModelCatalog {
  private home: string;
  private cache: { key: string; models: ModelInfo[] } | null = null;

  constructor(asideHome: string) {
    this.home = asideHome;
  }

  list(): ModelInfo[] {
    const connectedPath = join(this.home, 'models.json');
    const catalogPath = join(this.home, 'cache', 'models.json');
    const credentialsPath = join(this.home, 'credentials.json');
    const hasConnected = existsSync(connectedPath);
    const hasCredentials = existsSync(credentialsPath);
    if ((!hasConnected && !hasCredentials) || !existsSync(catalogPath)) return [];
    const mtime = (path: string, present: boolean) => (present ? statSync(path).mtimeMs : 'none');
    const key = `${mtime(connectedPath, hasConnected)}:${statSync(catalogPath).mtimeMs}:${mtime(credentialsPath, hasCredentials)}`;
    if (this.cache?.key === key) return this.cache.models;
    try {
      const connected = hasConnected ? JSON.parse(readFileSync(connectedPath, 'utf8')) : {};
      const signedIn = hasCredentials ? readCredentialProviders(credentialsPath) : [];
      const models = buildModelList(connected, JSON.parse(readFileSync(catalogPath, 'utf8')), signedIn);
      this.cache = { key, models };
      return models;
    } catch {
      return this.cache?.models ?? [];
    }
  }
}

/** Credential states that clearly mean a provider is no longer signed in. */
const SIGNED_OUT_STATES = new Set(['revoked', 'disconnected', 'logged_out', 'logged-out', 'signed_out', 'signed-out']);

/**
 * Provider ids signed in through `credentials.json`. Only the keys and each entry's `state` are
 * read; token values never leave this function (not returned, logged or cached).
 */
function readCredentialProviders(path: string): string[] {
  const raw = JSON.parse(readFileSync(path, 'utf8')) as unknown;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return [];
  return Object.entries(raw as Record<string, unknown>)
    .filter(([, v]) => v && typeof v === 'object' && !SIGNED_OUT_STATES.has(String((v as { state?: unknown }).state ?? '').toLowerCase()))
    .map(([k]) => k);
}

/**
 * Pure, exported for tests. `signedIn` are providers connected via credentials.json; those missing
 * from models.json have no account allowlist and list their catalog's visible models.
 */
export function buildModelList(connected: any, cache: any, signedIn: string[] = []): ModelInfo[] {
  const v2: { id: string; name?: string; availableThinkingLevels?: string[]; supportsFastMode?: boolean }[] =
    cache?.['["models","aside-catalog","v2"]']?.value?.models ?? [];
  const v2ById = new Map(v2.map((m) => [m.id, m]));
  const out: ModelInfo[] = [];
  const providers: [string, any][] = Object.entries<any>(connected?.providers ?? {});
  for (const p of signedIn) if (!providers.some(([name]) => name === p)) providers.push([p, {}]);
  for (const [provider, info] of providers) {
    const catalogKey = CATALOG_FOR_PROVIDER[provider] ?? provider;
    const catalog = cache?.[`["models","provider-catalog","${catalogKey}"]`]?.value;
    if (!catalog) continue;
    const byId = new Map<string, CatalogModel>((catalog.models ?? []).map((m: CatalogModel) => [m.id, m]));
    const visible: string[] = catalog.visibleModelIds ?? [...byId.keys()];
    const allowed: string[] | undefined = info?.accountModelCatalog?.modelIds;
    for (const id of visible) {
      if (allowed && !allowed.includes(id)) continue;
      const m = byId.get(id);
      const meta = v2ById.get(id);
      out.push({
        ref: `${provider}/${id}`,
        provider,
        id,
        name: meta?.name ?? m?.name ?? id,
        thinkingLevels: meta?.availableThinkingLevels ?? levelsFromMap(m?.thinkingLevelMap),
        fastMode: !!(m?.supportsFastMode ?? meta?.supportsFastMode),
      });
    }
  }
  return out;
}

function levelsFromMap(map: Record<string, string | null> | undefined): string[] {
  if (!map) return ['low', 'medium', 'high'];
  // Keys mapped to null are unsupported; levels absent from the map pass through unchanged.
  return ALL_LEVELS.filter((l) => (l in map ? map[l] !== null : l !== 'off' && l !== 'minimal'));
}

/** `aside.settings.get('defaultModel')` lives in settings.json; read it directly. */
export function readDefaultModel(asideHome: string): ModelRef | null {
  try {
    const s = JSON.parse(readFileSync(join(asideHome, 'settings.json'), 'utf8')) as { defaultModel?: ModelRef };
    return s.defaultModel?.provider && s.defaultModel.modelId ? s.defaultModel : null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Skills: <asideHome>/skills/{builtin,user}/<name>/SKILL.md, watched for changes
// ---------------------------------------------------------------------------

export class SkillWatcher extends EventEmitter<{ change: [SkillInfo[]] }> {
  private dirs: { dir: string; source: SkillInfo['source'] }[];
  private watchers: FSWatcher[] = [];
  private skills: SkillInfo[] = [];
  private timer: NodeJS.Timeout | undefined;

  constructor(asideHome: string) {
    super();
    this.dirs = [
      { dir: join(asideHome, 'skills', 'user'), source: 'user' },
      { dir: join(asideHome, 'skills', 'builtin'), source: 'builtin' },
    ];
  }

  start(): void {
    this.skills = this.scan();
    for (const { dir } of this.dirs) {
      if (!existsSync(dir)) continue;
      try {
        this.watchers.push(watch(dir, { recursive: true }, () => this.schedule()));
      } catch {
        /* recursive watch unsupported: list is still loaded once */
      }
    }
  }

  stop(): void {
    for (const w of this.watchers) w.close();
    this.watchers = [];
  }

  list(): SkillInfo[] {
    return this.skills;
  }

  private schedule(): void {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      const next = this.scan();
      if (JSON.stringify(next) !== JSON.stringify(this.skills)) {
        this.skills = next;
        this.emit('change', next);
      }
    }, 300);
  }

  private scan(): SkillInfo[] {
    const out: SkillInfo[] = [];
    for (const { dir, source } of this.dirs) {
      if (!existsSync(dir)) continue;
      for (const name of readdirSync(dir).sort()) {
        const file = join(dir, name, 'SKILL.md');
        if (!existsSync(file)) continue;
        const fm = parseFrontMatter(readFileSync(file, 'utf8'));
        // The folder name is the skill's id (what `aside skills show <name>` and the agent use);
        // front-matter names can be display names like "Image Generation".
        out.push({ name, description: fm.description ?? '', source });
      }
    }
    return out;
  }
}

/** Minimal YAML front matter reader for `name:` and `description:` (quoted or bare). */
export function parseFrontMatter(md: string): { name?: string; description?: string } {
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(md);
  if (!m) return {};
  const out: Record<string, string> = {};
  for (const line of m[1]!.split(/\r?\n/)) {
    const kv = /^(name|description):\s*(.*)$/.exec(line);
    if (!kv) continue;
    let v = kv[2]!.trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1).replace(/\\"/g, '"');
    out[kv[1]!] = v;
  }
  return out;
}

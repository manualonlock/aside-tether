import type { AgentOptions, ModelInfo } from '@aside-tether/protocol';
import { effortForModel, findModel, type RunPrefs } from './options.ts';

/**
 * The composer's run controls (model, effort, fast, skills): what each chip shows and what a pick
 * changes. Pure; the pickers in RunOptions.tsx render it.
 */

const EFFORT: Record<string, { label: string; short: string; hint: string }> = {
  off: { label: 'Off', short: 'Off', hint: 'No extended thinking' },
  minimal: { label: 'Minimal', short: 'Minimal', hint: 'Fastest answers' },
  low: { label: 'Low', short: 'Low', hint: 'Quick, light thinking' },
  medium: { label: 'Medium', short: 'Medium', hint: 'Balanced speed and depth' },
  high: { label: 'High', short: 'High', hint: 'Thinks longer on hard tasks' },
  xhigh: { label: 'Extra high', short: 'X-High', hint: 'Deeper still, slower' },
  max: { label: 'Max', short: 'Max', hint: 'Deepest and slowest' },
  ultrabrowse: { label: 'Ultrabrowse', short: 'Ultra', hint: "Aside's longest, most thorough browsing mode" },
};

export function effortLabel(level: string, short = false): string {
  const e = EFFORT[level];
  return e ? (short ? e.short : e.label) : level;
}

export function effortHint(level: string): string {
  return EFFORT[level]?.hint ?? '';
}

/** Aside's default model as a ref, and its catalog entry when listed. */
export function defaultModel(opts: AgentOptions | null): { ref: string | null; model: ModelInfo | null; name: string | null } {
  const def = opts?.defaultModel ?? null;
  const ref = def ? `${def.provider}/${def.modelId}` : null;
  const model = findModel(opts?.models ?? [], ref);
  return { ref, model, name: def ? (model?.name ?? def.modelId) : null };
}

/** Whether the run follows Aside's default model (no model pinned, or the default pinned by ref). */
export function followsDefault(opts: AgentOptions | null, prefs: RunPrefs): boolean {
  return !prefs.model || prefs.model === defaultModel(opts).ref;
}

/** The model the run will use, for the chip: the pinned one, else Aside's default. */
export function shownModel(opts: AgentOptions | null, prefs: RunPrefs): { model: ModelInfo | null; name: string; provider: string | undefined } {
  const models = opts?.models ?? [];
  const pinned = findModel(models, prefs.model);
  if (pinned) return { model: pinned, name: pinned.name, provider: pinned.provider };
  if (prefs.model) return { model: null, name: prefs.model.split('/')[1] ?? prefs.model, provider: prefs.model.split('/')[0] };
  const def = defaultModel(opts);
  if (def.name) return { model: def.model, name: def.name, provider: opts?.defaultModel?.provider };
  return { model: null, name: 'Default model', provider: undefined };
}

/** A model name without its maker's word, which the logo already shows ("Claude Opus 5.5" → "Opus 5.5"). */
export function shortModelName(name: string): string {
  const short = name.replace(/^(claude|gemini|anthropic|openai|google)[\s-]+/i, '');
  return short || name;
}

/** Effort levels the model takes (a model that lists none gets low/medium/high); ultrabrowse is offered apart. */
export function effortLevels(model: ModelInfo | null): string[] {
  return model?.thinkingLevels.length ? model.thinkingLevels : ['low', 'medium', 'high'];
}

/** The effort the run will use: the chosen one, else the default model's own, else medium. */
export function shownEffort(opts: AgentOptions | null, prefs: RunPrefs): string {
  if (prefs.effort) return prefs.effort;
  return followsDefault(opts, prefs) ? (opts?.defaultModel?.thinkingLevel ?? 'medium') : 'medium';
}

/**
 * What picking a model changes. `null` = follow Aside's default: it brings its own effort and speed
 * (a routine then follows it, unpinned). Another model keeps the effort when it takes it.
 */
export function pickModel(opts: AgentOptions | null, prefs: RunPrefs, ref: string | null): Partial<RunPrefs> {
  if (ref === null) return { model: null, effort: null, fast: !!opts?.defaultModel?.fastMode };
  return { model: ref, effort: effortForModel(findModel(opts?.models ?? [], ref), prefs.effort) };
}

/** Models grouped by provider, in catalog order. */
export function modelsByProvider(models: ModelInfo[]): [string, ModelInfo[]][] {
  const groups = new Map<string, ModelInfo[]>();
  for (const m of models) groups.set(m.provider, [...(groups.get(m.provider) ?? []), m]);
  return [...groups];
}

/** Skills for the picker: chosen ones first, then the user's own, then built-in; filtered by name or description. */
export function skillRows<T extends { name: string; description: string; source: string }>(skills: T[], chosen: string[], q: string): T[] {
  const query = q.trim().toLowerCase();
  const hit = (s: T) => !query || s.name.toLowerCase().includes(query) || s.description.toLowerCase().includes(query);
  const rank = (s: T) => (chosen.includes(s.name) ? 0 : s.source === 'user' ? 1 : 2);
  return skills.filter(hit).sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name));
}

/** Whose logo a model gets, from its provider id (`claude-code`, `openai-codex`, `anthropic`, …) or, failing that, its model id. */
export type ProviderKind = 'claude' | 'openai' | 'gemini' | null;

export function providerKind(provider: string | undefined, modelId?: string): ProviderKind {
  const test = (s: string) => (/claude|anthropic/i.test(s) ? 'claude' : /openai|codex|\bgpt|^o\d/i.test(s) ? 'openai' : /gemini|google/i.test(s) ? 'gemini' : null);
  return test(provider ?? '') ?? test(modelId ?? '');
}

const PROVIDER_NAMES: Record<string, string> = { anthropic: 'Anthropic', openai: 'OpenAI', google: 'Google', 'claude-code': 'Claude Code', 'openai-codex': 'OpenAI Codex' };

/** A provider id as a heading: known ids by their product name, others as words ("my-llm" → "My Llm"). */
export function providerName(provider: string): string {
  return PROVIDER_NAMES[provider.toLowerCase()] ?? provider.split(/[-_\s]+/).map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');
}

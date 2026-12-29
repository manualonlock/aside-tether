import type { TabInfo } from '@aside-tether/protocol';

const MODEL_REF = /^[a-z0-9][a-z0-9-]*\/[A-Za-z0-9][A-Za-z0-9._-]*$/;
const EFFORTS = new Set(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultrabrowse']);
const SKILL = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
const PROFILE = /^[A-Za-z0-9][A-Za-z0-9-]{0,63}$/;

export class OptionError extends Error {}

/** Validate run options before they become CLI argv (defence in depth: argv has no shell anyway). */
export function validateRunOptions(o: { model?: string; effort?: string; speed?: string; profileId?: string; skills?: string[] }): void {
  if (o.model !== undefined && !MODEL_REF.test(o.model)) throw new OptionError(`invalid model "${o.model}"`);
  if (o.effort !== undefined && !EFFORTS.has(o.effort)) throw new OptionError(`invalid effort "${o.effort}"`);
  if (o.speed !== undefined && o.speed !== 'default' && o.speed !== 'fast') throw new OptionError(`invalid speed "${o.speed}"`);
  if (o.profileId !== undefined && (typeof o.profileId !== 'string' || !PROFILE.test(o.profileId))) throw new OptionError('invalid profileId');
  if (o.skills !== undefined && (!Array.isArray(o.skills) || o.skills.length > 20 || !o.skills.every((s) => SKILL.test(s)))) {
    throw new OptionError('invalid skills');
  }
}

/**
 * Prepend Aside Tether context to the user's prompt. Aside has no --skill flag and no tab-attachment
 * option, so both travel as a short, clearly delimited preamble the agent can act on
 * (e.g. `attachBrowserTab(targetId)` for referenced tabs).
 */
export function buildPrompt(
  prompt: string,
  ctx: { skills?: string[]; tabs?: Pick<TabInfo, 'id' | 'title' | 'url'>[]; files?: { name: string; rel: string; abs?: string; size: number; mime: string }[]; earlier?: string[] },
): string {
  const lines: string[] = [];
  if (ctx.earlier?.length) lines.push(EARLIER, ...ctx.earlier);
  if (ctx.skills?.length) lines.push(`Use these Aside skills for this task: ${ctx.skills.join(', ')}.`);
  if (ctx.tabs?.length) {
    lines.push('The user is referring to these open browser tabs (attach by targetId when needed):');
    ctx.tabs.forEach((t, i) => lines.push(`[${i + 1}] ${oneLine(t.title) || 'Untitled'} | ${t.url} | targetId ${t.id}`));
  }
  if (ctx.files?.length) {
    lines.push("The user attached these files from their phone. They are in this session's attachments folder (read them from there; to upload one to a website, use the absolute path):");
    ctx.files.forEach((f, i) => lines.push(`[${i + 1}] ${f.abs ?? f.rel} | ${f.mime} | ${formatSize(f.size)}`));
  }
  if (!lines.length) return prompt;
  return `[Context from Aside Tether]\n${lines.join('\n')}\n[/Context]\n\n${prompt}`;
}

const EARLIER = 'This session carries on an earlier one that ran on another model. Its latest messages, oldest first (pages may have changed since):';
const CONTEXT = /^\[Context from [^\]\n]+\]\n([\s\S]*?)\n\[\/Context\]\n*/;
/** Caps of the earlier conversation in the prompt, in characters. */
const EARLIER_USER_MAX = 2_000;
const EARLIER_ANSWER_MAX = 4_000;
const EARLIER_MAX = 24_000;

/**
 * An earlier session's turns as `> ` lines for `buildPrompt` (the prefix keeps them from reading as tab,
 * file or end-of-context lines). The newest messages win when it is too long. A first turn that itself
 * carried on a session keeps those lines, so a second move to another model loses nothing.
 */
export function earlierLines(turns: { user: string | null; answer: string | null }[]): string[] {
  const blocks: string[][] = [];
  const say = (who: string, text: string, max: number) => {
    const t = text.trim();
    if (t) blocks.push(`${who}: ${t.length > max ? `${t.slice(0, max)}… [cut]` : t}`.split('\n').map((l) => `> ${l}`));
  };
  for (const t of turns) {
    const ctx = CONTEXT.exec(t.user ?? '');
    const before = ctx?.[1]!.split('\n').filter((l) => l.startsWith('> '));
    if (before?.length) blocks.push(before);
    say('User', (t.user ?? '').slice(ctx?.[0].length ?? 0), EARLIER_USER_MAX);
    say('Agent', t.answer ?? '', EARLIER_ANSWER_MAX);
  }
  const out: string[][] = [];
  let left = EARLIER_MAX;
  for (const b of blocks.reverse()) {
    left -= b.join('\n').length;
    if (left < 0 && out.length) break;
    out.unshift(b);
  }
  return out.flat();
}

function formatSize(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

const oneLine = (s: string) => s.replace(/\s+/g, ' ').trim().slice(0, 200);

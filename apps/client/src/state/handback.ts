import type { ClientEvent } from '@aside-tether/protocol';

/**
 * Input that actually reached the page: taps, scrolls, typed text and keys. Opening or closing the
 * keyboard, or a tap that sent nothing (no frame painted yet), is not interaction. Touch moves are
 * covered by their start/end, so a drag does not re-render the app 30 times a second.
 */
export function isPageInput(msg: ClientEvent): boolean {
  switch (msg.t) {
    case 'input.touch':
      return msg.phase === 'start' || msg.phase === 'end';
    case 'input.scroll':
    case 'input.text':
    case 'input.key':
    case 'dom.tap':
    case 'dom.scroll':
      return true;
    default:
      return false;
  }
}

/**
 * A finished run's answer that asks the user to do something in the browser: a CAPTCHA, a login,
 * 2FA or a code, or "do X and let me know". Aside has no "waiting for the user" status (its
 * suspensions are Mac-only prompts), so the answer text is the only signal. English and Russian.
 */
const MANUAL_STEP = new RegExp(
  [
    'captcha', 'recaptcha', 'hcaptcha', "i['’]?m not a robot",
    '\\b2fa\\b', '\\bmfa\\b', '\\botp\\b', 'two[- ]factor', 'one[- ]time (?:code|password)', 'verification code', 'security code', 'sms code',
    '\\b(?:log|sign) ?in\\b', '\\blogin\\b', 'authenticat',
    'manual(?:ly)? step', 'do it manually', 'complete (?:it|this|the \\w+) (?:yourself|manually|on your)', 'take over',
    'let me know when', 'tell me when', 'once you(?:[\'’]ve| have)? (?:done|finished|completed|solved|logged|signed|entered)', 'hand (?:it )?back',
    'капч', 'войди', 'войдите', 'залогин', 'авторизу', 'логин', 'код (?:подтвержд|из смс|из sms)', 'двухфактор', 'вручную', 'дай(?:те)? знать', 'скажи(?:те)?,? когда', 'напиши(?:те)?,? когда',
  ].join('|'),
  'i',
);

export function asksForManualStep(answer: string | null | undefined): boolean {
  return !!answer && MANUAL_STEP.test(answer);
}

/**
 * "Hand back" is offered for the session on screen only when the agent needs the user: while a run
 * is live (it waits on a CAPTCHA/2FA the user is solving: the bridge steers it) or when the last
 * finished answer asks for a manual step (the bridge resumes it), and only once the user sent input
 * to the page after the session last started a run or was opened. Plain browsing after a normal
 * answer does not offer it. After a hand back (`handedBackAt`) it waits for new page input.
 */
export function handBackOffered(s: {
  sessionId: string | null | undefined;
  running: boolean;
  lastInputAt: number;
  lastActivity: number;
  handedBackAt?: number;
  lastAnswer?: string | null;
}): boolean {
  if (!s.sessionId || s.lastActivity <= 0 || s.lastInputAt <= Math.max(s.lastActivity, s.handedBackAt ?? 0)) return false;
  return s.running || asksForManualStep(s.lastAnswer);
}

/** Longest note sent with Hand back (a short one-line hint for the agent). */
export const HANDBACK_NOTE_MAX = 200;

/** `agent.handback` params: the note on one line, trimmed and capped; no `note` when empty. */
export function handBackParams(sessionId: string, note: string): { sessionId: string; note?: string } {
  const n = note.replace(/\s+/g, ' ').trim().slice(0, HANDBACK_NOTE_MAX).trim();
  return n ? { sessionId, note: n } : { sessionId };
}

/** Wraps a request so a second call while one is in flight joins it instead of sending again. */
export function singleFlight<T>(fn: () => Promise<T>): () => Promise<T> {
  let inFlight: Promise<T> | null = null;
  return () => {
    if (inFlight) return inFlight;
    const p = fn().finally(() => {
      if (inFlight === p) inFlight = null;
    });
    inFlight = p;
    return p;
  };
}

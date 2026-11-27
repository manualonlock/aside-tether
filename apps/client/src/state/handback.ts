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
      return true;
    default:
      return false;
  }
}

/**
 * "Hand back" is offered for the session on screen once the user sent input to the page after it
 * last started a run or was opened, also while a run is live (the agent waits on a CAPTCHA/2FA the
 * user is solving: the bridge steers a live run, resumes a finished one). After a hand back
 * (`handedBackAt`) it waits for new page input.
 */
export function handBackOffered(s: { sessionId: string | null | undefined; running: boolean; lastInputAt: number; lastActivity: number; handedBackAt?: number }): boolean {
  return !!s.sessionId && s.lastActivity > 0 && s.lastInputAt > Math.max(s.lastActivity, s.handedBackAt ?? 0);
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

import type { ClientEvent } from '@beside/protocol';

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
 * last started a run or was opened, and nothing runs now.
 */
export function handBackOffered(s: { sessionId: string | null | undefined; running: boolean; lastInputAt: number; lastActivity: number }): boolean {
  return !!s.sessionId && !s.running && s.lastActivity > 0 && s.lastInputAt > s.lastActivity;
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

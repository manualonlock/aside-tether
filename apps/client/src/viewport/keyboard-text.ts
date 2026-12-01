import type { BridgeConnection } from '../net/connection.ts';

/** The bridge types at most this many UTF-16 units per `input.text` and drops a longer one. */
export const KEYBOARD_TEXT_CHUNK = 10_000;

/** Cut text into pieces of at most `max` UTF-16 units, never between the halves of a surrogate pair. */
export function chunkText(text: string, max = KEYBOARD_TEXT_CHUNK): string[] {
  const parts: string[] = [];
  for (let i = 0; i < text.length; ) {
    let end = Math.min(text.length, i + max);
    if (end < text.length && isHigh(text.charCodeAt(end - 1)) && isLow(text.charCodeAt(end))) {
      // Keep the pair whole: in the next piece, or in this one when it is all this piece holds.
      end += end - 1 > i ? -1 : 1;
    }
    parts.push(text.slice(i, end));
    i = end;
  }
  return parts;
}

/**
 * Send typed or pasted text as `input.text`. A long paste goes out in pieces, in order on the one
 * socket, so nothing is lost. Returns the notice to show when the connection refused a piece
 * (the rest is not sent: no text with a hole in it), else null.
 */
export function sendKeyboardText(conn: Pick<BridgeConnection, 'send'>, streamId: number, text: string): string | null {
  for (const part of chunkText(text)) {
    const refused = conn.send({ t: 'input.text', streamId, text: part });
    if (refused) return refused;
  }
  return null;
}

const isHigh = (c: number) => c >= 0xd800 && c <= 0xdbff;
const isLow = (c: number) => c >= 0xdc00 && c <= 0xdfff;

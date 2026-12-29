/** The phone's own keyboard: Enter is for new lines there, the round button sends. */
export const touchKeyboard = (): boolean => typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches;

/**
 * Whether this key press sends the message. With a touch screen Enter is a new line, as in every phone
 * messenger; with a mouse Enter sends and Shift+Enter is the new line. Cmd/Ctrl+Enter sends on both.
 */
export function enterSends(e: { key: string; shiftKey: boolean; metaKey: boolean; ctrlKey: boolean; isComposing: boolean }, touch: boolean): boolean {
  if (e.key !== 'Enter' || e.isComposing) return false;
  return e.metaKey || e.ctrlKey || (!touch && !e.shiftKey);
}

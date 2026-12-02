import type { KeyName } from '@aside-tether/protocol';
import { useEffect, useRef } from 'preact/hooks';
import type { BridgeConnection } from '../net/connection.ts';
import { sendKeyboardText } from './keyboard-text.ts';

const SENTINEL = '​';
const KEYS = new Set<string>(['Enter', 'Tab', 'Escape', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End', 'PageUp', 'PageDown', 'Delete']);

/**
 * Mobile keyboards only open for a focused editable element, and Android IMEs report most keys
 * as keyCode 229. So we keep an off-screen textarea focused, read committed text from
 * `beforeinput` / `compositionend`, and forward it as input.text (sent via CDP insertText, so
 * Cyrillic and emoji arrive intact). Deletes map to Backspace.
 */
export function KeyboardProxy({ conn, open, focusKey = 0, onClose, onError }: { conn: BridgeConnection; open: boolean; focusKey?: number; onClose: () => void; onError?: (message: string) => void }) {
  const ref = useRef<HTMLTextAreaElement>(null);
  // Read through a ref: a new onClose on every parent render must not re-attach the listeners,
  // which would reset `composing` mid-composition and send the composed text twice.
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;

  useEffect(() => {
    const ta = ref.current!;
    if (open) {
      ta.value = SENTINEL;
      ta.focus({ preventScroll: true });
    } else ta.blur();
    // focusKey: focus again although `open` stayed true (HTML mode: a tap on a field moved focus into the mirror).
  }, [open, focusKey]);

  useEffect(() => {
    const ta = ref.current!;
    let composing = false;
    // A paste already sent from its `paste` event: its `beforeinput`, if one still comes, is not sent again.
    let pasteSent = false;
    const reset = () => {
      ta.value = SENTINEL;
      ta.setSelectionRange(1, 1);
    };
    const key = (k: KeyName) => {
      const streamId = conn.keyboard.id;
      if (streamId !== null) conn.send({ t: 'input.key', streamId, key: k });
    };
    const text = (value: string) => {
      const streamId = conn.keyboard.id;
      if (streamId === null) return;
      const refused = sendKeyboardText(conn, streamId, value);
      if (refused) onErrorRef.current?.(refused);
    };

    const onBeforeInput = (e: InputEvent) => {
      if (composing || e.inputType === 'insertCompositionText') return;
      e.preventDefault();
      switch (e.inputType) {
        case 'insertText':
        case 'insertReplacementText':
          if (e.data) text(e.data);
          break;
        case 'insertFromPaste':
        case 'insertFromDrop': {
          // A textarea gives the text in `data`, an editable element in `dataTransfer`.
          const value = e.data ?? e.dataTransfer?.getData('text/plain') ?? '';
          if (e.inputType === 'insertFromPaste' && pasteSent) pasteSent = false;
          else if (value) text(value);
          break;
        }
        case 'insertLineBreak':
        case 'insertParagraph':
          key('Enter');
          break;
        case 'deleteContentBackward':
        case 'deleteWordBackward':
          key('Backspace');
          break;
        case 'deleteContentForward':
          key('Delete');
          break;
      }
      reset();
    };
    const onCompStart = () => (composing = true);
    const onCompEnd = (e: CompositionEvent) => {
      composing = false;
      if (e.data) text(e.data);
      reset();
    };
    // Some Android keyboards paste with a `paste` event and no `beforeinput`: the text would land in
    // the proxy and never reach the page. Cancelling the event also stops the browser's own insert.
    const onPaste = (e: ClipboardEvent) => {
      if (composing) return;
      const value = e.clipboardData?.getData('text/plain');
      if (!value) return; // nothing readable here: left to `beforeinput`
      e.preventDefault();
      text(value);
      reset();
      pasteSent = true;
      setTimeout(() => (pasteSent = false), 0);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (composing) return;
      if (KEYS.has(e.key)) {
        e.preventDefault();
        key(e.key as KeyName);
      } else if (e.key === 'Backspace' && ta.value === SENTINEL) {
        // Some keyboards send keydown but no beforeinput when there is nothing to delete.
        e.preventDefault();
        key('Backspace');
      }
    };
    const onBlur = () => onCloseRef.current();

    ta.addEventListener('beforeinput', onBeforeInput);
    ta.addEventListener('compositionstart', onCompStart);
    ta.addEventListener('compositionend', onCompEnd);
    ta.addEventListener('paste', onPaste);
    ta.addEventListener('keydown', onKeyDown);
    ta.addEventListener('blur', onBlur);
    return () => {
      ta.removeEventListener('beforeinput', onBeforeInput);
      ta.removeEventListener('compositionstart', onCompStart);
      ta.removeEventListener('compositionend', onCompEnd);
      ta.removeEventListener('paste', onPaste);
      ta.removeEventListener('keydown', onKeyDown);
      ta.removeEventListener('blur', onBlur);
    };
  }, [conn]);

  return <textarea ref={ref} class="kbd-proxy" autocapitalize="off" autocomplete="off" spellcheck={false} aria-label="Remote keyboard" />;
}

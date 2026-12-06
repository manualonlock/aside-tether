import type { DialogInfo } from '@aside-tether/protocol';
import { useState } from 'preact/hooks';

export function DialogModal({ dialog, onRespond }: { dialog: DialogInfo; onRespond: (accept: boolean, text?: string) => void }) {
  const [text, setText] = useState(dialog.defaultPrompt ?? '');
  return (
    <div class="scrim center page-dialog">
      <section class="modal" role="alertdialog" aria-label="Page dialog">
        <small>{new URL(dialog.url || 'about:blank').host || 'This page'} says</small>
        <p>{dialog.message}</p>
        {dialog.type === 'prompt' && <input value={text} onInput={(e) => setText((e.target as HTMLInputElement).value)} autoFocus />}
        <div class="row end">
          {dialog.type !== 'alert' && (
            <button class="pill ghost" onClick={() => onRespond(false)}>
              Cancel
            </button>
          )}
          <button class="pill" onClick={() => onRespond(true, dialog.type === 'prompt' ? text : undefined)}>
            OK
          </button>
        </div>
      </section>
    </div>
  );
}

import type { QueuedMessage, QueueHold } from '@aside-tether/protocol';
import { IconClose } from './icons.tsx';

const HELD: Record<QueueHold, string> = {
  stopped: 'Paused: the run was stopped',
  failed: 'Paused: the run failed',
  restart: 'Paused: the bridge restarted',
  unsent: 'Aside did not confirm it',
};

/** The chat's messages waiting for the run to end, above the composer. "Send now" does not wait for it. */
export function QueuedMessages({ items, disabled, onSend, onRemove }: { items: readonly QueuedMessage[]; disabled: boolean; onSend: (m: QueuedMessage) => void; onRemove: (m: QueuedMessage) => void }) {
  if (!items.length) return null;
  return (
    <ul class="queued" aria-label="Queued messages">
      {items.map((m) => (
        <li key={m.id}>
          <span class="queued-text">
            <span>{m.text}</span>
            <small>{m.held ? HELD[m.held] : 'Queued'}</small>
          </span>
          <button type="button" class="pill small ghost" disabled={disabled} onClick={() => onSend(m)}>
            Send now
          </button>
          <button type="button" class="queued-x" aria-label="Remove from the queue" disabled={disabled} onClick={() => onRemove(m)}>
            <IconClose size={16} />
          </button>
        </li>
      ))}
    </ul>
  );
}

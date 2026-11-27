import type { EventEmitter } from 'node:events';
import type { Capabilities, Codec, DialogInfo, DriverKind, KeyName, Modifiers, NavAction, PageState, TabInfo, Viewport } from '@aside-tether/protocol';

/** A captured frame, already decoded from base64. */
export interface RawFrame {
  data: Buffer;
  codec: Codec;
  /** CSS viewport the frame represents (for input mapping on the phone). */
  viewport: { width: number; height: number };
  ts: number;
}

/** Input in remote CSS pixels (the hub de-normalises client coordinates). */
export type DriverInput =
  | { type: 'touch'; phase: 'start' | 'move' | 'end' | 'cancel'; points: { id: number; x: number; y: number }[] }
  | { type: 'scroll'; x: number; y: number; dx: number; dy: number }
  | { type: 'text'; text: string }
  | { type: 'key'; key: KeyName; modifiers: Modifiers };

export interface StreamOptions {
  tabId?: string;
  viewport: Viewport;
  quality: number;
  maxFps: number;
}

export interface DriverEvents {
  frame: [RawFrame];
  tabs: [TabInfo[]];
  page: [PageState];
  dialog: [DialogInfo];
  dialogClosed: [string];
  /** The attached tab went away (closed/crashed); the hub ends the stream. */
  streamLost: [string];
  /** The streamed tab stopped producing frames: `reloaded` = it was reloaded to recover. */
  stalled: [tabId: string, reloaded: boolean];
  /** The underlying connection died; the hub reconnects with backoff. */
  down: [Error];
}

/**
 * One implementation per transport to Aside:
 *  - CdpDriver: raw Chrome DevTools Protocol (Page.startScreencast push, Input.dispatchTouchEvent).
 *  - ReplDriver: `aside mcp` REPL (Playwright-style screenshot pull, mouse/keyboard).
 */
export interface BrowserDriver extends EventEmitter<DriverEvents> {
  readonly kind: DriverKind;
  readonly capabilities: Capabilities;

  connect(): Promise<void>;
  close(): Promise<void>;

  listTabs(): Promise<TabInfo[]>;
  createTab(url?: string): Promise<TabInfo>;
  closeTab(tabId: string): Promise<void>;

  /** Attach to a tab (default: the active one), apply the viewport and start producing frames. */
  startStream(opts: StreamOptions): Promise<{ tabId: string }>;
  updateViewport(viewport: Viewport): Promise<void>;
  stopStream(): Promise<void>;
  /**
   * Back-pressure hint from the hub: true while at least one viewer can take a frame.
   * Pull drivers (REPL) only capture while true; push drivers (CDP) may ignore it.
   */
  setFrameDemand(wanted: boolean): void;

  input(ev: DriverInput): Promise<void>;
  navigate(action: NavAction, url?: string): Promise<PageState | null>;
  respondDialog(dialogId: string, accept: boolean, promptText?: string): Promise<void>;
}

/** Turn what the user typed in the URL bar into a navigable URL. */
export function normalizeUrl(input: string): string {
  const s = input.trim();
  if (/^[a-z][a-z0-9+.-]*:/i.test(s)) return s;
  if (/^[^\s]+\.[^\s]{2,}(\/.*)?$/.test(s) || /^localhost(:\d+)?/.test(s)) return `https://${s}`;
  return `https://www.google.com/search?q=${encodeURIComponent(s)}`;
}

export const KEY_CODES: Record<KeyName, { code: string; keyCode: number; text?: string }> = {
  Enter: { code: 'Enter', keyCode: 13, text: '\r' },
  Backspace: { code: 'Backspace', keyCode: 8 },
  Delete: { code: 'Delete', keyCode: 46 },
  Tab: { code: 'Tab', keyCode: 9 },
  Escape: { code: 'Escape', keyCode: 27 },
  ArrowUp: { code: 'ArrowUp', keyCode: 38 },
  ArrowDown: { code: 'ArrowDown', keyCode: 40 },
  ArrowLeft: { code: 'ArrowLeft', keyCode: 37 },
  ArrowRight: { code: 'ArrowRight', keyCode: 39 },
  Home: { code: 'Home', keyCode: 36 },
  End: { code: 'End', keyCode: 35 },
  PageUp: { code: 'PageUp', keyCode: 33 },
  PageDown: { code: 'PageDown', keyCode: 34 },
};

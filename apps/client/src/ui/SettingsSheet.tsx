import type { ScreenshotViewport, VideoCodec } from '@aside-tether/protocol';
import { useEffect, useRef, useState } from 'preact/hooks';
import { closesOnRelease, pullOffset, shadeLeft } from '../state/dismiss-sheet.ts';
import type { Display, Sharpness, VideoSetting, ViewPref, ViewSetting } from '../state/settings.ts';
import type { ThemePref } from '../state/theme.ts';
import type { Transport } from '../state/video.ts';
import { IconAuto, IconClose, IconDesktop, IconLock, IconMoon, IconPhone, IconSun } from './icons.tsx';

interface Props {
  /** Whether the active tab can be screenshotted right now. */
  canScreenshot: boolean;
  onScreenshot: (viewport: ScreenshotViewport) => void;
  /** The Transport and Codec rows (unavailable options are disabled/locked with a hint). */
  video: VideoSetting;
  /** Live numbers of the stream ("H.264 · 15 fps · 55 ms · 714 kbit/s"); null when nothing streams. */
  stats: string | null;
  /** Appearance: follow the phone, or always light / dark. */
  theme: ThemePref;
  onTheme: (v: ThemePref) => void;
  /** Hold the tab count to open the bookmarks (off by default). */
  tabsHold: boolean;
  onTabsHold: (on: boolean) => void;
  showFps: boolean;
  onVideoCodec: (c: VideoCodec) => void;
  onVideoTransport: (t: Transport) => void;
  onShowFps: (on: boolean) => void;
  sharpness: Sharpness;
  /** The dpr each choice casts at on this phone (labels). */
  dpr: Record<Sharpness, number>;
  onSharpness: (v: Sharpness) => void;
  /** Phone layout (tab resized to this screen) or the laptop's desktop layout. */
  display: Display;
  onDisplay: (v: Display) => void;
  /** Picture or HTML (M16); HTML is locked with a hint when the bridge or display cannot do it. Blocked for this tab: Picture, a note and "Try HTML again". */
  view: ViewSetting;
  onView: (v: ViewPref) => void;
  /** "Report a bug": the menu closes and the report form opens. */
  onReportBug: () => void;
  /** "Unpair this phone", after the second tap. */
  onUnpair: () => void;
  /** Called once the sheet has slid away. */
  onDismiss: () => void;
}

/** Matches the .sheet.slide close transition in styles.css. */
const CLOSE_MS = 220;
/** "Unpair this phone" asks for a second tap within this time. */
const UNPAIR_CONFIRM_MS = 3000;
const reducedMotion = () => typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;

export function SettingsSheet({ canScreenshot, onScreenshot, video, stats, theme, onTheme, tabsHold, onTabsHold, showFps, onVideoCodec, onVideoTransport, onShowFps, sharpness, dpr, onSharpness, display, onDisplay, view, onView, onReportBug, onUnpair, onDismiss }: Props) {
  const sheetRef = useRef<HTMLElement>(null);
  const [closing, setClosing] = useState(false);
  /** Pulled down by this many px while the finger is on the handle; null = not dragging. */
  const [pull, setPull] = useState<number | null>(null);
  const drag = useRef<{ id: number; y0: number; lastY: number; lastT: number; speed: number } | null>(null);
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  /** The unpair row was tapped once: the next tap unpairs, until the time is up. */
  const [unpairArmed, setUnpairArmed] = useState(false);
  const unpairTimer = useRef<number | undefined>(undefined);
  useEffect(() => () => clearTimeout(unpairTimer.current), []);
  const tapUnpair = () => {
    clearTimeout(unpairTimer.current);
    if (unpairArmed) return onUnpair();
    setUnpairArmed(true);
    unpairTimer.current = window.setTimeout(() => setUnpairArmed(false), UNPAIR_CONFIRM_MS);
  };

  const close = () => {
    if (closing) return;
    setClosing(true);
    setPull(null);
    timer.current = window.setTimeout(onDismiss, reducedMotion() ? 0 : CLOSE_MS);
  };

  const height = () => sheetRef.current?.offsetHeight ?? 0;
  // Open: no inline style (the CSS slide-in runs). Pulled: follows the finger. Closing: slides away.
  const transform = closing ? 'translateY(100%)' : pull !== null ? `translateY(${pull}px)` : undefined;
  const shade = closing ? 0 : pull !== null ? shadeLeft(pull, height()) : undefined;

  return (
    <div class={`scrim slide${closing ? ' closing' : ''}${pull !== null ? ' dragging' : ''}`} style={shade === undefined ? undefined : { '--shade': shade }} onClick={close}>
      <section
        ref={sheetRef}
        class={`sheet settings slide${pull !== null ? ' dragging' : ''}`}
        style={transform && { transform }}
        role="dialog"
        aria-label="Menu"
        onClick={(e) => e.stopPropagation()}
      >
        <div
          class="sheet-grab"
          onPointerDown={(e) => {
            if ((e.target as Element).closest('button') || closing) return;
            (e.currentTarget as Element).setPointerCapture(e.pointerId);
            drag.current = { id: e.pointerId, y0: e.clientY, lastY: e.clientY, lastT: e.timeStamp, speed: 0 };
            setPull(0);
          }}
          onPointerMove={(e) => {
            const d = drag.current;
            if (!d || d.id !== e.pointerId) return;
            const dt = e.timeStamp - d.lastT;
            if (dt > 0) d.speed = (e.clientY - d.lastY) / dt;
            d.lastY = e.clientY;
            d.lastT = e.timeStamp;
            setPull(pullOffset(d.y0, e.clientY));
          }}
          onPointerUp={(e) => {
            const d = drag.current;
            if (!d || d.id !== e.pointerId) return;
            drag.current = null;
            if (closesOnRelease(pullOffset(d.y0, e.clientY), d.speed, height())) close();
            else setPull(null); // springs back
          }}
          onPointerCancel={() => {
            drag.current = null;
            setPull(null);
          }}
        >
          <span class="grip" aria-hidden="true" />
          <div class="sheet-head">
            <h2>Menu</h2>
            <button class="icon" aria-label="Close" onClick={close}>
              <IconClose size={18} />
            </button>
          </div>
        </div>
        <div class="setting">
          <span class="setting-label" id="set-screenshot">
            Screenshot
          </span>
          <div class="shot-pick" role="group" aria-labelledby="set-screenshot">
            <button type="button" class="shot-pick-btn" disabled={!canScreenshot} onClick={() => onScreenshot('phone')}>
              <IconPhone size={18} />
              <span>Phone</span>
            </button>
            <button type="button" class="shot-pick-btn" disabled={!canScreenshot} onClick={() => onScreenshot('desktop')}>
              <IconDesktop size={18} />
              <span>Desktop</span>
            </button>
          </div>
        </div>
        <div class="setting">
          <span class="setting-label" id="set-theme">
            Appearance
          </span>
          <div class="segmented" role="radiogroup" aria-labelledby="set-theme">
            {(['system', 'light', 'dark'] as const).map((v) => (
              <button key={v} role="radio" aria-checked={theme === v} class={theme === v ? 'on' : ''} onClick={() => onTheme(v)}>
                {v === 'system' ? <IconAuto size={15} /> : v === 'light' ? <IconSun size={15} /> : <IconMoon size={15} />}
                {v === 'system' ? 'System' : v === 'light' ? 'Light' : 'Dark'}
              </button>
            ))}
          </div>
        </div>
        <div class="setting">
          <span class="setting-label" id="set-display">
            Display
          </span>
          <div class="segmented" role="radiogroup" aria-labelledby="set-display">
            {(['phone', 'desktop'] as const).map((v) => (
              <button key={v} role="radio" aria-checked={display === v} class={display === v ? 'on' : ''} onClick={() => onDisplay(v)}>
                {v === 'phone' ? <IconPhone size={15} /> : <IconDesktop size={15} />}
                {v === 'phone' ? 'Phone' : 'Desktop'}
              </button>
            ))}
          </div>
          <p class="muted setting-note">
            {display === 'phone'
              ? 'The laptop tab is resized to this screen and gets its mobile layout.'
              : 'The laptop tab keeps its size and desktop layout, scaled down here. Turn the phone sideways for a bigger picture.'}
          </p>
        </div>
        <div class="setting">
          <span class="setting-label" id="set-view">
            View
          </span>
          <div class="segmented" role="radiogroup" aria-labelledby="set-view">
            {(['picture', 'html'] as const).map((v) => {
              const locked = v === 'html' && !view.htmlEnabled;
              return (
                <button
                  key={v}
                  role="radio"
                  aria-checked={view.value === v}
                  aria-disabled={locked || undefined}
                  class={view.value === v ? 'on' : ''}
                  disabled={locked}
                  title={locked ? (view.lockHint ?? undefined) : undefined}
                  onClick={() => !locked && onView(v)}
                >
                  {locked && <IconLock size={13} />}
                  {v === 'picture' ? 'Picture' : 'HTML'}
                </button>
              );
            })}
          </div>
          <p class="muted setting-note">
            {view.lockHint ??
              view.blockedNote ??
              (view.value === 'html'
                ? 'The page is rebuilt here from its HTML: crisp text, scrolling and zoom on the phone. Read-only: taps do not reach the laptop yet.'
                : 'A live picture of the laptop tab. Taps and scrolling go to the laptop.')}
          </p>
          {view.blockedNote && (
            <button type="button" class="pill small ghost setting-action" onClick={() => onView('html')}>
              Try HTML again
            </button>
          )}
        </div>
        <div class="setting">
          <span class="setting-label" id="set-transport">
            Transport
          </span>
          <div class="segmented" role="radiogroup" aria-labelledby="set-transport">
            {(['ws', 'rtc'] as const).map((t) => {
              const locked = t === 'rtc' && !video.rtcEnabled;
              return (
                <button
                  key={t}
                  role="radio"
                  aria-checked={video.transport === t}
                  aria-disabled={locked || undefined}
                  class={video.transport === t ? 'on' : ''}
                  disabled={locked}
                  title={locked ? (video.lockHint ?? undefined) : undefined}
                  onClick={() => !locked && onVideoTransport(t)}
                >
                  {locked && <IconLock size={13} />}
                  {t === 'ws' ? 'WebSocket' : 'WebRTC'}
                </button>
              );
            })}
          </div>
          <span class="setting-label" id="set-video">
            Codec
          </span>
          <div class="segmented" role="radiogroup" aria-labelledby="set-video">
            {(['jpeg', 'h264'] as const).map((c) => {
              const locked = c === 'h264' && !video.h264Enabled;
              // A WebRTC track cannot carry JPEG (browsers take H.264/VP8/VP9/AV1 only).
              const disabled = locked || (video.transport === 'rtc' && c !== 'h264');
              return (
                <button
                  key={c}
                  role="radio"
                  aria-checked={video.codec === c}
                  aria-disabled={disabled || undefined}
                  class={video.codec === c ? 'on' : ''}
                  disabled={disabled}
                  title={locked ? (video.lockHint ?? undefined) : undefined}
                  onClick={() => !disabled && onVideoCodec(c)}
                >
                  {locked && <IconLock size={13} />}
                  {c === 'jpeg' ? 'JPEG' : 'H.264'}
                </button>
              );
            })}
          </div>
          {video.lockHint && <p class="muted setting-note">{video.lockHint}</p>}
          {video.transport === 'rtc' && <p class="muted setting-note">WebRTC carries H.264 only. If the track doesn't connect, H.264 goes over the WebSocket.</p>}
          {stats && <p class="muted video-stats">{stats}</p>}
        </div>
        <div class="setting">
          <span class="setting-label" id="set-sharpness">
            Picture
          </span>
          <div class="segmented" role="radiogroup" aria-labelledby="set-sharpness">
            {(['sharp', 'fast'] as const).map((v) => (
              <button key={v} role="radio" aria-checked={sharpness === v} class={sharpness === v ? 'on' : ''} onClick={() => onSharpness(v)}>
                {v === 'sharp' ? 'Sharp' : 'Fast'} {dpr[v]}x
              </button>
            ))}
          </div>
          <p class="muted setting-note">Sharp is the laptop's full resolution. Fast sends under half the pixels for a higher frame rate, a bit softer.</p>
        </div>
        <button class="setting setting-row" role="switch" aria-checked={tabsHold} onClick={() => onTabsHold(!tabsHold)}>
          <span class="setting-text">
            <span>Hold Tabs for bookmarks</span>
            <small>Tap the tab button for tabs; press and hold it to open your bookmarks.</small>
          </span>
          <span class={`switch ${tabsHold ? 'on' : ''}`} aria-hidden="true" />
        </button>
        <button class="setting setting-row" role="switch" aria-checked={showFps} onClick={() => onShowFps(!showFps)}>
          <span class="setting-text">
            <span>Show FPS</span>
            <small>Codec, frame rate, latency and bitrate over the page.</small>
          </span>
          <span class={`switch ${showFps ? 'on' : ''}`} aria-hidden="true" />
        </button>
        <button class="setting setting-row" onClick={onReportBug}>
          <span class="setting-text">
            <span>Report a bug</span>
            <small>Describe what went wrong. You see the whole report before it is sent.</small>
          </span>
        </button>
        <button class="setting setting-row unpair" onClick={tapUnpair}>
          <span class="setting-text">
            <span aria-live="polite">{unpairArmed ? 'Tap again to unpair' : 'Unpair this phone'}</span>
            <small>Only this phone. Your pairing link still works.</small>
          </span>
        </button>
      </section>
    </div>
  );
}

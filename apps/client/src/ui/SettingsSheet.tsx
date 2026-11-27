import type { VideoCodec } from '@aside-tether/protocol';
import type { VideoSetting } from '../state/settings.ts';
import { IconClose } from './icons.tsx';

interface Props {
  /** The Video row; null when the bridge has no H.264. */
  video: VideoSetting | null;
  /** Live numbers of the stream ("H.264 · 15 fps · 55 ms · 714 kbit/s"); null when nothing streams. */
  stats: string | null;
  showFps: boolean;
  onVideo: (c: VideoCodec) => void;
  onShowFps: (on: boolean) => void;
  onDismiss: () => void;
}

export function SettingsSheet({ video, stats, showFps, onVideo, onShowFps, onDismiss }: Props) {
  return (
    <div class="scrim" onClick={onDismiss}>
      <section class="sheet settings" role="dialog" aria-label="Settings" onClick={(e) => e.stopPropagation()}>
        <div class="sheet-head">
          <h2>Settings</h2>
          <button class="icon" aria-label="Close" onClick={onDismiss}>
            <IconClose size={18} />
          </button>
        </div>
        {video && (
          <div class="setting">
            <span class="setting-label" id="set-video">
              Video
            </span>
            {video.supported ? (
              <div class="segmented" role="radiogroup" aria-labelledby="set-video">
                {(['jpeg', 'h264'] as const).map((c) => (
                  <button key={c} role="radio" aria-checked={video.value === c} class={video.value === c ? 'on' : ''} onClick={() => onVideo(c)}>
                    {c === 'jpeg' ? 'JPEG' : 'H.264'}
                  </button>
                ))}
              </div>
            ) : (
              <p class="muted setting-note">H.264 isn't available in this browser (no WebCodecs H.264 decoder).</p>
            )}
            {stats && <p class="muted video-stats">{stats}</p>}
          </div>
        )}
        <button class="setting setting-row" role="switch" aria-checked={showFps} onClick={() => onShowFps(!showFps)}>
          <span class="setting-text">
            <span>Show FPS</span>
            <small>Codec, frame rate, latency and bitrate over the page.</small>
          </span>
          <span class={`switch ${showFps ? 'on' : ''}`} aria-hidden="true" />
        </button>
      </section>
    </div>
  );
}

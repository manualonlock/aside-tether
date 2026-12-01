import type { ServerMessageOf } from '@aside-tether/protocol';
import type { BridgeConnection } from './connection.ts';

/** The bridge closes a peer 6 s after the answer; this side gives up a little later. */
const CONNECT_MS = 8_000;
/**
 * Live, but no picture on the track this long: give up on it. With packet loss the first keyframe
 * may not complete (NACKs lost too) until the encoder's next one, up to a GOP (~3 s) later.
 */
const FIRST_PICTURE_MS = 6_000;
/**
 * `disconnected` this long without coming back: give up. The browser itself only says `failed`
 * many seconds later, and until then the picture is frozen while the WebSocket could carry it.
 */
const DISCONNECTED_MS = 2_000;

export interface RtcLinkEvents {
  /** The bridge sends video over the track now, not the WebSocket. */
  onLive(): void;
  onMark(m: ServerMessageOf<'rtc.stream'>): void;
  /** The peer is gone; the bridge sends H.264 over the WebSocket again. Called once. */
  onClosed(reason: string): void;
}

/**
 * Android Chrome offers no candidate on the Tailscale VPN interface until the page may use the
 * microphone (or camera), and the bridge only accepts tailnet candidates. One grant per origin is
 * enough; the stream is stopped at once and no audio is recorded or sent.
 */
export async function ensureTailnetCandidates(ua = navigator.userAgent): Promise<void> {
  if (!/Android/i.test(ua)) return;
  try {
    const st = await navigator.permissions.query({ name: 'microphone' as PermissionName });
    if (st.state === 'granted') return;
  } catch {
    /* no Permissions API for the microphone: ask */
  }
  const s = await navigator.mediaDevices.getUserMedia({ audio: true });
  s.getTracks().forEach((t) => t.stop());
}

/**
 * One WebRTC attempt on the current socket: the bridge offers a send-only H.264 track, this side
 * answers and plays it into `video`. Signalling runs over the bridge WebSocket.
 */
export class RtcLink {
  pcId: string | null = null;
  /** Track bitrate, sampled once a second while live (the WebSocket byte count no longer applies). */
  kbps = 0;
  private sampler: number | undefined;
  private conn: BridgeConnection;
  private video: HTMLVideoElement;
  private ev: RtcLinkEvents;
  private pc: RTCPeerConnection | null = null;
  private remoteSet = false;
  private pendingIce: RTCIceCandidateInit[] = [];
  private offs: (() => void)[] = [];
  private timer: number | undefined;
  /** Runs while the peer is `disconnected`. */
  private iceTimer: number | undefined;
  private done = false;
  private live = false;

  constructor(conn: BridgeConnection, video: HTMLVideoElement, ev: RtcLinkEvents) {
    this.conn = conn;
    this.video = video;
    this.ev = ev;
  }

  async start(): Promise<void> {
    const conn = this.conn;
    this.offs.push(
      conn.on('rtc.ice', (m) => {
        if (m.pcId !== this.pcId && this.pcId !== null) return;
        if (this.pc && this.remoteSet) void this.pc.addIceCandidate(m.candidate).catch(() => {});
        else this.pendingIce.push(m.candidate);
      }),
      conn.on('rtc.state', (m) => {
        if (m.pcId !== this.pcId) return;
        if (m.state === 'closed') return this.finish(m.reason ?? 'closed by the bridge');
        if (this.live) return;
        this.live = true;
        clearTimeout(this.timer);
        this.timer = window.setTimeout(() => this.stop(`no picture within ${FIRST_PICTURE_MS / 1000} s`), FIRST_PICTURE_MS);
        this.sampleBitrate();
        this.ev.onLive();
      }),
      conn.on('rtc.stream', (m) => {
        if (m.pcId === this.pcId) this.ev.onMark(m);
      }),
    );
    try {
      await ensureTailnetCandidates();
      if (this.done) return;
      const { pcId, sdp } = await conn.request('rtc.start', {});
      this.pcId = pcId;
      if (this.done) return void conn.request('rtc.stop', { pcId }).catch(() => {});
      // Host candidates only: the bridge is on the tailnet, and asks no STUN server either.
      const pc = (this.pc = new RTCPeerConnection({ iceServers: [] }));
      pc.ontrack = (e) => {
        // A remote screen, not a call: show each frame as soon as it decodes, never buffer for smoothness.
        (e.receiver as RTCRtpReceiver & { jitterBufferTarget?: number | null }).jitterBufferTarget = 0;
        this.video.srcObject = e.streams[0] ?? new MediaStream([e.track]);
        void this.video.play().catch(() => {});
      };
      // No candidates go to the bridge: it never dials the phone, it answers this side's checks.
      pc.onconnectionstatechange = () => {
        if (pc.connectionState === 'failed') this.stop('ICE failed');
        else if (pc.connectionState === 'disconnected') {
          this.iceTimer ??= window.setTimeout(() => this.stop('ICE disconnected'), DISCONNECTED_MS);
        } else if (pc.connectionState === 'connected') {
          clearTimeout(this.iceTimer);
          this.iceTimer = undefined;
        }
      };
      await pc.setRemoteDescription({ type: 'offer', sdp });
      this.remoteSet = true;
      for (const c of this.pendingIce.splice(0)) void pc.addIceCandidate(c).catch(() => {});
      await pc.setLocalDescription(await pc.createAnswer());
      if (this.done) return;
      await conn.request('rtc.answer', { pcId, sdp: pc.localDescription!.sdp });
      // Live may already have come (ICE starts with setLocalDescription): its picture deadline stands.
      if (this.done || this.live) return;
      this.timer = window.setTimeout(() => this.stop(`not connected within ${CONNECT_MS / 1000} s`), CONNECT_MS);
    } catch (e) {
      const err = e as Error;
      this.stop(err.name === 'NotAllowedError' ? 'microphone permission denied' : err.message || String(e));
    }
  }

  private sampleBitrate(): void {
    let last: { bytes: number; at: number } | null = null;
    clearInterval(this.sampler);
    this.sampler = window.setInterval(async () => {
      const stats = await this.pc?.getStats().catch(() => null);
      let bytes = 0;
      stats?.forEach((r) => {
        if (r.type === 'inbound-rtp' && r.kind === 'video') bytes += r.bytesReceived ?? 0;
      });
      const at = performance.now();
      if (last && at > last.at) this.kbps = Math.round(((bytes - last.bytes) * 8) / (at - last.at));
      last = { bytes, at };
    }, 1000);
  }

  /** A track frame was painted: the first one ends the wait for a picture. */
  painted(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  /** Stop from this side; the bridge goes back to the WebSocket. */
  stop(reason: string): void {
    if (this.done) return;
    if (this.pcId && this.conn.state === 'open') void this.conn.request('rtc.stop', { pcId: this.pcId }).catch(() => {});
    this.finish(reason);
  }

  private finish(reason: string): void {
    if (this.done) return;
    this.done = true;
    clearTimeout(this.timer);
    clearTimeout(this.iceTimer);
    clearInterval(this.sampler);
    this.offs.forEach((off) => off());
    this.offs = [];
    this.pc?.close();
    this.pc = null;
    this.video.srcObject = null;
    this.ev.onClosed(reason);
  }
}

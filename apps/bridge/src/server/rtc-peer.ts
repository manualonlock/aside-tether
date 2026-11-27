/**
 * Experimental WebRTC output (--rtc): one send-only H.264 track per phone socket. werift is an
 * optional dependency and is imported only here, only when the flag is on; the hub sees the
 * `RtcPeer` interface (tests use a fake).
 */
import { randomBytes } from 'node:crypto';
import { networkInterfaces } from 'node:os';
import type { RtcCandidate } from '@aside-tether/protocol';

export type RtcPeerState = 'connected' | 'disconnected' | 'failed' | 'closed';

export interface RtcPeerEvents {
  onCandidate(c: RtcCandidate): void;
  onState(s: RtcPeerState): void;
  /** The phone asked for a keyframe (PLI/FIR). */
  onKeyFrameRequest(kind: string): void;
}

export interface RtcPeer {
  readonly pcId: string;
  setAnswer(sdp: string): Promise<void>;
  addCandidate(c: RtcCandidate): Promise<void>;
  /** One access unit as RTP payloads (`packetizeH264`): marker on the last, all with `rtpTs`. */
  send(payloads: Buffer[], rtpTs: number): void;
  close(): Promise<void>;
}

/** Creates a peer and its offer. */
export type RtcFactory = (events: RtcPeerEvents) => Promise<{ peer: RtcPeer; sdp: string }>;

const MAX_SDP = 64 * 1024;
const MAX_CANDIDATE = 1024;
const MAX_REMOTE_CANDIDATES = 64;

/** 100.64.0.0/10: Tailscale (CGNAT) addresses. */
export function isTailnetIPv4(ip: string): boolean {
  const p = ip.split('.').map(Number);
  return p.length === 4 && p.every((n) => Number.isInteger(n) && n >= 0 && n <= 255) && p[0] === 100 && (p[1]! & 0xc0) === 64;
}

export function tailnetIPv4(): string | null {
  for (const list of Object.values(networkInterfaces())) {
    for (const a of list ?? []) if (a.family === 'IPv4' && isTailnetIPv4(a.address)) return a.address;
  }
  return null;
}

/**
 * Only UDP candidates on a tailnet IPv4 address are used: no LAN, no IPv6, and no `.local`
 * (an mDNS name would make werift open port 5353 on every interface).
 */
export function acceptCandidate(candidate: string): boolean {
  if (candidate.length > MAX_CANDIDATE) return false;
  const f = candidate.replace(/^a=/, '').replace(/^candidate:/, '').trim().split(/\s+/);
  return f.length >= 8 && f[2]!.toLowerCase() === 'udp' && isTailnetIPv4(f[4]!);
}

/** The answer's own candidate lines go through the same filter. */
export function filterSdpCandidates(sdp: string): string {
  return sdp
    .split('\r\n')
    .filter((l) => !l.startsWith('a=candidate:') || acceptCandidate(l))
    .join('\r\n');
}

/** RTP fixed header; werift fills in SSRC and payload type for its track. */
function rtpPacket(payload: Buffer, seq: number, ts: number, marker: boolean): Buffer {
  const h = Buffer.alloc(12);
  h[0] = 0x80;
  h[1] = (marker ? 0x80 : 0) | 96;
  h.writeUInt16BE(seq, 2);
  h.writeUInt32BE(ts >>> 0, 4);
  return Buffer.concat([h, payload]);
}

export async function loadWeriftFactory(opts: { host: string; ports: [number, number] | null; log: (m: string) => void }): Promise<RtcFactory> {
  const w = await import('werift');
  const h264 = () =>
    new w.RTCRtpCodecParameters({
      mimeType: 'video/H264',
      clockRate: 90000,
      rtcpFeedback: [{ type: 'nack' }, { type: 'nack', parameter: 'pli' }, { type: 'ccm', parameter: 'fir' }],
      // Constrained baseline, as the encoder makes it; level-asymmetry lets the phone take level 4.0.
      parameters: 'profile-level-id=42e01f;packetization-mode=1;level-asymmetry-allowed=1',
    });

  return async (events) => {
    const pc = new w.RTCPeerConnection({
      codecs: { video: [h264()] },
      iceServers: [],
      // werift asks stun.l.google.com by default: a 5 s gather stall and this Mac's address sent out.
      iceUseDefaultStunServer: false,
      iceUseIpv6: false,
      iceUseTcp: false,
      iceUseLinkLocalAddress: false,
      iceInterfaceAddresses: { udp4: opts.host },
      ...(opts.ports ? { icePortRange: opts.ports } : {}),
      certificateScope: 'peerConnection',
    });
    const pcId = randomBytes(6).toString('base64url');
    const tr = pc.addTransceiver('video', { direction: 'sendonly' });
    let seq = randomBytes(2).readUInt16BE(0);
    let remoteCandidates = 0;
    let closed = false;

    tr.sender.onKeyFrameRequest.subscribe((kind: unknown) => events.onKeyFrameRequest(String(kind)));
    pc.onIceCandidate.subscribe((c) => {
      const json = c?.toJSON();
      if (json?.candidate && acceptCandidate(json.candidate)) events.onCandidate({ candidate: json.candidate, sdpMid: json.sdpMid ?? null, sdpMLineIndex: json.sdpMLineIndex ?? null });
    });
    pc.connectionStateChange.subscribe((s) => {
      if (s === 'connected' || s === 'disconnected' || s === 'failed' || s === 'closed') events.onState(s);
    });

    await pc.setLocalDescription(await pc.createOffer());
    const sdp = filterSdpCandidates(pc.localDescription!.sdp);

    const peer: RtcPeer = {
      pcId,
      async setAnswer(answer) {
        if (answer.length > MAX_SDP) throw new Error('answer too large');
        await pc.setRemoteDescription({ type: 'answer', sdp: filterSdpCandidates(answer) });
      },
      async addCandidate(c) {
        if (!c?.candidate || !acceptCandidate(c.candidate) || ++remoteCandidates > MAX_REMOTE_CANDIDATES) return;
        await pc.addIceCandidate({ candidate: c.candidate, sdpMid: c.sdpMid ?? undefined, sdpMLineIndex: c.sdpMLineIndex ?? undefined }).catch((e: Error) => opts.log(`rtc ${pcId}: candidate refused: ${e.message}`));
      },
      send(payloads, rtpTs) {
        if (closed) return;
        payloads.forEach((p, i) => {
          seq = (seq + 1) & 0xffff;
          void tr.sender.sendRtp(rtpPacket(p, seq, rtpTs, i === payloads.length - 1)).catch(() => {});
        });
      },
      async close() {
        if (closed) return;
        closed = true;
        await pc.close().catch(() => {});
      },
    };
    return { peer, sdp };
  };
}

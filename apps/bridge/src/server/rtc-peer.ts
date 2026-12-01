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
  /** One access unit as RTP payloads (`packetizeH264`): marker on the last, all with `rtpTs`. */
  send(payloads: Buffer[], rtpTs: number): void;
  close(): Promise<void>;
}

/** Creates a peer and its offer. */
export type RtcFactory = (events: RtcPeerEvents) => Promise<{ peer: RtcPeer; sdp: string }>;

const MAX_SDP = 64 * 1024;
const MAX_CANDIDATE = 1024;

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

/** Only UDP candidates on a tailnet IPv4 address are offered: no LAN, no IPv6, no `.local`. */
export function acceptCandidate(candidate: string): boolean {
  if (candidate.length > MAX_CANDIDATE) return false;
  const f = candidate.replace(/^a=/, '').replace(/^candidate:/, '').trim().split(/\s+/);
  return f.length >= 8 && f[2]!.toLowerCase() === 'udp' && isTailnetIPv4(f[4]!);
}

/** Our offer advertises only tailnet candidates. */
export function filterSdpCandidates(sdp: string): string {
  return sdp
    .split('\r\n')
    .filter((l) => !l.startsWith('a=candidate:') || acceptCandidate(l))
    .join('\r\n');
}

/**
 * The bridge never dials the phone: the answer's candidates are dropped and none are trickled.
 * The phone's checks reach the bridge on the tailnet, and ICE answers on that path (a
 * peer-reflexive candidate). Dialing out does not help and can hurt: a Mac or phone whose
 * endpoint security drops unsolicited inbound UDP (seen with an EDR on a laptop client) then
 * also blocks the phone's own checks on that 5-tuple, and ICE never connects.
 */
export function withoutCandidates(sdp: string): string {
  return sdp
    .split(/\r?\n/)
    .filter((l) => !l.startsWith('a=candidate:') && l !== 'a=end-of-candidates')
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
    let closed = false;

    tr.sender.onKeyFrameRequest.subscribe((kind: unknown) => events.onKeyFrameRequest(String(kind)));
    pc.onIceCandidate.subscribe((c) => {
      const json = c?.toJSON();
      if (json?.candidate && acceptCandidate(json.candidate)) events.onCandidate({ candidate: json.candidate, sdpMid: json.sdpMid ?? null, sdpMLineIndex: json.sdpMLineIndex ?? null });
    });
    pc.iceConnectionStateChange.subscribe((s) => opts.log(`rtc ${pcId}: ice ${s}`));
    pc.connectionStateChange.subscribe((s) => {
      if (s === 'connected' || s === 'disconnected' || s === 'failed' || s === 'closed') events.onState(s);
    });

    try {
      await pc.setLocalDescription(await pc.createOffer());
    } catch (e) {
      await pc.close().catch(() => {});
      throw e;
    }
    const raw = pc.localDescription!.sdp;
    // No candidate at all: werift bound no UDP socket (ports taken or used up, host not on this Mac).
    // Fail the offer now, with the cause; else the phone only learns at the connect deadline.
    if (!/^a=candidate:/m.test(raw)) {
      await pc.close().catch(() => {});
      throw new Error(`no free UDP port on ${opts.host}${opts.ports ? ` in ${opts.ports.join('-')}` : ''}`);
    }
    const sdp = filterSdpCandidates(raw);

    const peer: RtcPeer = {
      pcId,
      async setAnswer(answer) {
        if (answer.length > MAX_SDP) throw new Error('answer too large');
        await pc.setRemoteDescription({ type: 'answer', sdp: withoutCandidates(answer) });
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
        // Loss recovery at a glance (werift keeps these on the sender; not a public API).
        const st = (tr.sender as unknown as { stats?: { nackCount?: number; pliCount?: number; firCount?: number } }).stats;
        if (st) opts.log(`rtc ${pcId}: phone asked for ${st.nackCount ?? 0} NACK, ${st.pliCount ?? 0} PLI, ${st.firCount ?? 0} FIR`);
        await pc.close().catch(() => {});
      },
    };
    return { peer, sdp };
  };
}

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { acceptCandidate, filterSdpCandidates, isTailnetIPv4, loadWeriftFactory, withoutCandidates } from './rtc-peer.ts';

test('only tailnet IPv4 UDP candidates are accepted', () => {
  assert.equal(isTailnetIPv4('100.64.0.1'), true);
  assert.equal(isTailnetIPv4('100.127.255.254'), true);
  assert.equal(isTailnetIPv4('100.128.0.1'), false);
  assert.equal(isTailnetIPv4('100.63.0.1'), false);
  assert.equal(isTailnetIPv4('192.168.0.82'), false);
  const c = (ip: string, proto = 'udp') => `candidate:1 1 ${proto} 2122063615 ${ip} 58182 typ host generation 0 ufrag gQ57`;
  assert.equal(acceptCandidate(c('100.108.137.117')), true);
  assert.equal(acceptCandidate('a=' + c('100.108.137.117')), true);
  assert.equal(acceptCandidate(c('100.108.137.117', 'tcp')), false);
  assert.equal(acceptCandidate(c('192.168.0.117')), false);
  assert.equal(acceptCandidate(c('fd7a:115c:a1e0::238:8976')), false);
  assert.equal(acceptCandidate(c('3f1c0b4e-1234-4f6a-9b2c-0d1e2f3a4b5c.local')), false, 'mDNS names are refused');
  assert.equal(acceptCandidate(c('100.108.137.117') + ' x'.repeat(600)), false, 'size limit');
  assert.equal(acceptCandidate('garbage'), false);
});

test('filterSdpCandidates keeps every other line', () => {
  const sdp = ['v=0', 'm=video 9 UDP/TLS/RTP/SAVPF 96', 'a=candidate:1 1 udp 1 100.100.1.1 5000 typ host', 'a=candidate:2 1 udp 1 10.0.0.1 5000 typ host', 'a=mid:0', ''].join('\r\n');
  assert.equal(filterSdpCandidates(sdp), ['v=0', 'm=video 9 UDP/TLS/RTP/SAVPF 96', 'a=candidate:1 1 udp 1 100.100.1.1 5000 typ host', 'a=mid:0', ''].join('\r\n'));
});

test('the answer loses all its candidates: the bridge never dials the phone', () => {
  const sdp = ['v=0', 'a=candidate:1 1 udp 1 100.100.1.1 5000 typ host', 'a=candidate:2 1 udp 1 192.168.0.5 5000 typ host', 'a=end-of-candidates', 'a=mid:0', ''].join('\r\n');
  assert.equal(withoutCandidates(sdp), ['v=0', 'a=mid:0', ''].join('\r\n'));
  assert.equal(withoutCandidates(sdp.replaceAll('\r\n', '\n')), ['v=0', 'a=mid:0', ''].join('\r\n'), 'LF-only answers too');
});

const hasWerift = await import('werift').then(() => true, () => false);

test('werift: an offer with one send-only H.264 track and no public STUN, then close', { skip: !hasWerift && 'werift not installed' }, async () => {
  const make = await loadWeriftFactory({ host: '127.0.0.1', ports: null, log: () => {} });
  const states: string[] = [];
  const started = Date.now();
  const { peer, sdp } = await make({ onCandidate: () => {}, onState: (s) => states.push(s), onKeyFrameRequest: () => {} });
  assert.ok(Date.now() - started < 3000, 'no STUN gather stall');
  assert.match(sdp, /m=video /);
  assert.match(sdp, /a=sendonly/);
  assert.match(sdp, /H264\/90000/);
  assert.match(sdp, /packetization-mode=1/);
  assert.doesNotMatch(sdp, /a=candidate:/, '127.0.0.1 is not a tailnet address: filtered out');
  assert.ok(peer.pcId.length > 0);
  await peer.close();
  await peer.close();
});

/** Two neighbouring UDP ports on 127.0.0.1 held by this test (OS-chosen): werift cannot bind in that range. */
async function heldUdpRange(): Promise<{ ports: [number, number]; release: () => Promise<void> }> {
  const { createSocket } = await import('node:dgram');
  const bind = (port: number) =>
    new Promise<import('node:dgram').Socket | null>((resolve) => {
      const sock = createSocket('udp4');
      sock.once('error', () => resolve(null)).bind(port, '127.0.0.1', () => resolve(sock));
    });
  const close = (sock: import('node:dgram').Socket) => new Promise<void>((resolve) => sock.close(() => resolve()));
  for (let i = 0; i < 20; i++) {
    const a = (await bind(0))!;
    const first = a.address().port;
    const b = first < 65535 ? await bind(first + 1) : null;
    if (b) return { ports: [first, first + 1], release: async () => void (await Promise.all([close(a), close(b)])) };
    await close(a);
  }
  throw new Error('no two neighbouring free UDP ports');
}

test('B-054 werift: no UDP port to bind in --rtc-ports fails the offer at once and names the host and ports', { skip: !hasWerift && 'werift not installed' }, async () => {
  const held = await heldUdpRange();
  try {
    const make = await loadWeriftFactory({ host: '127.0.0.1', ports: held.ports, log: () => {} });
    const started = Date.now();
    await assert.rejects(
      make({ onCandidate: () => {}, onState: () => {}, onKeyFrameRequest: () => {} }),
      new RegExp(`^Error: no free UDP port on 127\\.0\\.0\\.1 in ${held.ports.join('-')}$`),
    );
    assert.ok(Date.now() - started < 3000, 'fails fast, not at the 6 s connect deadline');
  } finally {
    await held.release();
  }
});

test('B-054 werift: a host that is not on this Mac fails the offer at once', { skip: !hasWerift && 'werift not installed' }, async () => {
  // TEST-NET-1 (RFC 5737): never an address of this machine, so no socket binds to it.
  const make = await loadWeriftFactory({ host: '192.0.2.1', ports: null, log: () => {} });
  await assert.rejects(make({ onCandidate: () => {}, onState: () => {}, onKeyFrameRequest: () => {} }), /^Error: no free UDP port on 192\.0\.2\.1$/);
});

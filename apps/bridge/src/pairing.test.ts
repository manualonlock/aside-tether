import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ensureTailscaleServe, localOrigin, pairingBase, pairingUrl, type ExecFn } from './pairing.ts';

describe('pairing helpers', () => {
  it('formats localOrigin and maps 0.0.0.0 to 127.0.0.1', () => {
    assert.equal(localOrigin('127.0.0.1', 8787), 'http://127.0.0.1:8787');
    assert.equal(localOrigin('0.0.0.0', 8787), 'http://127.0.0.1:8787');
    assert.equal(pairingUrl('http://127.0.0.1:8787', 'abc+123'), 'http://127.0.0.1:8787/#token=abc%2B123');
  });

  it('localOrigin puts an IPv6 host in brackets, as a URL needs it (B-074)', () => {
    assert.equal(localOrigin('::1', 8787), 'http://[::1]:8787');
    assert.equal(localOrigin('fd7a:115c:a1e0::1', 47132), 'http://[fd7a:115c:a1e0::1]:47132');
    assert.equal(new URL(localOrigin('::1', 8787)).port, '8787');
    assert.equal(localOrigin('localhost', 8787), 'http://localhost:8787');
  });

  it('ensureTailscaleServe is a no-op when port is already served', async () => {
    const calls: string[][] = [];
    const exec: ExecFn = async (_file, args) => {
      calls.push(args);
      return {
        stdout: JSON.stringify({
          Web: {
            'mac.tail.ts.net:443': { Handlers: { '/': { Proxy: 'http://127.0.0.1:8787' } } },
          },
        }),
        stderr: '',
      };
    };

    const res = await ensureTailscaleServe(8787, exec);
    assert.deepEqual(res, { origin: 'https://mac.tail.ts.net', started: false });
    assert.deepEqual(calls, [['serve', 'status', '--json']]);
  });

  it('ensureTailscaleServe starts tailscale serve --bg when not yet served', async () => {
    const calls: string[][] = [];
    let served = false;
    const exec: ExecFn = async (_file, args) => {
      calls.push(args);
      if (args[1] === 'status') {
        return {
          stdout: JSON.stringify(
            served
              ? { Web: { 'mac.tail.ts.net:443': { Handlers: { '/': { Proxy: 'http://127.0.0.1:8787' } } } } }
              : { Web: {} },
          ),
          stderr: '',
        };
      }
      if (args[1] === '--bg') {
        served = true;
        return { stdout: '', stderr: '' };
      }
      throw new Error(`unexpected args: ${args.join(' ')}`);
    };

    const res = await ensureTailscaleServe(8787, exec);
    assert.deepEqual(res, { origin: 'https://mac.tail.ts.net', started: true });
    assert.deepEqual(calls, [
      ['serve', 'status', '--json'],
      ['serve', '--bg', '8787'],
      ['serve', 'status', '--json'],
    ]);
  });

  it('ensureTailscaleServe returns error when tailscale serve --bg fails', async () => {
    const exec: ExecFn = async (_file, args) => {
      if (args[1] === 'status') return { stdout: '{}', stderr: '' };
      const err = Object.assign(new Error('Command failed'), { stderr: 'Serve is not enabled on your tailnet.' });
      throw err;
    };

    const res = await ensureTailscaleServe(8787, exec);
    assert.equal(res.origin, null);
    assert.equal(res.started, false);
    assert.equal(res.error, 'Serve is not enabled on your tailnet.');
  });

  // B-071: a scripted `tailscale`: `serve status --json` answers from `status`, `status --json` names the machine,
  // every other call is recorded as a change to the serve config and applied by `onServe`.
  const scripted = (status: unknown | (() => unknown), onServe: (args: string[]) => void = () => {}) => {
    const calls: string[][] = [];
    const exec: ExecFn = async (_file, args) => {
      calls.push(args);
      if (args[0] === 'serve' && args[1] === 'status') {
        const value = typeof status === 'function' ? (status as () => unknown)() : status;
        if (value instanceof Error) throw value;
        return { stdout: typeof value === 'string' ? value : JSON.stringify(value), stderr: '' };
      }
      if (args[0] === 'status') return { stdout: JSON.stringify({ Self: { DNSName: 'mac.tail.ts.net.' } }), stderr: '' };
      onServe(args);
      return { stdout: '', stderr: '' };
    };
    const changes = () => calls.filter((args) => args[0] === 'serve' && args[1] !== 'status');
    return { exec, calls, changes };
  };
  const web = (entries: Record<string, string>) => ({
    TCP: Object.fromEntries(Object.keys(entries).map((key) => [key.split(':').pop()!, { HTTPS: true }])),
    Web: Object.fromEntries(Object.entries(entries).map(([key, proxy]) => [key, { Handlers: { '/': { Proxy: proxy } } }])),
  });
  const foreign443 = web({ 'mac.tail.ts.net:443': 'http://127.0.0.1:8787' });

  it('ensureTailscaleServe leaves a foreign :443 entry alone and serves the bridge on its own HTTPS port (B-071)', async () => {
    let status: unknown = foreign443;
    const ts = scripted(() => status, () => {
      status = web({ 'mac.tail.ts.net:443': 'http://127.0.0.1:8787', 'mac.tail.ts.net:47134': 'http://127.0.0.1:47134' });
    });

    const res = await ensureTailscaleServe(47134, ts.exec);
    assert.deepEqual(ts.changes(), [['serve', '--bg', '--https=47134', 'http://127.0.0.1:47134']]);
    assert.deepEqual(res, { origin: 'https://mac.tail.ts.net:47134', started: true });
  });

  it('ensureTailscaleServe treats a TCP forward or a foreground serve on :443 as taken (B-071)', async () => {
    for (const status of [
      { TCP: { '443': { TCPForward: '127.0.0.1:22' } } },
      { Foreground: { 'session-1': foreign443 } },
    ]) {
      const ts = scripted(status);
      await ensureTailscaleServe(47134, ts.exec);
      assert.deepEqual(ts.changes(), [['serve', '--bg', '--https=47134', 'http://127.0.0.1:47134']], JSON.stringify(status));
    }
  });

  it('ensureTailscaleServe keeps the bare `serve --bg <port>` when :443 is free, also for a `null` config (B-071)', async () => {
    for (const status of ['{}', 'null', web({ 'mac.tail.ts.net:8443': 'http://127.0.0.1:3000' })]) {
      const ts = scripted(status);
      const res = await ensureTailscaleServe(8787, ts.exec);
      assert.deepEqual(ts.changes(), [['serve', '--bg', '8787']], JSON.stringify(status));
      assert.equal(res.error, undefined);
    }
  });

  it('ensureTailscaleServe changes nothing when the serve status cannot be read (B-071)', async () => {
    for (const status of [Object.assign(new Error('Command failed'), { stderr: 'failed to connect to local tailscaled' }), 'not json', '[]']) {
      const ts = scripted(status);
      const res = await ensureTailscaleServe(47134, ts.exec);
      assert.deepEqual(ts.changes(), [], String(status));
      assert.equal(res.origin, null);
      assert.equal(res.started, false);
      assert.match(res.error ?? '', /could not read `tailscale serve status`/);
      assert.match(res.error ?? '', /tailscale serve --bg --https=47134 http:\/\/127\.0\.0\.1:47134$/);
    }
    const down = scripted(Object.assign(new Error('Command failed'), { stderr: 'failed to connect to local tailscaled' }));
    assert.match((await ensureTailscaleServe(47134, down.exec)).error ?? '', /failed to connect to local tailscaled/);
  });

  it('ensureTailscaleServe refuses when :443 and the bridge port are both taken, and names a free port (B-071)', async () => {
    const both = { 'mac.tail.ts.net:443': 'http://127.0.0.1:8787', 'mac.tail.ts.net:47134': 'http://127.0.0.1:3000' };
    const ts = scripted(web(both));
    const res = await ensureTailscaleServe(47134, ts.exec);
    assert.deepEqual(ts.changes(), []);
    assert.equal(res.origin, null);
    assert.equal(res.started, false);
    assert.match(res.error ?? '', /HTTPS ports 443 and 47134 already have other `tailscale serve` entries/);
    assert.match(res.error ?? '', /tailscale serve --bg --https=8443 http:\/\/127\.0\.0\.1:47134$/);

    // 8443 taken as well: the next one; nothing left: the user picks the port.
    const next = await ensureTailscaleServe(47134, scripted(web({ ...both, 'mac.tail.ts.net:8443': 'http://127.0.0.1:3001' })).exec);
    assert.match(next.error ?? '', /tailscale serve --bg --https=10000 http:\/\/127\.0\.0\.1:47134$/);
    const none = await ensureTailscaleServe(47134, scripted(web({
      ...both, 'mac.tail.ts.net:8443': 'http://127.0.0.1:3001', 'mac.tail.ts.net:10000': 'http://127.0.0.1:3002',
    })).exec);
    assert.match(none.error ?? '', /tailscale serve --bg --https=<free port> http:\/\/127\.0\.0\.1:47134$/);
  });

  it('pairingBase never names the bare tailnet host while :443 belongs to something else (B-071)', async () => {
    // :443 serves another bridge: the link and the command are the ones `ensureTailscaleServe` would use.
    assert.deepEqual(await pairingBase('127.0.0.1', 47134, {}, scripted(foreign443).exec), {
      base: 'https://mac.tail.ts.net:47134',
      via: 'tailnet',
      expose: 'tailscale serve --bg --https=47134 http://127.0.0.1:47134',
    });
    // :443 free: the bare name, as before.
    assert.deepEqual(await pairingBase('127.0.0.1', 8787, {}, scripted('{}').exec), {
      base: 'https://mac.tail.ts.net',
      via: 'tailnet',
      expose: 'tailscale serve --bg 8787',
    });
    // An entry for this port wins, whatever else is served.
    assert.deepEqual(await pairingBase('127.0.0.1', 8787, {}, scripted(foreign443).exec), { base: 'https://mac.tail.ts.net', via: 'serve' });
    // No port to name, or no status to judge by: the local link plus the reason, never someone else's :443.
    const blocked = await pairingBase('127.0.0.1', 47134, {}, scripted(web({
      'mac.tail.ts.net:443': 'http://127.0.0.1:8787', 'mac.tail.ts.net:47134': 'http://127.0.0.1:3000',
    })).exec);
    assert.equal(blocked.base, 'http://127.0.0.1:47134');
    assert.equal(blocked.via, 'local');
    assert.match(blocked.blocked ?? '', /HTTPS ports 443 and 47134 already have other `tailscale serve` entries/);
    const unreadable = await pairingBase('127.0.0.1', 47134, {}, scripted(new Error('timed out')).exec);
    assert.equal(unreadable.base, 'http://127.0.0.1:47134');
    assert.equal(unreadable.via, 'local');
    assert.match(unreadable.blocked ?? '', /could not read `tailscale serve status`/);
  });

  it('pairingBase falls back to local when tailscale is unavailable', async () => {
    const exec: ExecFn = async () => {
      throw new Error('ENOENT');
    };
    const res = await pairingBase('127.0.0.1', 8787, {}, exec);
    assert.deepEqual(res, { base: 'http://127.0.0.1:8787', via: 'local' });
  });
});

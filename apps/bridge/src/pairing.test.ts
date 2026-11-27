import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ensureTailscaleServe, localOrigin, pairingBase, pairingUrl, type ExecFn } from './pairing.ts';

describe('pairing helpers', () => {
  it('formats localOrigin and maps 0.0.0.0 to 127.0.0.1', () => {
    assert.equal(localOrigin('127.0.0.1', 8787), 'http://127.0.0.1:8787');
    assert.equal(localOrigin('0.0.0.0', 8787), 'http://127.0.0.1:8787');
    assert.equal(pairingUrl('http://127.0.0.1:8787', 'abc+123'), 'http://127.0.0.1:8787/#token=abc%2B123');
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

  it('pairingBase falls back to local when tailscale is unavailable', async () => {
    const exec: ExecFn = async () => {
      throw new Error('ENOENT');
    };
    const res = await pairingBase('127.0.0.1', 8787, {}, exec);
    assert.deepEqual(res, { base: 'http://127.0.0.1:8787', via: 'local' });
  });
});

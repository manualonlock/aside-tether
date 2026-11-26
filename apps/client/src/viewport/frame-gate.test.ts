import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FrameGate } from './frame-gate.ts';

test('a decode finishing after a new stream starts cannot paint or acknowledge', async () => {
  const gate = new FrameGate();
  const painted: number[] = [];
  const acknowledged: number[] = [];
  const decode = Promise.withResolvers<number>();
  gate.start(65_535);
  const old = gate.forFrame(65_535)!;
  const finish = async () => {
    const bitmap = await decode.promise;
    if (gate.current(old)) {
      painted.push(bitmap);
      acknowledged.push(old.streamId);
    }
  };
  const pending = finish();
  gate.start(0);
  assert.equal(gate.forFrame(65_535), null, 'a late frame of the retired stream is ignored');
  decode.resolve(1);
  await pending;
  assert.deepEqual(painted, []);
  assert.deepEqual(acknowledged, []);
  assert.equal(gate.current(gate.forFrame(0)!), true);
});

test('a stop invalidates pending decodes even when a new connection reuses an ID', () => {
  const gate = new FrameGate();
  gate.start(1);
  const old = gate.forFrame(1)!;
  gate.stop();
  assert.equal(gate.forFrame(1), null);
  gate.start(1);
  assert.equal(gate.current(old), false);
  assert.equal(gate.current(gate.forFrame(1)!), true);
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { ClientEvent } from '@aside-tether/protocol';
import { HANDBACK_NOTE_MAX, asksForManualStep, handBackOffered, handBackParams, isPageInput, singleFlight } from './handback.ts';

test('B-014: only input sent to the page counts as interaction', () => {
  assert.equal(isPageInput({ t: 'input.touch', streamId: 1, phase: 'start', points: [] }), true);
  assert.equal(isPageInput({ t: 'input.touch', streamId: 1, phase: 'move', points: [] }), false, 'moves ride on their start');
  assert.equal(isPageInput({ t: 'input.scroll', streamId: 1, x: 0, y: 0, dx: 0, dy: 3 }), true);
  assert.equal(isPageInput({ t: 'input.text', streamId: 1, text: 'a' }), true);
  assert.equal(isPageInput({ t: 'input.key', streamId: 1, key: 'Enter' }), true);
  assert.equal(isPageInput({ t: 'frame.ack', streamId: 1, seq: 1 } as ClientEvent), false);
  assert.equal(isPageInput({ t: 'view.stop' } as ClientEvent), false);
});

test('B-014: Hand back needs page input after the session last started or was opened', () => {
  const base = { sessionId: 's', running: false, lastActivity: 100, lastAnswer: 'Solve the CAPTCHA and let me know.' };
  assert.equal(handBackOffered({ ...base, lastInputAt: 0 }), false, 'plain answer, no input');
  assert.equal(handBackOffered({ ...base, lastInputAt: 50 }), false, 'input before the run');
  assert.equal(handBackOffered({ ...base, lastInputAt: 150 }), true, 'input during/after the run');
  assert.equal(handBackOffered({ ...base, running: true, lastInputAt: 150 }), true, 'G-006: offered during a live run too');
  assert.equal(handBackOffered({ ...base, sessionId: null, lastInputAt: 150 }), false);
  assert.equal(handBackOffered({ ...base, lastActivity: 0, lastInputAt: 150 }), false);
});

test('B-014: a double tap on Hand back sends one request', async () => {
  let calls = 0;
  let release!: () => void;
  const once = singleFlight(() => {
    calls++;
    return new Promise<void>((r) => (release = r));
  });
  const a = once();
  const b = once();
  assert.equal(calls, 1);
  release();
  await Promise.all([a, b]);
  const c = once();
  assert.equal(calls, 2, 'a later tap after the first settled sends again');
  release();
  await c;
});

test('B-014: a failed request frees the single-flight guard', async () => {
  let calls = 0;
  const once = singleFlight(async () => {
    calls++;
    throw new Error('x');
  });
  await assert.rejects(once());
  await assert.rejects(once());
  assert.equal(calls, 2);
});

test('G-006: Hand back is offered while a run is live once the user took over the page', () => {
  const live = { sessionId: 's', running: true, lastActivity: 100 };
  assert.equal(handBackOffered({ ...live, lastInputAt: 0 }), false, 'agent running, user only watching');
  assert.equal(handBackOffered({ ...live, lastInputAt: 50 }), false, 'input before the run started');
  assert.equal(handBackOffered({ ...live, lastInputAt: 150 }), true, 'user solved a CAPTCHA mid-run');
  assert.equal(handBackOffered({ ...live, sessionId: null, lastInputAt: 150 }), false, 'run still starting: nothing to hand back to');
});

test('Hand back after a finished run only when its answer asks for a manual step', () => {
  const done = { sessionId: 's', running: false, lastActivity: 100, lastInputAt: 150 };
  assert.equal(handBackOffered({ ...done, lastAnswer: 'Recommendation: buy directly from Google.' }), false, 'user just scrolled a normal answer');
  assert.equal(handBackOffered({ ...done, lastAnswer: null }), false);
  assert.equal(handBackOffered({ ...done }), false);
  assert.equal(handBackOffered({ ...done, lastAnswer: 'The site shows a CAPTCHA. Please solve it.' }), true);
  assert.equal(handBackOffered({ ...done, lastAnswer: 'Войди в аккаунт и дай знать.' }), true);
});

test('manual-step answers are recognised, ordinary ones are not', () => {
  for (const a of [
    'Please complete the reCAPTCHA.',
    'Enter the 2FA code from your phone.',
    'I need you to log in first.',
    'Sign in to continue, then let me know when you are done.',
    'Once you have signed in I will continue.',
    'Введите код подтверждения из SMS.',
    'Реши капчу, пожалуйста.',
    'Сделай это вручную и скажи, когда готово.',
  ]) assert.equal(asksForManualStep(a), true, a);
  for (const a of [
    'Recommendation: For a genuinely private subscription, buy directly from Google.',
    'The cheapest iPhone 17 is at ABfoto for 3 999 zł.',
    'Done: the form is submitted.',
    'Готово, нашёл три варианта.',
  ]) assert.equal(asksForManualStep(a), false, a);
});

test('G-006: after a hand back the control waits for new page input', () => {
  const s = { sessionId: 's', running: true, lastActivity: 100, lastInputAt: 150 };
  assert.equal(handBackOffered({ ...s, handedBackAt: 160 }), false, 'handed back after the last input');
  assert.equal(handBackOffered({ ...s, handedBackAt: 140 }), true, 'more input after the hand back');
  assert.equal(handBackOffered({ ...s, handedBackAt: 0 }), true);
});

test('G-006: agent.handback carries the note only when one was typed', () => {
  assert.deepEqual(handBackParams('s', ''), { sessionId: 's' });
  assert.deepEqual(handBackParams('s', '   '), { sessionId: 's' });
  assert.deepEqual(handBackParams('s', '  solved the captcha \n'), { sessionId: 's', note: 'solved the captcha' });
  assert.deepEqual(handBackParams('s', 'a\nb'), { sessionId: 's', note: 'a b' }, 'one line');
  assert.equal(handBackParams('s', 'x'.repeat(HANDBACK_NOTE_MAX + 50)).note?.length, HANDBACK_NOTE_MAX);
  assert.ok(!('note' in handBackParams('s', '')), 'no note key when empty');
});

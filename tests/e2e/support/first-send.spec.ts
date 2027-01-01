import { expect, test } from '@playwright/test';

import { firstSendOf, FirstSendObserver } from './first-send';

const text = 'Write a short summary';
const question = { index: 0, laneIndex: 0, lane: 'main', userTextsSinceReply: [text] };

test('preserves the order when the model already received the question before send returned', () => {
  const now = performance.now();
  const observer = new FirstSendObserver(text, now - 22_937);
  observer.returned();
  const result = observer.result({ ...question, receivedAt: now - 75, replyStartedAt: now - 69 });
  expect(result).toMatchObject({ state: 'received', receivedMs: 22_862, replyStartedMs: 22_868 });
  expect(result.returnedMs).toBeGreaterThanOrEqual(22_937);
  expect(JSON.stringify(result)).not.toContain(text);
});

test('stopping an observation cannot attribute another action with identical text to the first send', () => {
  const observer = new FirstSendObserver(text, performance.now());
  observer.close();
  observer.returned();
  expect(observer.result({ ...question, receivedAt: performance.now() })).toMatchObject({ state: 'no-request', returnedMs: undefined });
});

test('a request alone is insufficient when the lane, clock, text or position does not match', () => {
  const start = performance.now();
  for (const fields of [
    { receivedAt: start - 1 }, { index: 1 }, { laneIndex: 1 }, { lane: 'subagent' },
    { userTextsSinceReply: ['different'] }, { userTextsSinceReply: [text, text] },
  ]) {
    const observer = new FirstSendObserver(text, start);
    expect(observer.result({ ...question, receivedAt: start, ...fields })).toMatchObject({ state: 'unmatched' });
  }
});

test('keeps the last observed stage when send fails or a request never arrives', () => {
  const interrupted = new FirstSendObserver(text, performance.now());
  const result = interrupted.result(undefined);
  expect(result.state).toBe('no-request');
  expect(result.returnedMs).toBeUndefined();
  expect(result).not.toHaveProperty('receivedMs');
  const delivered = new FirstSendObserver(text, performance.now() - 500);
  expect(delivered.result({ ...question, receivedAt: performance.now() - 100 })).toMatchObject({ state: 'received', returnedMs: undefined });
});

test('only known phases and numeric times cross the shard boundary', () => {
  const value = {
    state: 'received' as const, receivedMs: 25, returnedMs: 31, prompt: 'private prompt',
  };
  expect(firstSendOf(value)).toEqual({
    state: 'received', receivedMs: 25, returnedMs: 31,
  });
  expect(firstSendOf({ ...value, returnedMs: NaN })).toBeUndefined();
  expect(firstSendOf({ state: 'not-dispatched' })).toEqual({ state: 'not-dispatched' });
  expect(firstSendOf(null)).toBeNull();
  expect(firstSendOf(undefined)).toBeUndefined();
});

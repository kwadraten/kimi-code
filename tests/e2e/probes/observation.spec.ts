import { WaitTimeoutError } from '@moonshot-ai/testkit/fixtures';
import { expect, test } from '@playwright/test';

import { observe, ObservedMismatch, sameRows } from '../surfaces/observation';

const actual = ['ready', 'done'];
const wanted = ['never printed'];
const difference = (rows: string[]) => `wanted never printed, saw ${JSON.stringify(rows)}`;
const check = {
  matches: (rows: string[]) => sameRows(rows, wanted),
  alternative: (rows: string[]) => sameRows(rows, actual),
  difference,
};

test('only a complete, ordered alternative can explain a rejection', async () => {
  for (const rows of [[], ['ready'], ['done', 'ready'], ['ready', 'done', 'done'], ['ready', 'unavailable']]) {
    await expect(observe('output', { ...check, read: async () => rows, timeoutMs: 0 })).rejects.not.toBeInstanceOf(ObservedMismatch);
  }
  await expect(observe('output', { ...check, read: async () => actual, timeoutMs: 0 })).rejects.toMatchObject({
    name: 'ObservedMismatch', message: difference(actual),
  });
});

test('the requested value wins even if the control also matches', async () => {
  await observe('output', { ...check, read: async () => wanted, alternative: () => true, timeoutMs: 0 });
});

test('a known mismatch can finish on its first reading without consuming a second event', async () => {
  const frames = [actual, wanted];
  await expect(observe('output', { ...check, read: async () => frames.shift() })).rejects.toBeInstanceOf(ObservedMismatch);
  expect(frames).toEqual([wanted]);
});

test('loading, partial output and a transient read error cannot preempt the next complete reading', async () => {
  const frames = [undefined, [], ['ready'], new Error('detached'), actual, wanted];
  await expect(observe('output', {
    ...check,
    read: async () => {
      const frame = frames.shift();
      if (frame instanceof Error) throw frame;
      return frame;
    },
  })).rejects.toBeInstanceOf(ObservedMismatch);
  expect(frames).toEqual([wanted]);
});

test('repeated stale readings cannot end an ordinary wait or a Git refresh', async () => {
  for (const refreshing of [true, false]) {
    const frames = [actual, actual, actual, wanted, ['later']];
    await observe('output', {
      ...check,
      read: async () => frames.shift(),
      alternative: refreshing ? check.alternative : undefined,
      waitForRefresh: refreshing,
    });
    expect(frames).toEqual([['later']]);
  }
});

test('Git needs the final reading to match the control even at the deadline', async () => {
  await expect(observe('diff', { ...check, waitForRefresh: true, timeoutMs: 0, read: async () => actual })).rejects.toBeInstanceOf(ObservedMismatch);
  await expect(observe('diff', { ...check, waitForRefresh: true, timeoutMs: 0, read: async () => undefined })).rejects.toBeInstanceOf(WaitTimeoutError);
});

test('a locator failure cannot count as missing output even if the exception quotes the target', async () => {
  const error = new Error(difference(actual));
  await expect(observe('output', {
    ...check,
    read: async () => { throw error; },
    timeoutMs: 0,
  })).rejects.toMatchObject({ name: 'WaitTimeoutError', cause: error });
});

test('refresh can replace a complete stale view with loading and then the requested contents', async () => {
  const frames = [actual, undefined, wanted, ['later']];
  await observe('diff', { ...check, waitForRefresh: true, read: async () => frames.shift() });
  expect(frames).toEqual([['later']]);
});

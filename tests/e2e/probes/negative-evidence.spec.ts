import { expect, test } from '@playwright/test';

import { MissingPlugin } from '../surfaces/plugin-list';
import { answeredMessage, screenOf } from '../surfaces/tui';

test('plugin names in a diagnostic cannot stand in for a list the driver read', () => {
  const observed = { view: 'marketplace', plugin: 'Ghost Kit', offered: ['Release Kit'] };
  const timeout = new Error('Timed out waiting for the marketplace to list "Ghost Kit"\nPage: Release Kit');
  expect(timeout).not.toMatchObject(observed);
  expect(new MissingPlugin('installPlugin()', 'marketplace', 'Ghost Kit', [], 'Page: Release Kit')).not.toMatchObject(observed);
  expect(new MissingPlugin('installPlugin()', 'marketplace', 'Ghost Kit', ['Release Kit'], '')).toMatchObject(observed);
});

test('the terminal needs an answer to the exact latest prompt, not a tool, input echo or older reply', () => {
  const prompt = 'Are you there?';
  const answered = (...lines: string[]) => answeredMessage(screenOf(lines, lines), prompt);
  expect(answered('', ' ❯ older', ' ● old answer', ' ❯ Are you there?')).toBe(false);
  expect(answered('', ' ❯ Are you there?', ' ● Used Read (a.txt)')).toBe(false);
  expect(answered('', ' ❯ Are you there? extra', ' ● Answered')).toBe(false);
  expect(answered('', ' ❯ Are you there?', ' ● Answered')).toBe(true);
});

import { expect, test } from '@playwright/test';

import { mentionChoices, screenOf, switchNotices } from '../surfaces/tui';

const top = '╭──────────────────────────────────╮';
const bottom = '╰──────────────────────────────────╯';
const footer = ' testkit-model  /tmp/project/workspace';
const beta = '│ → beta.ts     src/beta.ts        │';
const notes = '│ → notes.md                       │';

function menu(before: string[], after: string[], floating: boolean, input = 'beta.ts') {
  const rows = [...before, top, '│ > @' + input + '   │', bottom, ...after, footer];
  return mentionChoices(screenOf(rows, rows), floating);
}

test('the floating file menu keeps same-name paths separate and the arrow on the chosen path', () => {
  expect(menu([top, '│   beta.ts     lib/beta.ts        │', beta, bottom], [], true)).toEqual([
    { label: 'beta.ts', path: 'lib/beta.ts', selected: false },
    { label: 'beta.ts', path: 'src/beta.ts', selected: true },
  ]);
});

test('only the floating menu omits a duplicate root filename', () => {
  expect(menu([top, notes, bottom], [], true, 'notes.md')).toEqual([{ label: 'notes.md', path: 'notes.md', selected: true }]);
  expect(menu([], [notes], false, 'notes.md')).toBeUndefined();
});

test('inline completion ends before the model and workspace status row', () => {
  expect(menu([], [beta], false)).toEqual([{ label: 'beta.ts', path: 'src/beta.ts', selected: true }]);
  expect(menu([], [], false, 'gamma.ts')).toEqual([]);
});

test('a matching chat message and a menu from a different layout are not suggestions', () => {
  expect(menu([top, beta, bottom, '● Pick a file'], [], true)).toEqual([]);
  expect(menu([top, beta, bottom], [], false)).toEqual([]);
  expect(menu([], [beta], true)).toEqual([]);
});

test('a partial menu or two cursors cannot prove a choice or prove absence', () => {
  expect(menu([beta, bottom], [], true)).toBeUndefined();
  expect(menu([top, beta, notes, bottom], [], true)).toBeUndefined();
  expect(menu([], ['│   beta.ts     src/beta.ts        │'], false)).toBeUndefined();
  expect(menu([], [beta, beta], false)).toBeUndefined();
});

test('the TUI recognizes the current single-model confirmation and a failed save', () => {
  const saved = 'Subagents now run only on Helper Model. Run /secondary-model follow to reset.';
  const error = 'Failed to save secondary model: unavailable';
  const rows = ['● ' + saved, saved, error, top, '│ >   │', bottom];
  expect(switchNotices(screenOf(rows, rows))).toEqual([saved, error]);
});

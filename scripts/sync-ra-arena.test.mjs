import assert from 'node:assert/strict';
import test from 'node:test';

import { isKept, unusedEntries } from './sync-ra-arena.mjs';

await test('keeps listed files, folders and patterns, and nothing else', () => {
  const keep = ['LICENSE', 'engines/vera/', 'core/src/*.rs'];
  const kept = (path) => isKept(path, keep);
  assert.deepEqual(['LICENSE', 'engines/vera/host/main.rs', 'core/src/lib.rs'].map(kept), [true, true, true]);
  assert.deepEqual(['LICENSE.md', 'engines/vera2/main.rs', 'core/src/app/lib.rs', 'docs/images/logo.png'].map(kept), [false, false, false, false]);
});

await test('reports entries that match nothing, so a moved folder is not dropped silently', () => {
  assert.deepEqual(unusedEntries(['a/b.rs'], ['a/', 'a/*.rs', 'c/']), ['c/']);
});

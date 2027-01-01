import assert from 'node:assert/strict';
import { test } from 'node:test';

import { extractImports } from './imports.mjs';

await test('extractImports distinguishes runtime edges from type-only imports and exports', () => {
  const imports = extractImports(
    'apps/kimi-code/src/a.ts',
    [
      'import type { A } from "./a";',
      'import { type B } from "./b";',
      'import { type C, runC } from "./c";',
      'import def from "./d";',
      'import "./side-effect";',
      'export type { E } from "./e";',
      'export { type F } from "./f";',
      'export { g } from "./g";',
      'export * from "./h";',
      'const lazy = () => import("./i");',
      'export type * from "./j";',
    ].join('\n'),
  );
  assert.deepEqual(imports, [
    { specifier: './a', typeOnly: true },
    { specifier: './b', typeOnly: true },
    { specifier: './c', typeOnly: false },
    { specifier: './d', typeOnly: false },
    { specifier: './side-effect', typeOnly: false },
    { specifier: './e', typeOnly: true },
    { specifier: './f', typeOnly: true },
    { specifier: './g', typeOnly: false },
    { specifier: './h', typeOnly: false },
    { specifier: './i', typeOnly: false },
    { specifier: './j', typeOnly: true },
  ]);
});

await test('extractImports parses .tsx sources with JSX syntax', () => {
  const tsx = 'import { helper } from "./helper";\nexport const Chip = () => <span>{helper()}</span>;';
  assert.deepEqual(extractImports('apps/kimi-code/src/Chip.tsx', tsx), [{ specifier: './helper', typeOnly: false }]);
});

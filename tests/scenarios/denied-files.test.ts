import { access, mkdir, symlink, writeFile } from 'node:fs/promises';
import { delimiter, dirname, join } from 'node:path';

import { ripgrepPath } from '@moonshot-ai/testkit/fixtures';
import { glob, grep, read, say, write } from '@moonshot-ai/testkit/model';
import { expect, test as base, vi } from 'vitest';

import { engineFixtures, type EngineFixtures } from './support/engine';

const REASON = 'Keys stay private.';
const test = base.extend<EngineFixtures>(engineFixtures({
  config: {
    extra: {
      permission: {
        rules: ['Read(secrets/**)', 'Write(secrets/**)'].map((pattern) => ({ decision: 'deny', pattern, reason: REASON })),
      },
    },
  },
}));

async function writeSecret(workspace: string): Promise<void> {
  await mkdir(join(workspace, 'secrets'));
  await writeFile(join(workspace, 'secrets', '.token'), 'MARK-secret\n');
  await writeFile(join(workspace, 'open.txt'), 'MARK-public\n');
  await symlink(join(workspace, 'secrets'), join(workspace, 'shortcut'), 'junction');
}

test('files that the user config denies can be neither read nor written, not even through a link', async ({ engine, model, testHome }) => {
  await writeSecret(testHome.workspace);
  model.script(
    read('secrets/.token'),
    read('shortcut/.token'),
    write({ path: 'shortcut/new.txt', content: 'new' }),
    read('open.txt'),
    say('Done.'),
  );

  expect(await engine.run(await engine.create(), 'Look around.')).toMatchObject({ reason: 'completed' });

  const results = model.requests('main').at(-1)!.texts('tool');
  expect(results).toHaveLength(4);
  for (const refused of results.slice(0, 3)) expect(refused).toContain(REASON);
  expect(results[3]).toContain('MARK-public');
  expect(results.join('\n')).not.toContain('MARK-secret');
  await expect(access(join(testHome.workspace, 'secrets', 'new.txt'))).rejects.toThrow();
});

test('searches leave out files that the user config denies, even when they start inside a link', async ({ engine, model, testHome }) => {
  vi.stubEnv('PATH', `${dirname(await ripgrepPath())}${delimiter}${process.env['PATH'] ?? ''}`);
  await writeSecret(testHome.workspace);
  model.script(
    grep({ pattern: 'MARK', output_mode: 'content' }),
    glob('**'),
    grep({ pattern: 'MARK', path: 'shortcut', output_mode: 'content' }),
    glob({ pattern: '*', path: 'shortcut' }),
    say('Done.'),
  );

  expect(await engine.run(await engine.create(), 'Search.')).toMatchObject({ reason: 'completed' });

  const results = model.requests('main').at(-1)!.texts('tool');
  expect(results).toHaveLength(4);
  expect(results[0]).toContain('MARK-public');
  expect(results[1]).toContain('open.txt');
  for (const result of results) expect(result).not.toMatch(/MARK-secret|\.token/);
});

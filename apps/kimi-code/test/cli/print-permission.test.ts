import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { kimiCliCommand, kimiCliEnv, kimiServiceStubs, TestProcess, TIMEOUTS, writeKimiConfig, type TestHome } from '@moonshot-ai/testkit/fixtures';
import { bash, fakeModelConfig, held, httpError, say } from '@moonshot-ai/testkit/model';
import { homeFixtures, modelFixtures, type HomeFixtures, type ModelFixtures } from '@moonshot-ai/testkit/vitest';
import { expect, onTestFinished, test as base } from 'vitest';

import { reopenSession, runTurn, startSession } from './opened-session';

const test = base.extend<HomeFixtures & ModelFixtures>({ ...homeFixtures(), ...modelFixtures() });

function startPrint(testHome: TestHome, args: readonly string[]): TestProcess {
  const cli = TestProcess.start({
    label: 'kimi -p permission',
    command: kimiCliCommand(),
    args,
    cwd: testHome.workspace,
    env: kimiCliEnv(testHome),
    logDir: testHome.root,
    fetchStubs: kimiServiceStubs(),
  });
  onTestFinished(async () => {
    await cli.forceKill();
  });
  return cli;
}

async function exitCodeOf(cli: TestProcess): Promise<number | null> {
  const exit = await cli.closed;
  expect(await cli.networkViolations()).toEqual([]);
  return exit.code;
}

function startSessionIn(testHome: TestHome, permissionMode: 'manual' | 'yolo'): Promise<string> {
  return startSession(testHome, async (session) => {
    await session.setPermission(permissionMode);
    expect(await runTurn(session, 'Remember how I want commands to run.')).toBe('completed');
  });
}

async function expectAsksBeforeRunning(testHome: TestHome, id: string): Promise<void> {
  const asked: string[] = [];
  await reopenSession(testHome, id, async (session) => {
    session.setApprovalHandler((request) => {
      asked.push(request.toolName);
      expect(existsSync(join(testHome.workspace, 'reopened.txt'))).toBe(false);
      return { decision: 'approved' };
    });
    expect(await runTurn(session, 'Write reopened.txt.')).toBe('completed');
  });
  expect(asked).toEqual(['Bash']);
}

test('a session still asks before running commands after a kimi -p turn in it failed', { timeout: TIMEOUTS.server * 4 }, async ({ model, testHome }) => {
  model.script(say('Ready.'), httpError(400), bash("printf 'reopened\\n' > reopened.txt"), say('Reopened.'));
  await model.listen();
  await writeKimiConfig(testHome.dataDir, { ...{ ...fakeModelConfig(model), defaultPermissionMode: 'yolo' }, promptPrediction: { enabled: false } });
  const id = await startSessionIn(testHome, 'manual');

  expect(await exitCodeOf(startPrint(testHome, ['-S', id, '-p', 'This turn fails.']))).not.toBe(0);

  await expectAsksBeforeRunning(testHome, id);
});

test.skipIf(process.platform === 'win32')('a session still asks before running commands after Ctrl+C stopped a kimi -p turn in it', { timeout: TIMEOUTS.server * 4 }, async ({ model, testHome }) => {
  model.script(say('Ready.'), held('printing', say('Printed.')), bash("printf 'reopened\\n' > reopened.txt"), say('Reopened.'));
  await model.listen();
  await writeKimiConfig(testHome.dataDir, { ...{ ...fakeModelConfig(model), defaultPermissionMode: 'yolo' }, promptPrediction: { enabled: false } });
  const id = await startSessionIn(testHome, 'manual');

  const cli = startPrint(testHome, ['-S', id, '-p', 'This turn takes long.']);
  await model.hold('printing').reached({ timeoutMs: TIMEOUTS.server });
  process.kill(cli.pid, 'SIGINT');
  expect(await exitCodeOf(cli)).toBe(130);

  await expectAsksBeforeRunning(testHome, id);
});

test('a session that never asks still runs commands without asking after a kimi -p turn in it', { timeout: TIMEOUTS.server * 4 }, async ({ model, testHome }) => {
  model.script(say('Ready.'), say('Printed.'), bash("printf 'reopened\\n' > reopened.txt"), say('Reopened.'));
  await model.listen();
  await writeKimiConfig(testHome.dataDir, { ...{ ...fakeModelConfig(model), defaultPermissionMode: 'manual' }, promptPrediction: { enabled: false } });
  const id = await startSessionIn(testHome, 'yolo');

  expect(await exitCodeOf(startPrint(testHome, ['-S', id, '-p', 'Say something.']))).toBe(0);

  await reopenSession(testHome, id, async (session) => {
    session.setApprovalHandler(() => {
      throw new Error('the session asked for approval');
    });
    expect(await runTurn(session, 'Write reopened.txt.')).toBe('completed');
    expect(await readFile(join(testHome.workspace, 'reopened.txt'), 'utf8')).toBe('reopened\n');
    expect(await session.getStatus()).toMatchObject({ permission: 'yolo' });
  });
});

import { execFile } from 'node:child_process';
import { mkdir, realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { bashPathOf, fakeMcpServer, readMcpStarts, solidPng, startFakeMcpHttpServer, TIMEOUTS, until, writeMcpConfig } from '@moonshot-ai/testkit/fixtures';
import { bash, call, held, reply, say } from '@moonshot-ai/testkit/model';
import { expect, onTestFinished, test as base } from 'vitest';

import { engineFixtures, startKimi, untilStepIsOnDisk, type EngineFixtures } from './support/engine';

const run = promisify(execFile);
const test = base.extend<EngineFixtures>(engineFixtures());
const SEVERAL_PROCESSES = { timeout: 3 * TIMEOUTS.server };
const withoutWallTime = (text: string | undefined): string | undefined => text?.replace(/^Wall time: \d+\.\d{3} seconds\n/, '');

test('a session started in a worktree subdirectory keeps that directory and its cut-off prompt after the process is killed', SEVERAL_PROCESSES, async ({ engine, model, testHome }) => {
  const main = join(testHome.workspace, 'app');
  const worktree = join(testHome.workspace, 'app-fix');
  await mkdir(main);
  const git = (...args: readonly string[]) => run('git', ['-c', 'user.name=Testkit', '-c', 'user.email=testkit@example.test', ...args], { cwd: main });
  await git('init', '-q', '-b', 'main');
  await git('commit', '-q', '--allow-empty', '-m', 'start');
  await git('worktree', 'add', '-q', '-b', 'fix', worktree);
  const pinned = join(worktree, 'src');
  await mkdir(pinned);

  model.script(say('Started.'), bash('echo before-the-kill'), held('mid-turn', say('never finished')), bash('pwd -P'), say('Still here.'));
  const first = startKimi(testHome, ['-p', 'Hello.'], pinned);
  expect(await first.closed, first.describe()).toEqual({ code: 0, signal: null });
  const [session] = await engine.sdk.listSessions({ workDir: pinned });
  expect(session).toBeDefined();
  const { id } = session!;
  await engine.close();

  const killed = startKimi(testHome, ['-S', id, '-p', 'Start something long.'], pinned);
  await model.hold('mid-turn').reached({ timeoutMs: TIMEOUTS.server });
  await untilStepIsOnDisk(testHome, id, 2);
  await killed.forceKill();
  model.hold('mid-turn').release();

  expect(await engine.shown(id)).toMatchObject([
    { prompt: 'Hello.', answers: ['Started.'] },
    { prompt: 'Start something long.', answers: [], tools: [{ name: 'Bash', output: expect.stringContaining('before-the-kill'), failed: false }] },
  ]);
  expect(await engine.run(id, 'Where are you?')).toMatchObject({ reason: 'completed' });
  const last = model.requests('main').at(-1)!;
  expect(last.texts('user').join('\n')).toContain('Start something long.');
  expect(withoutWallTime(last.texts('tool').at(-1))).toBe(`${bashPathOf(await realpath(pinned))}\n`);
});

test.skipIf(process.platform === 'win32')('a stdio MCP server that keeps closing its output is replaced instead of piling up', { timeout: 60_000 }, async ({ engine, model, testHome }) => {
  const dropSignal = join(testHome.root, 'drop');
  const startLog = join(testHome.root, 'mcp-starts.jsonl');
  const starts = () => readMcpStarts(startLog);
  const running = async (): Promise<readonly number[]> => (await starts()).map((start) => start.pid).filter((pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  });
  await writeMcpConfig(join(testHome.dataDir, 'mcp.json'), {
    dropping: fakeMcpServer('dropping', { tools: [{ name: 'ping' }], startLog, closeStdoutAfterConnect: { whenFile: dropSignal } }),
  });
  await engine.configure({ extra: { mcp: { reconnect_initial_delay_ms: 50, reconnect_max_delay_ms: 100 } } });
  model.script(say('ok'));
  await engine.run(await engine.create(), 'hi');
  await until('the MCP server to start', async () => (await starts()).length >= 1);

  await writeFile(dropSignal, '');
  await until('the MCP server to be replaced several times', async () => (await starts()).length >= 5, { timeoutMs: TIMEOUTS.server });
  await expect.poll(async () => (await running()).length, { timeout: TIMEOUTS.server }).toBeLessThanOrEqual(1);
  await engine.close();
  await expect.poll(running, { timeout: TIMEOUTS.server }).toEqual([]);
});

test('screenshots an MCP server returned to a text model reach a vision model with their own calls after a restart', SEVERAL_PROCESSES, async ({ engine, model, testHome }) => {
  const shots = [
    { name: 'before', png: solidPng(32, 24, [220, 30, 30, 255]) },
    { name: 'after', png: solidPng(32, 24, [30, 30, 220, 255]) },
  ];
  const preview = await startFakeMcpHttpServer({
    tools: shots.map(({ name, png }) => ({ name, reply: { content: [{ type: 'image' as const, mimeType: 'image/png', data: png.toString('base64') }] } })),
  });
  onTestFinished(() => preview.close());
  await writeMcpConfig(join(testHome.dataDir, 'mcp.json'), { preview: { transport: 'http', url: preview.url, deferred: false } });
  await engine.configure({
    models: {
      testkit: { provider: 'testkit', model: 'text-model', maxContextSize: 262_144, capabilities: ['tool_use'] },
      vision: { provider: 'testkit', model: 'vision-model', maxContextSize: 262_144, capabilities: ['tool_use', 'image_in'] },
    },
  });
  const id = await engine.create();
  model.script(reply(...shots.map(({ name }) => call(`mcp__preview__${name}`, {}, { id: `shot-${name}` }))), say('Saved both.'));
  expect(await engine.run(id, 'Get the before and after screenshots.')).toMatchObject({ reason: 'completed' });
  expect(model.requests('main').map(({ view }) => view.model)).toEqual(['text-model', 'text-model']);
  expect(model.requests('main')[1]!.view.messages.flatMap(({ parts }) => parts).filter(({ type }) => type === 'image')).toEqual([]);
  expect(model.uploads()).toHaveLength(0);

  await engine.close();
  await (await engine.session(id)).setModel('vision');
  for (const prompt of ['Compare the saved screenshots.', 'Which one is blue?']) {
    model.script(say('Compared.'));
    expect(await engine.run(id, prompt)).toMatchObject({ reason: 'completed' });
    const request = model.requests('main').at(-1)!;
    expect(request.view.model).toBe('vision-model');
    expect(model.uploads()).toHaveLength(2);
    for (const { name, png } of shots) {
      const images = request.view.messages.find(({ callId }) => callId === `shot-${name}`)?.parts.flatMap((part) => (part.type === 'image' ? [part.url] : []));
      expect(images, name).toHaveLength(1);
      const upload = model.uploads().find((file) => images?.[0] === `ms://${file.id}`);
      expect(upload, name).toMatchObject({ state: 'stored', fileContentType: 'image/png' });
      expect(Buffer.from(await upload!.fileBytes()), name).toEqual(png);
    }
  }
  expect(preview.requests.flatMap(({ rpcMethods }) => rpcMethods).filter((method) => method === 'tools/call')).toHaveLength(2);
});

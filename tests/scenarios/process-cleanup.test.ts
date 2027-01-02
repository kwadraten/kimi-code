import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import {
  childProcessTree,
  describeProcess,
  FAKE_MCP_SERVER,
  fakeMcpServer,
  mergeKimiConfig,
  TIMEOUTS,
  until,
  type KimiConfig,
  type ProcessEntry,
  type TestHome,
} from '@moonshot-ai/testkit/fixtures';
import { agent, bash, held, say } from '@moonshot-ai/testkit/model';
import { expect, test as base } from 'vitest';

import { engineFixtures, startKimi, type EngineFixtures, type EngineHost } from './support/engine';

const BACKGROUND_COMMAND = 'sleep 600';
const SUBAGENT_COMMAND = 'sleep 601';
const EXPECTED = {
  'the MCP server': FAKE_MCP_SERVER,
  "the agent's background command": BACKGROUND_COMMAND,
  "the subagent's running command": SUBAGENT_COMMAND,
};
const test = base.extend<EngineFixtures>(engineFixtures());
const withMcpServer = base.extend<EngineFixtures>(engineFixtures({ mcpServers: { probe: fakeMcpServer('probe', { tools: [{ name: 'ping' }], outliveStdin: true }) } }));
const SEVERAL_PROCESSES = { timeout: 3 * TIMEOUTS.server };
const systemTracksLeftoversByProcessGroup = process.platform !== 'win32';

const keepsAlive = (keepAlive: boolean, config: KimiConfig = {}): KimiConfig => mergeKimiConfig({ extra: { task: { keep_alive_on_exit: keepAlive } } }, config);

function missingFrom(tree: readonly ProcessEntry[]): readonly string[] {
  return Object.entries(EXPECTED).flatMap(([what, text]) => (tree.some((entry) => entry.command.includes(text)) ? [] : [what]));
}

withMcpServer.for(['SIGTERM', 'SIGINT'] as const)('%s mid-turn ends an MCP server that outlives its input, the background command and the command a subagent is running', SEVERAL_PROCESSES, async (signal, { engine, model }) => {
  model.script(
    bash({ command: BACKGROUND_COMMAND, run_in_background: true, description: 'Keep a server running' }),
    agent({ prompt: 'Run the long command.', description: 'runner' }),
  );
  model.lane('main').unscripted({ reply: say('Stopped.') });
  model.lane('subagent').script(bash(SUBAGENT_COMMAND)).unscripted({ reply: say('Stopped.') });
  const cli = startKimi(engine.home, ['-p', 'Start the long commands.']);
  let tree: readonly ProcessEntry[] = [];
  await expect.poll(async () => {
    tree = await childProcessTree(cli.pid);
    return { missing: missingFrom(tree), processes: tree.map(describeProcess) };
  }, { timeout: TIMEOUTS.server, interval: 200 }).toMatchObject({ missing: [] });
  process.kill(cli.pid, signal);
  await cli.closed;
  await expect.poll(() => tree.filter((entry) => isRunning(entry.pid)).map(describeProcess), { timeout: TIMEOUTS.server }).toEqual([]);
});

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function numberIn(home: TestHome, name: string): Promise<number> {
  return Number(await readFile(join(home.workspace, name), 'utf8').catch(() => '0'));
}

async function startedPid(home: TestHome): Promise<number> {
  await expect.poll(() => numberIn(home, 'server.pid'), { timeout: TIMEOUTS.server }).toBeGreaterThan(1);
  return numberIn(home, 'server.pid');
}

async function endCommand(home: TestHome): Promise<void> {
  const pid = await numberIn(home, 'server.pid');
  await writeFile(join(home.workspace, 'stop'), '');
  await until('the command to end once its stop file exists', () => pid <= 1 || !isRunning(pid), { timeoutMs: TIMEOUTS.server });
}

const WRITE_SYSTEM_PID = '(cat /proc/$$/winpid 2>/dev/null || echo $$) > server.pid';
const LEFTOVER_SERVER = `sh -c '${WRITE_SYSTEM_PID}; until [ -e stop ]; do echo served >> requests.log; sleep 0.2; done' > server.log 2>&1 &`;
const WAIT_FOR_NEXT_REQUEST = 'n=$(wc -l < requests.log); until [ "$(wc -l < requests.log)" -gt "$n" ]; do sleep 0.1; done; echo still up';
const TICKING_COMMAND = `${WRITE_SYSTEM_PID}; i=0; until [ -e stop ]; do i=$((i+1)); echo "request $i" || exit 1; echo $i > ticks; sleep 0.2; done`;

test.for(([
  { ending: 'deleting the session', keepAlive: false },
  { ending: 'closing the host', keepAlive: false },
  { ending: 'closing the host', keepAlive: true },
] as const).filter(({ keepAlive }) => keepAlive || systemTracksLeftoversByProcessGroup))('a server started with & stays up between turns, and after $ending with keep_alive_on_exit=$keepAlive', SEVERAL_PROCESSES, async ({ ending, keepAlive }, { engine, model, testHome }) => {
  await engine.configure(keepsAlive(keepAlive));
  try {
    const id = await engine.create();
    model.script(bash(LEFTOVER_SERVER), say('Started.'), bash(WAIT_FOR_NEXT_REQUEST), say('It is up.'));
    await engine.run(id, 'Start the server.');
    const pid = await startedPid(testHome);
    await engine.run(id, 'Is it up?');
    expect(model.requests('main').at(-1)?.texts('tool').at(-1)).toContain('still up');

    if (ending === 'deleting the session') await engine.sdk.deleteSession(id);
    else await engine.close();
    const requests = async (): Promise<number> => (await readFile(join(testHome.workspace, 'requests.log'), 'utf8')).length;
    const served = await requests();
    await expect.poll(async () => {
      if (!isRunning(pid)) return 'ended';
      return (await requests()) > served ? 'serving' : 'running';
    }, { timeout: TIMEOUTS.server }).toBe(keepAlive ? 'serving' : 'ended');
  } finally {
    await endCommand(testHome);
  }
});

test.runIf(systemTracksLeftoversByProcessGroup)('a server started with & stays up when its session is reloaded, and ends with the session after that', SEVERAL_PROCESSES, async ({ engine, model, testHome }) => {
  try {
    const id = await engine.create();
    model.script(bash(LEFTOVER_SERVER), say('Started.'));
    await engine.run(id, 'Start the server.');
    const pid = await startedPid(testHome);
    await engine.sdk.reloadSession({ id });
    expect(isRunning(pid), 'the server is still running after the reload').toBe(true);
    await engine.sdk.deleteSession(id);
    await expect.poll(() => isRunning(pid), { timeout: TIMEOUTS.server }).toBe(false);
  } finally {
    await endCommand(testHome);
  }
});

async function startTicking(engine: EngineHost): Promise<{ readonly id: string; readonly pid: number }> {
  const id = await engine.create();
  engine.model.script(bash({ command: TICKING_COMMAND, run_in_background: true, description: 'Serve requests' }), say('Started.'));
  expect(await engine.run(id, 'Start the server.')).toMatchObject({ reason: 'completed' });
  await expect.poll(() => numberIn(engine.home, 'ticks'), { timeout: TIMEOUTS.server }).toBeGreaterThan(1);
  return { id, pid: await startedPid(engine.home) };
}

test('a background command ends with its session by default', SEVERAL_PROCESSES, async ({ engine, testHome }) => {
  try {
    const { id, pid } = await startTicking(engine);
    await engine.sdk.deleteSession(id);
    await expect.poll(() => isRunning(pid), { timeout: TIMEOUTS.server }).toBe(false);
  } finally {
    await endCommand(testHome);
  }
});

test.for(['deleting the session', 'closing the host'] as const)('with keep_alive_on_exit a background command keeps working after %s', SEVERAL_PROCESSES, async (ending, { engine, testHome }) => {
  await engine.configure(keepsAlive(true));
  try {
    const { id } = await startTicking(engine);
    if (ending === 'deleting the session') await engine.sdk.deleteSession(id);
    await engine.close();
    const printed = await numberIn(testHome, 'ticks');
    await expect.poll(() => numberIn(testHome, 'ticks'), { timeout: TIMEOUTS.server }).toBeGreaterThan(printed + 2);
  } finally {
    await endCommand(testHome);
  }
});

test.for([true, false])('a reopened session tells the model what became of its background command, with keep_alive_on_exit=%s', SEVERAL_PROCESSES, async (keepAlive, { engine, model, testHome }) => {
  await engine.configure(keepsAlive(keepAlive));
  try {
    const { id, pid } = await startTicking(engine);
    await engine.close();
    model.script(say('Checked.'));
    await engine.run(id, 'What happened to the server?');
    const seen = model.requests('main').at(-1)?.view.messages.map((message) => message.text).join('\n');
    const kept = process.platform === 'win32' ? 'left this command running. It is no longer tracked.' : `left this command running (pid ${pid})`;
    expect(seen).toContain(keepAlive ? kept : 'Background process killed');
    expect(isRunning(pid)).toBe(keepAlive);
  } finally {
    await endCommand(testHome);
  }
});

test.skipIf(process.platform === 'win32').for([false, true])('stopping kimi -p with a signal lets a background command clean up, with keep_alive_on_exit=%s', SEVERAL_PROCESSES, async (keepAlive, { engine, model, testHome }) => {
  await engine.configure(keepsAlive(keepAlive));
  model.script(
    bash({ command: `trap 'echo done > cleanup; exit 0' TERM; ${TICKING_COMMAND}`, run_in_background: true, description: 'Serve requests' }),
    held('mid-turn', say('never finished')),
  );
  model.lane('main').unscripted({ reply: say('Stopped.') });
  try {
    const cli = startKimi(testHome, ['-p', 'Start the server.']);
    const pid = await startedPid(testHome);
    await model.hold('mid-turn').reached({ timeoutMs: TIMEOUTS.server });
    process.kill(cli.pid, 'SIGTERM');
    await cli.closed;
    model.hold('mid-turn').release();
    expect(await readFile(join(testHome.workspace, 'cleanup'), 'utf8').catch(() => 'not run')).toBe(keepAlive ? 'not run' : 'done\n');
    expect(isRunning(pid)).toBe(keepAlive);
  } finally {
    await endCommand(testHome);
  }
});

test.for([true, false])('a background command after kimi -p exits without waiting for it, with keep_alive_on_exit=%s', SEVERAL_PROCESSES, async (keepAlive, { engine, model, testHome }) => {
  await engine.configure(keepsAlive(keepAlive, { extra: { task: { keep_alive_on_exit: keepAlive, print_background_mode: 'exit' } } }));
  model.script(
    bash({ command: `${WRITE_SYSTEM_PID}; until [ -e stop ]; do sleep 0.2; done`, run_in_background: true, description: 'Serve requests' }),
    bash('until [ -s server.pid ]; do sleep 0.1; done'),
    say('Started.'),
  );
  try {
    const cli = startKimi(testHome, ['-p', 'Start the server.']);
    expect(await cli.closed, cli.describe()).toEqual({ code: 0, signal: null });
    expect(isRunning(await startedPid(testHome))).toBe(keepAlive);
  } finally {
    await endCommand(testHome);
  }
});

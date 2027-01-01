import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { TIMEOUTS, until } from '@moonshot-ai/testkit/fixtures';
import { agent, bash, batch, held, say, withoutReminders, type ModelRequest } from '@moonshot-ai/testkit/model';
import { expect, test as base } from 'vitest';

import { engineFixtures, type EngineFixtures, type EngineHost } from './support/engine';

const test = base.extend<EngineFixtures>(engineFixtures());
const SEVERAL_TURNS = { timeout: 3 * TIMEOUTS.server };

async function mainTurnEnds(engine: EngineHost, id: string, act: () => unknown): Promise<void> {
  const session = await engine.session(id);
  let ended = false;
  const unsubscribe = session.onEvent((event) => {
    if (event.type === 'turn.ended' && event.agentId === 'main') ended = true;
  });
  try {
    await act();
    await until('the main turn to end', () => ended, { timeoutMs: TIMEOUTS.server });
  } finally {
    unsubscribe();
  }
}

async function reportNamedBy(request: ModelRequest | undefined): Promise<string> {
  const notice = request?.userTextsSinceReply.join('\n') ?? '';
  expect(notice).toContain('type="task.completed"');
  const outputFile = /<output-file path="([^"]+)"/.exec(notice)?.[1] ?? '';
  expect(outputFile).not.toBe('');
  return readFile(outputFile, 'utf8');
}

test('each background subagent is given only its own prompt, and its completion notice names a file with its own report', SEVERAL_TURNS, async ({ engine, model }) => {
  const lint = { prompt: 'lint the sources', description: 'lint', run_in_background: true };
  const audit = { prompt: 'audit the files', description: 'audit', run_in_background: true };
  const lintReport = `lint report: clean ${'l'.repeat(2_100)}`;
  const auditReport = `audit report: three files ${'a'.repeat(2_100)}`;
  model.script(batch(agent(lint), agent(audit)), say('both started'), say('lint noted'), say('audit noted'));
  model.scriptFor(lint.prompt, held('lint-report', say(lintReport)));
  model.scriptFor(audit.prompt, held('audit-report', say(auditReport)));
  const id = await engine.create();

  await engine.run(id, 'lint and audit in the background');
  for (const hold of ['lint-report', 'audit-report']) {
    await model.hold(hold).reached({ timeoutMs: TIMEOUTS.server });
    await mainTurnEnds(engine, id, () => model.hold(hold).release());
  }

  const main = model.requests('main');
  expect(main).toHaveLength(4);
  expect((await reportNamedBy(main[2])).trim()).toBe(lintReport);
  expect((await reportNamedBy(main[3])).trim()).toBe(auditReport);
  for (const { prompt } of [lint, audit]) {
    const requests = model.requests().filter((request) => request.texts('user').some((text) => text.includes(prompt)) && request.lane !== 'main');
    expect(requests).toHaveLength(1);
    const given = requests[0]!.texts('user').map(withoutReminders).join('\n');
    expect([lint.prompt, audit.prompt].filter((text) => given.includes(text))).toEqual([prompt]);
  }
});

test('a command the user moves to the background is reported to the model as moved, also after a restart, and its completion notice names a file with its whole output', SEVERAL_TURNS, async ({ engine, model, testHome }) => {
  const first = `step-one ${'x'.repeat(3_000)}`;
  const print = (text: string): string => `node -e "console.log('${text}')"`;
  model.script(
    bash({ command: [print(first), 'until [ -e finish.go ]; do sleep 0.05; done', print('step-two')].join('; '), description: 'long job' }),
    say('moved it'),
    say('it finished'),
  );
  const id = await engine.create();
  const session = await engine.session(id);
  let taskId = '';
  await mainTurnEnds(engine, id, async () => {
    await session.prompt('run the long job');
    await until('the command to have printed its first line', async () => {
      taskId = (await session.listBackgroundTasks({ activeOnly: true }))[0]?.taskId ?? '';
      return taskId !== '' && (await session.getBackgroundTaskOutput(taskId)).includes('step-one');
    }, { timeoutMs: TIMEOUTS.server });
    await session.detachBackgroundTask(taskId);
  });
  await mainTurnEnds(engine, id, () => writeFile(join(testHome.workspace, 'finish.go'), ''));

  const requests = model.requests('main');
  expect(requests).toHaveLength(3);
  const moved = requests[1]!.texts('tool').at(-1)!;
  expect(moved).toContain(`task_id: ${taskId}`);
  expect(moved).toContain('detached_by_user: true');
  expect(requests[2]!.userTextsSinceReply.join('\n')).toContain(`source_id="${taskId}"`);
  expect(await reportNamedBy(requests[2])).toBe(`${first}\nstep-two\n`);

  await engine.close();
  expect((await engine.shown(id))[0]!.tools).toMatchObject([{ name: 'Bash', failed: false, output: moved }]);
});

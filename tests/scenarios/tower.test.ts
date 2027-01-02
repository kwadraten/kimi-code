import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { gitOutput, TIMEOUTS } from '@moonshot-ai/testkit/fixtures';
import { agent, held, say } from '@moonshot-ai/testkit/model';
import { expect, test as base } from 'vitest';

import { engineFixtures, startKimi, type EngineFixtures } from './support/engine';
import { COMPLETE, MERGE, PLAN_AND_SPAWN, READ_INBOX, TOWER_FLAG, towerExec, TowerRun, WORKER_BRANCH, type ActionResult, type Status } from './support/tower';

const test = base.extend<EngineFixtures>(engineFixtures({ env: TOWER_FLAG }));
const SEVERAL_STEPS = { timeout: 4 * TIMEOUTS.server };

test('a worker reads the message it is sent, and its branch is merged only after an independent review', SEVERAL_STEPS, async ({ engine, model, testHome }) => {
  const run = new TowerRun(engine, model, testHome);
  const id = await run.start();
  run.worker.script(
    held('working', run.inWorktree('git branch --show-current')),
    towerExec(READ_INBOX),
    run.writeGreeting(),
    towerExec(COMPLETE),
    say('The greeting is written.'),
  );

  const spawned = await run.ask<ActionResult>(id, PLAN_AND_SPAWN);
  expect(spawned).toMatchObject({ ok: true, fields: { task: { agentId: expect.any(String) } } });
  await model.hold('working').reached({ timeoutMs: TIMEOUTS.server });
  expect(await run.ask<ActionResult>(id, "return tower.send({ to: 'w1', subject: 'wording', body: 'Use a lowercase hello.' });")).toMatchObject({ ok: true });
  model.hold('working').release();

  await run.worker.waitForRequest(4, { timeoutMs: 2 * TIMEOUTS.server });
  const results = run.worker.requests()[4]!.texts('tool');
  expect(results[0]).toContain(WORKER_BRANCH);
  expect(JSON.parse(results[1]!)).toMatchObject([{ from: 'tower', to: 'w1', subject: 'wording', body: expect.stringContaining('Use a lowercase hello.') }]);
  expect(JSON.parse(results[3]!)).toMatchObject({ ok: true });

  const refused = await run.ask<ActionResult>(id, MERGE);
  expect(refused.ok, refused.output).toBe(false);
  expect(() => gitOutput(testHome.workspace, 'show', 'main:src/greeting.txt')).toThrow();
  await run.reviewAndMerge(id);
});

test('a tower whose process is killed is taken up by a new one, which resumes the same worker and merges its work', { timeout: 6 * TIMEOUTS.server }, async ({ engine, model, testHome }) => {
  const run = new TowerRun(engine, model, testHome);
  const id = await run.start();
  await engine.close();

  run.worker.script(run.inWorktree("printf 'draft\\n' > draft.txt && echo drafted"), held('killed', say('never finished')));
  model.script(towerExec(PLAN_AND_SPAWN, 'spawned'));
  const killed = startKimi(testHome, ['-S', id, '-p', 'Build the greeting.'], testHome.workspace, TOWER_FLAG);
  await model.hold('killed').reached({ timeoutMs: 2 * TIMEOUTS.server });
  const agentId = (JSON.parse(model.requests('main').flatMap(({ view }) => view.messages).find(({ callId, role }) => role === 'tool' && callId === 'spawned')!.text) as ActionResult).fields!.task!.agentId!;
  await killed.forceKill();
  model.hold('killed').release();

  const status = await run.ask<Status>(id, 'return tower.status();');
  expect(status).toMatchObject({ missions: [{ id: 'M1', owner: 'w1' }], roster: { agents: [{ name: 'w1', agentId }] } });
  expect(status.missions[0]!.status).not.toBe('completed');
  expect(await readFile(join(run.worktree, 'draft.txt'), 'utf8'), 'the work in the worktree').toBe('draft\n');

  run.worker.script(run.inWorktree('rm draft.txt'), run.writeGreeting(), towerExec(COMPLETE), say('The greeting is written.'));
  model.script(agent({ prompt: 'Continue your mission.', description: 'Resume w1', resume: agentId, run_in_background: true }));
  await (await engine.session(id)).prompt('Resume the worker.');
  await run.worker.waitForRequest(5, { timeoutMs: 2 * TIMEOUTS.server });
  expect(run.worker.requests()[2]!.texts('user').join('\n')).toContain('Continue your mission.');
  expect(JSON.parse(run.worker.requests()[5]!.texts('tool').at(-1)!)).toMatchObject({ ok: true });
  await run.reviewAndMerge(id);
});

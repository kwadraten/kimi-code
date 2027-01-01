import { join } from 'node:path';

import { createGitRepository, gitOutput, TIMEOUTS, type TestHome } from '@moonshot-ai/testkit/fixtures';
import { bash, call, say, type FakeModel, type Lane, type ReplyStep } from '@moonshot-ai/testkit/model';
import { expect } from 'vitest';

import type { EngineHost } from './engine';

export const TOWER_FLAG = { KIMI_CODE_EXPERIMENTAL_TOWER: '1' };
export const WORKER_BRANCH = 'feat/build-greeting';
export const PLAN_AND_SPAWN = `
  await tower.init();
  await tower.plan({ missions: [{ title: 'Build greeting', scope: ['src/**'], tasks: ['Write src/greeting.txt'] }] });
  return tower.spawn({ name: 'w1', kind: 'worker', mission_id: 'M1' });
`;
const SPAWN_REVIEWER = `return tower.spawn({ name: 'r1', kind: 'reviewer', review_target: '${WORKER_BRANCH}' });`;
export const READ_INBOX = `
  const messages = await tower.inbox.list();
  if (messages.length > 0) await tower.inbox.ack({ message_ids: messages.map((message) => message.messageId) });
  return messages;
`;
export const COMPLETE = `
  await tower.mission({ id: 'M1', task_done: 'Write src/greeting.txt' });
  return tower.complete({ report: 'Wrote src/greeting.txt.' });
`;
const APPROVE = `return tower.review({ target: '${WORKER_BRANCH}', status: 'clean', merge: 'merge', findings: 'None', checks: ['the greeting is there'], decision: 'Merge it.' });`;
export const MERGE = `return tower.merge({ branch: '${WORKER_BRANCH}' });`;

export interface ActionResult {
  readonly ok: boolean;
  readonly output: string;
  readonly fields?: { readonly task?: { readonly agentId?: string } };
}

export interface Status {
  readonly missions: readonly { readonly id: string; readonly status: string; readonly owner?: string }[];
  readonly roster: { readonly agents: readonly { readonly name: string; readonly agentId: string; readonly diedAt?: string }[] };
  readonly deathWarnings: readonly { readonly agentName: string; readonly stoppedByUser: boolean }[];
}

interface Gate {
  readonly ready: boolean;
  readonly blocks: readonly { readonly reason: string }[];
}

export const towerExec = (code: string, id?: string): ReplyStep =>
  call('TowerExec', { code: `const result = await (async () => {${code}})(); console.log(JSON.stringify(result));` }, id === undefined ? {} : { id });

export class TowerRun {
  readonly worker: Lane;
  readonly reviewer: Lane;
  private asked = 0;

  constructor(private readonly engine: EngineHost, private readonly model: FakeModel, readonly home: TestHome) {
    this.worker = model.route('worker', ({ firstUserText }) => firstUserText.startsWith('You are "w1", a tower worker'), 'subagent');
    this.reviewer = model.route('reviewer', ({ firstUserText }) => firstUserText.startsWith('You are "r1", a tower reviewer'), 'subagent');
    model.lane('main').unscripted({ reply: say('Noted.') });
  }

  async start(): Promise<string> {
    await createGitRepository(this.home.workspace, { files: { 'README.md': '# Greeting\n' } });
    for (const [name, value] of [['user.name', 'Tower'], ['user.email', 'tower@example.test']] as const) gitOutput(this.home.workspace, 'config', name, value);
    const id = await this.engine.create();
    await (await this.engine.session(id)).setTowerMode(true);
    return id;
  }

  async ask<T>(id: string, code: string): Promise<T> {
    const callId = `tower_${(this.asked += 1)}`;
    this.model.script(towerExec(code, callId));
    await (await this.engine.session(id)).prompt('Go on.');
    const answered = await this.model.waitForRequest(
      (request) => request.lane === 'main' && request.view.messages.some((message) => message.role === 'tool' && message.callId === callId),
      { timeoutMs: TIMEOUTS.server },
    );
    const text = answered.view.messages.find((message) => message.role === 'tool' && message.callId === callId)!.text;
    expect(text, code).toMatch(/^[[{]/);
    return JSON.parse(text) as T;
  }

  get worktree(): string {
    return join(this.home.workspace, '.tower', 'worktrees', 'wt-1');
  }

  inWorktree(command: string): ReplyStep {
    return bash(`cd '${this.worktree}' && ${command}`);
  }

  writeGreeting(): ReplyStep {
    return this.inWorktree("mkdir -p src && printf 'hello\\n' > src/greeting.txt && git add -A && git -c user.name=Worker -c user.email=worker@example.test commit -q -m 'add the greeting' && echo committed");
  }

  async untilReady(id: string): Promise<void> {
    await expect.poll(async () => (await this.ask<readonly Gate[]>(id, 'return [].concat(await tower.gate({ mission_id: "M1" }));'))[0], { timeout: 2 * TIMEOUTS.server, interval: 500 }).toMatchObject({ ready: true });
  }

  async reviewAndMerge(id: string): Promise<void> {
    this.reviewer.script(this.inWorktree(`git diff main...${WORKER_BRANCH}`), towerExec(APPROVE), say('The greeting is fine.'));
    expect(await this.ask<ActionResult>(id, SPAWN_REVIEWER)).toMatchObject({ ok: true });
    await this.untilReady(id);
    expect(this.reviewer.requests()[1]!.texts('tool').at(-1)).toContain('+hello');
    expect(await this.ask<ActionResult>(id, MERGE)).toMatchObject({ ok: true, output: expect.stringContaining(`merged ${WORKER_BRANCH}`) });
    expect(gitOutput(this.home.workspace, 'show', 'main:src/greeting.txt')).toBe('hello');
    expect(await this.ask<Status>(id, 'return tower.status({ include_closed: true });')).toMatchObject({ missions: [{ id: 'M1', status: 'merged' }] });
  }
}

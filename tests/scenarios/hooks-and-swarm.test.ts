import { bash, batch, call, say, type ReplyStep } from '@moonshot-ai/testkit/model';
import { describe, expect, test as base } from 'vitest';

import { engineFixtures, type EngineFixtures, type EngineHost } from './support/engine';

const BLOCK_REASON = 'forbidden by policy';
const hooked = base.extend<EngineFixtures>(engineFixtures({
  config: { hooks: [{ event: 'UserPromptSubmit', matcher: 'forbidden', command: `"${process.execPath}" -e "process.stderr.write('${BLOCK_REASON}'); process.exit(2)"` }] },
}));

hooked('a prompt that a UserPromptSubmit hook blocks asks the model nothing and stays out of the next request and of a compaction', async ({ engine, model }) => {
  const id = await engine.create();
  model.script(say('first answer'));
  await engine.run(id, 'say something allowed first');
  expect(await engine.run(id, 'say the forbidden word')).toMatchObject({ reason: 'blocked' });
  expect(model.requests()).toHaveLength(1);

  model.script(say('answer after the block'));
  expect(await engine.run(id, 'say something allowed')).toMatchObject({ reason: 'completed' });
  model.lane('compaction').script(say('compacted summary'));
  expect(await engine.compact(id)).toBe('completed');
  const [, next] = model.requests('main');
  expect(next!.userTextsSinceReply).toEqual(['say something allowed']);
  expect(model.requests('compaction')[0]!.rawBody).toContain('say something allowed first');
  for (const request of model.requests()) expect(request.rawBody).not.toMatch(/forbidden/);
});

const SWARM = call('AgentSwarm', { description: 'Report both', prompt_template: 'Report {{item}}.', items: ['alpha', 'beta'] });

async function swarmMode(engine: EngineHost, id: string): Promise<boolean | undefined> {
  return (await (await engine.session(id)).getStatus()).swarmMode;
}

describe('KIMI_CODE_SWARM=1', () => {
  const test = base.extend<EngineFixtures>(engineFixtures({ env: { KIMI_CODE_SWARM: '1' } }));

  test('starts each new session in swarm mode, which runs a swarm until the user leaves it', async ({ engine, model }) => {
    const id = await engine.create();
    expect(await swarmMode(engine, id)).toBe(true);
    const results = async (step: ReplyStep): Promise<string> => {
      model.script(step, say('done'));
      await engine.run(id, 'Run a swarm.');
      return model.requests('main').at(-1)!.texts('tool').join('\n');
    };
    model.lane('subagent').script(say('alpha done'), say('beta done'));
    expect(await results(SWARM)).toContain('<summary>completed: 2</summary>');
    expect(model.requests('subagent').map(({ firstUserText }) => firstUserText).toSorted()).toEqual(['Report alpha.', 'Report beta.']);
    expect(await results(batch(SWARM, bash('echo hi')))).toContain('AgentSwarm must be the only tool call in a model response');

    await (await engine.session(id)).setSwarmMode(false, 'manual');
    expect(await swarmMode(engine, id)).toBe(false);
    expect(await results(SWARM)).toContain('Swarm mode is off, so AgentSwarm did not run');
    expect(model.requests('subagent')).toHaveLength(2);
    expect(await swarmMode(engine, await engine.create())).toBe(true);
  });
});

describe.each([
  ['1', true],
  ['true', true],
  [' TRUE ', true],
  ['yes', true],
  ['on', true],
  [undefined, false],
  ['', false],
  ['0', false],
  ['false', false],
  ['off', false],
  ['invalid', false],
] as const)('KIMI_CODE_SWARM=%j', (value, expected) => {
  const test = base.extend<EngineFixtures>(engineFixtures({ env: { KIMI_CODE_SWARM: value } }));

  test(`starts new sessions with swarm mode ${expected ? 'on' : 'off'}`, async ({ engine }) => {
    expect(await swarmMode(engine, await engine.create())).toBe(expected);
  });
});

import { cp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { TIMEOUTS, until } from '@moonshot-ai/testkit/fixtures';
import { askUserQuestion, call, finishWith, held, rawResponse, read, reply, say, withUsage } from '@moonshot-ai/testkit/model';
import { describe, expect, test as base } from 'vitest';

import { engineFixtures, wireOf, type EngineFixtures, type EngineOptions } from './support/engine';
import { LONG_SESSION_NOTES, longSessionTurn, runTurns } from './support/long-session';

const test = base.extend<EngineFixtures>(engineFixtures());
const SEVERAL_TURNS = { timeout: 3 * TIMEOUTS.server };
const SMALL_WINDOW = { models: { testkit: { provider: 'testkit', model: 'testkit-model', maxContextSize: 40_000 } } } as const;

const TRIGGERS: readonly (readonly [string, EngineOptions])[] = [
  ['the configured ratio', { config: { ...SMALL_WINDOW, loopControl: { compaction_trigger_ratio: 0.7 } } }],
  ['a ratio from the environment that overrides the configuration', { config: { ...SMALL_WINDOW, loopControl: { compaction_trigger_ratio: 0.9 } }, env: { KIMI_LOOP_COMPACTION_TRIGGER_RATIO: '0.7' } }],
  ['the configured ratio when the one in the environment is out of range', { config: { ...SMALL_WINDOW, loopControl: { compaction_trigger_ratio: 0.7 } }, env: { KIMI_LOOP_COMPACTION_TRIGGER_RATIO: '1' } }],
];

describe.each(TRIGGERS)('automatic compaction at %s', (_, options) => {
  const limited = base.extend<EngineFixtures>(engineFixtures(options));

  limited('happens before the next step of the same turn', async ({ engine, model, testHome }) => {
    for (const [name, lines] of [['a.log', 850], ['b.log', 500], ['c.log', 10]] as const) {
      await writeFile(join(testHome.workspace, name), Array.from({ length: lines }, (__, index) => `line ${index} ${'x'.repeat(30)}`).join('\n'));
    }
    model.lane('compaction').script(say('Summary: all three logs were read.'));
    model.script(read('a.log'), say('Read the first log.'), read('b.log'), reply(say('Read the second log.'), read('c.log')), say('All three logs were read.'));
    const id = await engine.create();
    expect(await engine.run(id, 'Read a.log.')).toMatchObject({ reason: 'completed' });
    expect(await engine.run(id, 'Read b.log and c.log.')).toMatchObject({ reason: 'completed' });

    const compactions = model.requests('compaction');
    expect(compactions).toHaveLength(1);
    const after = model.requests('main').filter((request) => request.index > compactions[0]!.index);
    expect(after).toHaveLength(1);
    expect(after[0]!.rawBody).toContain('Summary: all three logs were read.');
    expect(after[0]!.rawBody).not.toContain('line 849');
  });
});

test.for(['tool call', 'truncated summary'] as const)('a compaction that fails with a %s keeps the previous summary and the later correction through a restart', SEVERAL_TURNS, async (failure, { engine, model }) => {
  const original = 'Travel plan: arrive at Norwich.';
  const change = 'The meeting moved to York.';
  const fragment = 'Let me read the itinerary first.';
  const updated = 'Revised itinerary: arrive at York instead.';
  const summaries = model.lane('compaction');
  const id = await engine.create();
  const ask = async (question: string): Promise<string> => {
    model.script(say('Noted.'));
    expect(await engine.run(id, question)).toMatchObject({ reason: 'completed' });
    return model.requests('main').at(-1)!.rawBody;
  };

  await ask('Plan a trip to Norwich.');
  summaries.script(say(original));
  expect(await engine.compact(id)).toBe('completed');
  expect(await ask(change)).toContain(original);

  summaries.unscripted({ reply: failure === 'tool call' ? call('Read', { path: 'itinerary.txt' }, { text: fragment }) : finishWith('truncated', say(`<summary>\n${fragment}`)) });
  expect(await engine.compact(id)).toBe('failed');
  summaries.unscripted('fail');
  expect(summaries.requests().at(-1)!.rawBody).toContain(change);

  await engine.close();
  const resumed = await ask('What is the current destination?');
  expect([original, change, fragment].filter((text) => resumed.includes(text))).toEqual([original, change]);

  summaries.script(say(updated));
  expect(await engine.compact(id)).toBe('completed');
  const next = await ask('Where should we go?');
  expect([original, updated, fragment].filter((text) => next.includes(text))).toEqual([updated]);
});

test.for(['completed', 'truncated'] as const)('a question sent while a summary is still streaming is answered after it ends (%s), also once the session is reopened', SEVERAL_TURNS, async (finish, { engine, model }) => {
  const original = 'Board at the old pier, gate six.';
  const summary = 'Take the morning ferry. Collect tickets at kiosk 17.';
  const question = 'Where should we meet?';
  const answer = 'By the pier.';
  const independent = 'List the supplies.';
  const id = await engine.create();
  const other = await engine.create();
  model.script(say(original), say('The list is ready.'), say(answer), say('All set.'));
  await engine.run(id, 'Plan the ferry trip.');
  const response = finishWith(finish, say(`<summary>\n${summary}`));
  const summaries = model.lane('compaction');
  summaries.script(held('before-the-end', response, 1));
  summaries.unscripted({ reply: response });

  const compacting = engine.compact(id);
  await model.hold('before-the-end').reached({ timeoutMs: TIMEOUTS.server });
  const answered = engine.run(id, question);
  await engine.run(other, independent);
  expect(model.requests('main').map((request) => request.userTextsSinceReply.at(-1))).toEqual(['Plan the ferry trip.', independent]);
  model.hold('before-the-end').release();
  expect(await compacting).toBe(finish === 'completed' ? 'completed' : 'failed');
  expect(await answered).toMatchObject({ reason: 'completed' });
  summaries.unscripted('fail');

  await engine.close();
  await engine.run(id, 'What about the return trip?');
  const main = model.requests('main');
  expect(main).toHaveLength(4);
  for (const request of main.slice(2)) {
    expect(request.texts('user').filter((text) => text === question)).toHaveLength(1);
    expect([original, summary, independent].filter((text) => request.rawBody.includes(text))).toEqual([finish === 'completed' ? summary : original]);
  }
  expect(main[3]!.texts('assistant').at(-1)).toBe(answer);
});

test('two compactions and a restart keep the first instruction, the latest summary and the tool result after it', SEVERAL_TURNS, async ({ engine, model, testHome }) => {
  const notes = join(testHome.workspace, LONG_SESSION_NOTES);
  const draft = 'Draft itinerary: travel via Norwich.';
  const final = 'Updated itinerary: travel via York instead.';
  const id = await engine.create();
  model.lane('compaction').script(say(draft), say(final));
  for (const [from, to, content] of [[1, 12, 'Draft station: Norwich'], [13, 24, 'Final station: York']] as const) {
    await writeFile(notes, content);
    await runTurns(engine, model, { id, from, to });
    expect(await engine.compact(id)).toBe('completed');
  }
  const [first, second] = model.requests('compaction');
  expect(first!.texts('tool').join('\n')).toContain('Draft station: Norwich');
  expect(second!.texts('user').join('\n').split(draft)).toHaveLength(2);
  expect(second!.texts('tool').join('\n')).toContain('Final station: York');
  expect(second!.texts('tool').join('\n')).not.toContain('Draft station: Norwich');

  await writeFile(notes, 'Platform 8');
  await runTurns(engine, model, { id, from: 25, to: 25 });
  const results = model.requests('main').at(-1)!.view.messages.filter(({ role }) => role === 'tool');
  expect(results).toEqual([expect.objectContaining({ text: expect.stringContaining('Platform 8') })]);

  await engine.close();
  expect((await engine.shown(id)).map(({ prompt }) => prompt)).toEqual(Array.from({ length: 25 }, (_, index) => longSessionTurn(index + 1).prompt));
  const followUp = 'Which platform should I head to?';
  model.script(say('Use the current platform.'));
  await engine.run(id, followUp);
  const resumed = model.requests('main').at(-1)!;
  const user = resumed.texts('user');
  for (const turn of [1, 25]) expect(user.filter((text) => text === longSessionTurn(turn).prompt), `prompt of turn ${turn}`).toHaveLength(1);
  expect(resumed.texts('assistant').filter(Boolean)).toEqual([24, 25].map((turn) => longSessionTurn(turn).answer));
  expect(user.join('\n').split(final)).toHaveLength(2);
  expect(user.join('\n')).not.toContain(draft);
  expect(resumed.view.messages.filter(({ role }) => role === 'tool')).toEqual(results);
  expect(resumed.userTextsSinceReply).toEqual([followUp]);
});

test('a correction sent after a crash during a question survives the compaction a smaller window forces, and another restart', SEVERAL_TURNS, async ({ engine, model, testHome }) => {
  const correction = 'Keep the report local. Do not upload it.';
  const summary = 'A report has been drafted.';
  await engine.configure({ models: { testkit: { provider: 'testkit', model: 'testkit-model', maxContextSize: 262_144 } } });
  const id = await engine.create();
  model.script(
    withUsage({ input: 120_000, cacheRead: 0, output: 6 }, say('Draft prepared.')),
    askUserQuestion({ questions: [{ question: 'Where should I save it?', header: 'Storage', options: [{ label: 'Local' }, { label: 'Cloud' }] }] }),
  );
  await engine.run(id, 'Prepare a report.');
  const session = await engine.session(id);
  const asked = new Promise<void>((resolve) => {
    session.setQuestionHandler(() => {
      resolve();
      return new Promise(() => {});
    });
  });
  await session.prompt('Ask about storage.');
  await asked;
  await until('the question to be on disk', async () => JSON.stringify(await wireOf(testHome, id)).includes('Where should I save it?'));
  const crashed = join(testHome.root, 'crashed');
  const locksOfThisProcess = join(testHome.dataDir, 'locks');
  await cp(testHome.dataDir, crashed, { recursive: true, filter: (path) => path !== locksOfThisProcess });
  await engine.close();
  await rm(testHome.dataDir, { recursive: true });
  await cp(crashed, testHome.dataDir, { recursive: true });

  await engine.configure({ models: { testkit: { provider: 'testkit', model: 'testkit-model', maxContextSize: 131_072 } } });
  model.lane('compaction').script(say(summary));
  model.script(say('Staying local.'), say('Saved locally.'));
  expect(await engine.run(id, correction)).toMatchObject({ reason: 'completed' });
  const [compaction, ...more] = model.requests('compaction');
  expect(more).toEqual([]);
  expect(compaction!.rawBody).not.toContain(correction);
  expect(compaction!.view.messages.flatMap(({ calls }) => calls)).toEqual([]);

  await engine.close();
  expect(await engine.run(id, 'Where was it saved?')).toMatchObject({ reason: 'completed' });
  const requests = model.requests('main');
  expect(requests).toHaveLength(4);
  const questionId = model.callId(1, 0);
  for (const request of requests.slice(2)) {
    expect(request.texts('user').filter((text) => text === correction), 'the correction is kept once').toEqual([correction]);
    expect(request.texts('user').filter((text) => text === 'Ask about storage.')).toHaveLength(1);
    expect(request.rawBody.split(summary)).toHaveLength(2);
    expect(request.view.messages.flatMap(({ calls }) => calls)).toMatchObject([{ name: 'AskUserQuestion', id: questionId }]);
    expect(request.view.messages.filter(({ role }) => role === 'tool')).toMatchObject([{ callId: questionId }]);
  }
  expect(requests[3]!.texts('assistant')).toContain('Staying local.');
  const entries = model.promptCache().filter(({ role }) => role === 'main' || role === 'compaction');
  expect(entries.map(({ role, break: broken }) => [role, broken?.part])).toEqual([['main', undefined], ['main', undefined], ['compaction', undefined], ['main', 'history'], ['main', undefined]]);
});

const gemini = base.extend<EngineFixtures>(engineFixtures({
  provider: { type: 'google-genai' },
  modelOptions: { roleOf: ({ view }) => (view.messages.at(-1)?.text.includes('<summary>') ? 'compaction' : undefined) },
}));

gemini.for(['STOP', 'FINISH_REASON_UNSPECIFIED'] as const)('a Gemini summary stream that ends with an error is used only when it had finished (%s)', SEVERAL_TURNS, async (finishReason, { engine, model }) => {
  const original = 'The meeting location has not been set.';
  const first = 'Meet at the west entrance.';
  const retry = 'Use the east entrance instead.';
  const id = await engine.create();
  model.script(say(original), say('Noted.'));
  await engine.run(id, 'Plan the visit.');
  model.lane('compaction').script(rawResponse({
    chunks: [
      { candidates: [{ index: 0, content: { role: 'model', parts: [{ text: `<summary>\n${first}` }] }, finishReason }] },
      { error: { code: 503, status: 'UNAVAILABLE', message: 'Interrupted' } },
    ].map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`),
  })).unscripted({ reply: say(`<summary>\n${retry}\n</summary>`) });
  expect(await engine.compact(id)).toBe('completed');
  await engine.close();
  await engine.run(id, 'Remind me of the location.');

  const finished = finishReason === 'STOP';
  expect([original, first, retry].filter((text) => model.requests('main').at(-1)!.rawBody.includes(text))).toEqual([finished ? first : retry]);
  const attempts = model.requests('compaction');
  expect(attempts).toHaveLength(finished ? 1 : 2);
  for (const attempt of attempts) expect([original, first].filter((text) => attempt.rawBody.includes(text))).toEqual([original]);
});

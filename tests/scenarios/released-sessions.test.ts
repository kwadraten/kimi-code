import {
  AFTER_UNDO_ANSWER,
  AFTER_UNDO_PROMPT,
  corpusProblems,
  installCorpus,
  recipeOf,
  RELEASED_ANSWER,
  RELEASED_PROMPT,
  releasedCorpora,
  RICH_CONTINUE_ANSWER,
  RICH_CONTINUE_PROMPT,
  STEER_PROMPT,
  STEERED_ANSWER,
  TIMEOUTS,
  type CorpusRecipe,
  type ReleasedCorpus,
} from '@moonshot-ai/testkit/fixtures';
import { held, say } from '@moonshot-ai/testkit/model';
import { expect, test as base } from 'vitest';

import { engineFixtures, startKimi, untilStepIsOnDisk, wireOf, type EngineFixtures } from './support/engine';
import { expectContinuedContext } from './support/released-checks';
import { comparableRecorded, comparableShown, contextOf, expectedOf, recordedOutputs, type ContextMessage, type RecordedTurn } from './support/released-corpus';

const test = base.extend<EngineFixtures>(engineFixtures({ provider: { type: 'openai' } }));
const released = await releasedCorpora();
const madeBy = (...recipes: readonly CorpusRecipe[]): readonly ReleasedCorpus[] => released.filter((corpus) => recipes.includes(recipeOf(corpus)));
const greetings = madeBy('greeting', 'interactive', 'tools');
const rich = madeBy('rich');
const undone = madeBy('undo-and-steer');
const recorded = madeBy('rich', 'interactive-tools');
const SEVERAL_PROCESSES = { timeout: 3 * TIMEOUTS.server };

test('every released corpus is complete and unchanged since it was captured', async () => {
  for (const [what, corpora] of Object.entries({ greetings, rich, undone, recorded })) expect(corpora.map((corpus) => corpus.version), what).not.toEqual([]);
  for (const corpus of released) expect(await corpusProblems(corpus), corpus.manifest.writer).toEqual([]);
});

test.for(greetings)('shows the greeting $version wrote, continues it with kimi -p and keeps both answers after that process is killed', SEVERAL_PROCESSES, async (corpus, { engine, model, testHome }) => {
  const { sessionId } = corpus.manifest;
  await installCorpus(corpus, testHome);
  const history = await engine.shown(sessionId);
  expect(history).toMatchObject([{ prompt: RELEASED_PROMPT, answers: [RELEASED_ANSWER] }]);
  expect(history[0]!.tools.every((tool) => tool.output !== undefined && !tool.failed), 'every recorded call kept its result').toBe(true);
  await engine.close();

  model.script(say('The previous greeting is still here.'), held('killed', say('never finished')), say('Recovered.'));
  const continued = startKimi(testHome, ['-S', sessionId, '-p', 'Continue the greeting.']);
  expect(await continued.closed, continued.describe()).toEqual({ code: 0, signal: null });
  expect(model.requests('main')[0]!.texts('assistant')).toContain(RELEASED_ANSWER);

  const killed = startKimi(testHome, ['-S', sessionId, '-p', 'This turn is cut off.']);
  await model.hold('killed').reached({ timeoutMs: TIMEOUTS.server });
  await untilStepIsOnDisk(testHome, sessionId, 1);
  await killed.forceKill();
  model.hold('killed').release();

  expect(await engine.shown(sessionId)).toMatchObject([
    history[0]!,
    { prompt: 'Continue the greeting.', answers: ['The previous greeting is still here.'] },
    { prompt: 'This turn is cut off.', answers: [] },
  ]);
  expect(await engine.run(sessionId, 'Are you back?')).toMatchObject({ reason: 'completed' });
  expect(model.requests('main').at(-1)!.texts('assistant')).toEqual(expect.arrayContaining([RELEASED_ANSWER, 'The previous greeting is still here.']));
});

test.for(undone)('continues the session $version wrote without the exchange it undid and with the answer it steered', SEVERAL_PROCESSES, async (corpus, { engine, model, testHome }) => {
  const { writer, sessionId } = corpus.manifest;
  await installCorpus(corpus, testHome);
  expect(comparableShown(await engine.shown(sessionId)), `chat of the session ${writer} wrote`).toEqual([
    { prompt: RELEASED_PROMPT, answers: [RELEASED_ANSWER], tools: [] },
    { prompt: AFTER_UNDO_PROMPT, answers: [AFTER_UNDO_ANSWER], tools: [] },
    { prompt: STEER_PROMPT, answers: [STEERED_ANSWER], tools: [] },
  ]);
  model.script(say(RICH_CONTINUE_ANSWER));
  expect(await engine.run(sessionId, RICH_CONTINUE_PROMPT)).toMatchObject({ reason: 'completed' });

  const lastSent = await expectedOf<ContextMessage[]>(corpus, 'last-sent', testHome);
  const [request] = model.requests('main');
  expect(contextOf(request!.view.messages).slice(0, lastSent.length + 1), `history ${writer} sent, and its last answer`)
    .toEqual([...lastSent, { role: 'assistant', text: STEERED_ANSWER }]);
  expect(request!.userTextsSinceReply).toContain(RICH_CONTINUE_PROMPT);
});

test.for(recorded)('shows every exchange and tool call $version showed', async (corpus, { engine, model, testHome }) => {
  const { writer, sessionId } = corpus.manifest;
  await installCorpus(corpus, testHome);
  const turns = await expectedOf<RecordedTurn[]>(corpus, 'turns', testHome);
  const shown = await engine.shown(sessionId);
  expect(comparableShown(shown), `turns ${writer} showed`).toEqual(comparableRecorded(turns));
  const outputs = recordedOutputs(turns);
  const tools = shown.flatMap((turn) => turn.tools);
  expect(tools.length).toBeGreaterThan(0);
  for (const tool of tools) expect(tool.output, `${tool.name} ${tool.id} of ${writer}`).toContain(outputs.get(tool.id));
  expect(model.requests(), 'opening the session asks the model nothing').toEqual([]);
});

test.for(rich)('continues the session $version wrote through kimi -p with the context $version sent, and a new process shows all of it', SEVERAL_PROCESSES, async (corpus, { engine, model, testHome }) => {
  const { writer, sessionId } = corpus.manifest;
  await installCorpus(corpus, testHome);
  model.script(say(RICH_CONTINUE_ANSWER));
  const cli = startKimi(testHome, ['-S', sessionId, '-p', RICH_CONTINUE_PROMPT, '--output-format', 'stream-json']);
  expect(await cli.closed, cli.describe()).toEqual({ code: 0, signal: null });
  expect(await cli.networkViolations()).toEqual([]);
  expect(cli.stdoutTail()).toContain(JSON.stringify(RICH_CONTINUE_ANSWER));
  expectContinuedContext({
    writer,
    firstSent: await expectedOf<ContextMessage[]>(corpus, 'first-sent', testHome),
    lastSent: await expectedOf<ContextMessage[]>(corpus, 'last-sent', testHome),
    model,
  });
  expect(comparableShown(await engine.shown(sessionId)), `turns continuing ${writer}`).toEqual([
    ...comparableRecorded(await expectedOf<RecordedTurn[]>(corpus, 'turns', testHome)),
    { prompt: RICH_CONTINUE_PROMPT, answers: [RICH_CONTINUE_ANSWER], tools: [] },
  ]);
});

test('a continued session keeps the file format its release wrote', SEVERAL_PROCESSES, async ({ engine, model, testHome }) => {
  const corpus = released.find(({ version }) => version === '2.10.2')!;
  await installCorpus(corpus, testHome);
  model.script(say('Hello again.'));
  expect(await engine.run(corpus.manifest.sessionId, 'Say hello.')).toMatchObject({ reason: 'completed' });
  await engine.close();
  expect((await wireOf(testHome, corpus.manifest.sessionId))[0]).toMatchObject({ type: 'metadata', protocol_version: '1.5' });
});

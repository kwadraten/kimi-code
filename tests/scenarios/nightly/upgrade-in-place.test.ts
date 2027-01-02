import { isAbsolute } from 'node:path';

import { RICH_CONTINUE_ANSWER, RICH_CONTINUE_PROMPT } from '@moonshot-ai/testkit/fixtures';
import { say } from '@moonshot-ai/testkit/model';
import { homeFixtures, modelFixtures, type HomeFixtures, type ModelFixtures } from '@moonshot-ai/testkit/vitest';
import { expect, test as base } from 'vitest';

import { EngineHost, startKimi } from '../support/engine';
import { expectContinuedContext } from '../support/released-checks';
import { comparableRecorded, comparableShown, contextOf } from '../support/released-corpus';
import { firstSentForms, writeRichSession, writerTurns } from '../support/released-writer';

const SAME_READ_MODEL_AS_USERS = { KIMI_CODE_PERSISTENCE_MINIDB_READMODEL: undefined };
const test = base.extend<HomeFixtures & ModelFixtures>({ ...homeFixtures(), ...modelFixtures({ checkPromptCache: false }) });

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (value === undefined || value.trim() === '') throw new Error(`${name} is required for the nightly upgrade-in-place tests`);
  return value;
}

const entry = requiredEnv('RELEASED_WRITER_ENTRY');
const spec = requiredEnv('RELEASED_WRITER_SPEC');
if (!isAbsolute(entry)) throw new Error(`RELEASED_WRITER_ENTRY must be an absolute path, got ${JSON.stringify(entry)}`);

test(`the current build lists, shows and continues the session ${spec} wrote in the same home`, async ({ testHome, model }) => {
  const { session: { id }, workspace } = await writeRichSession({ spec, entry, work: testHome, model, env: SAME_READ_MODEL_AS_USERS });
  const requests = model.requests('main');
  const context = { writer: spec, firstSent: firstSentForms(requests), lastSent: contextOf(requests.at(-1)!.view.messages), model, requestsBefore: requests.length };
  const recorded = comparableRecorded(await writerTurns(spec, entry, testHome, { id }, SAME_READ_MODEL_AS_USERS));
  const engine = new EngineHost(testHome, model, { env: SAME_READ_MODEL_AS_USERS });
  try {
    expect((await engine.sdk.listSessions({ workDir: workspace })).map((session) => session.id)).toEqual([id]);
    expect(comparableShown(await engine.shown(id)), `turns ${spec} showed`).toEqual(recorded);
    await engine.close();

    model.script(say(RICH_CONTINUE_ANSWER));
    const cli = startKimi(testHome, ['-S', id, '-p', RICH_CONTINUE_PROMPT, '--output-format', 'stream-json'], workspace, SAME_READ_MODEL_AS_USERS);
    expect(await cli.closed, cli.describe()).toEqual({ code: 0, signal: null });
    expect(await cli.networkViolations()).toEqual([]);
    expect(cli.stdoutTail()).toContain(JSON.stringify(RICH_CONTINUE_ANSWER));
    expectContinuedContext(context);
    expect(comparableShown(await engine.shown(id)), `turns continuing ${spec}`).toEqual([...recorded, { prompt: RICH_CONTINUE_PROMPT, answers: [RICH_CONTINUE_ANSWER], tools: [] }]);
  } finally {
    await engine.close();
  }
});

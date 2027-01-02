import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { installCorpus, ONE_PIXEL_PNG_BASE64, releasedCorpus, type ReleasedCorpus } from '@moonshot-ai/testkit/fixtures';
import { askUserQuestion, bash, call, say, taskOutput, type FakeProviderOptions, type ModelRequest, type Step } from '@moonshot-ai/testkit/model';
import { expect, test as base } from 'vitest';

import { engineFixtures, shownTurns, type EngineFixtures, type EngineHost, type ShownTool, type ShownTurn } from './support/engine';
import { contextOf } from './support/released-corpus';

const provider: FakeProviderOptions = { type: 'openai', capabilities: ['thinking', 'image_in'] };
const test = base.extend<EngineFixtures>(engineFixtures({ provider, modelOptions: { checkPromptCache: false } }));
const withoutWaiting = base.extend<EngineFixtures>(engineFixtures({ provider, config: { extra: { tools: { disabled: ['WaitFor'] } } }, modelOptions: { checkPromptCache: false } }));
const corpus210 = await releasedCorpus('2.10.2');
const corpus291 = await releasedCorpus('2.9.1');

async function open(engine: EngineHost, corpus: ReleasedCorpus, { withMedia = true } = {}): Promise<{ id: string; restored: readonly ShownTurn[] }> {
  await installCorpus(corpus, engine.home);
  if (withMedia) await writeFile(join(engine.home.workspace, 'pixel.png'), Buffer.from(ONE_PIXEL_PNG_BASE64, 'base64'));
  const id = corpus.manifest.sessionId;
  return { id, restored: await engine.shown(id) };
}

async function continueTurn(engine: EngineHost, id: string, prompt: string, steps: readonly Step[]): Promise<{ turn: ShownTurn; requests: readonly ModelRequest[] }> {
  const before = engine.model.requests('main').length;
  engine.model.script(...steps);
  expect(await engine.run(id, prompt), `turn after ${JSON.stringify(prompt)}`).toMatchObject({ reason: 'completed' });
  const turn = shownTurns(await engine.history(id)).at(-1)!;
  expect(turn.prompt).toBe(prompt);
  return { turn, requests: engine.model.requests('main').slice(before) };
}

function only(tools: readonly ShownTool[], name: string): ShownTool {
  const matches = tools.filter((tool) => tool.name === name);
  expect(matches, `exactly one ${name} call`).toHaveLength(1);
  return matches[0]!;
}

function parametersOf(request: ModelRequest, name: string): { properties?: Record<string, unknown>; required?: string[] } {
  const parameters = request.view.tools.find((tool) => tool.name === name)?.parameters;
  expect(parameters, `${name} parameter schema in the model request`).toBeDefined();
  return parameters as { properties?: Record<string, unknown>; required?: string[] };
}

test('a restored 2.10.2 session runs legacy and new TaskOutput, Bash and ReadMediaFile arguments with complete context', async ({ engine }) => {
  const { id, restored } = await open(engine, corpus210);
  const taskId = String(only(restored.flatMap((turn) => turn.tools), 'TaskOutput').input['task_id']);

  const old = await continueTurn(engine, id, 'Read the finished task output and wait on it once more.', [
    taskOutput(taskId),
    call('WaitFor', { timeout: 5, task_id: taskId }),
    say('Old task parameters still work.'),
  ]);
  expect(old.requests[0]!.tools).toEqual(expect.arrayContaining(['WaitFor', 'ReadMediaFile']));
  const schema = parametersOf(old.requests[0]!, 'TaskOutput');
  expect(schema.required).toContain('task_id');
  expect(Object.keys(schema.properties ?? {})).not.toContain('timeout');
  expect(only(old.turn.tools, 'TaskOutput')).toMatchObject({ input: { task_id: taskId }, failed: false, output: expect.stringContaining('output_status: completed') });
  expect(only(old.turn.tools, 'TaskOutput').output?.split('[new_output]').at(-1)).toContain('legacy-task-payload-4242');
  expect(only(old.turn.tools, 'WaitFor')).toMatchObject({ input: { timeout: 5, task_id: taskId }, failed: false, output: expect.stringContaining('wait_status: completed') });

  const mixed = await continueTurn(engine, id, 'Combine the new timeout argument with legacy Bash and media arguments.', [
    taskOutput({ task_id: taskId, timeout: 2 }, { invalid: true }),
    bash({ command: 'echo compat-bash-ok', timeout: 45 }),
    call('ReadMediaFile', { path: 'pixel.png', full_resolution: true }),
    say('Both old and new arguments completed.'),
  ]);
  expect(only(mixed.turn.tools, 'TaskOutput')).toMatchObject({ input: { task_id: taskId, timeout: 2 }, failed: false });
  expect(only(mixed.turn.tools, 'Bash')).toMatchObject({ failed: false, output: expect.stringContaining('compat-bash-ok') });
  expect(only(mixed.turn.tools, 'ReadMediaFile')).toMatchObject({ failed: false, images: 1, output: expect.stringContaining('pixel.png') });

  const context = contextOf(mixed.requests[0]!.view.messages);
  expect(context.map((message) => message.text)).toContain('Old task parameters still work.');
  const answered = new Set(context.filter((message) => message.role === 'tool').map((message) => message.callId));
  expect(context.flatMap((message) => message.calls ?? []).filter((each) => !answered.has(each.id)), 'calls without a result in the model context').toEqual([]);
});

test.for([
  { corpus: corpus210, waits: true },
  { corpus: corpus291, waits: false },
])('a real $corpus.version session keeps its settled decision about WaitFor', async ({ corpus, waits }, { engine }) => {
  const { id } = await open(engine, corpus, { withMedia: waits });
  const { turn, requests } = await continueTurn(engine, id, 'Continue this session.', [say('Continued.')]);
  expect(turn.answers).toEqual(['Continued.']);
  expect(requests[0]!.tools).toEqual(expect.arrayContaining(['Bash', 'TaskOutput']));
  expect(requests[0]!.tools.includes('WaitFor')).toBe(waits);
});

test.for([
  { decision: 'approved', file: 'approved-file.txt', content: 'on disk\n', output: 'on disk', failed: false },
  { decision: 'rejected', file: 'rejected-file.txt', content: undefined, output: 'user chose not to run it', failed: true },
] as const)('a command on a restored 2.10.2 session waits for approval and ends $decision', async ({ decision, file, content, output, failed }, { engine, model, testHome }) => {
  const { id } = await open(engine, corpus210);
  const session = await engine.session(id);
  await session.setPermission('manual');
  const asked: string[] = [];
  session.setApprovalHandler(async (request) => {
    asked.push(request.toolName);
    expect(await readFile(join(testHome.workspace, file), 'utf8').catch(() => undefined), 'nothing runs before the answer').toBeUndefined();
    return decision === 'approved' ? { decision } : { decision, feedback: 'user chose not to run it' };
  });
  const { turn } = await continueTurn(engine, id, 'Run a command that asks for approval.', [
    bash(`printf 'on disk\\n' | tee ${file}`),
    say('Finished.'),
  ]);
  expect(asked).toEqual(['Bash']);
  expect(only(turn.tools, 'Bash')).toMatchObject({ failed, output: expect.stringContaining(output) });
  expect(await readFile(join(testHome.workspace, file), 'utf8').catch(() => undefined)).toBe(content);
  expect(model.requests('main').at(-1)!.texts('tool').at(-1)).toContain(output);
});

test('a question on a restored 2.10.2 session waits for the user and delivers the answer back to the model', async ({ engine, model }) => {
  const { id } = await open(engine, corpus210);
  (await engine.session(id)).setQuestionHandler(({ questions }) => ({ answers: Object.fromEntries(questions.map(({ question, options }) => [question, options[0]!.label])) }));
  const { turn } = await continueTurn(engine, id, 'Ask the user for a colour.', [
    askUserQuestion({ questions: [{ question: 'Which colour?', header: 'Colour', options: [{ label: 'Blue' }, { label: 'Green' }] }] }),
    say('Received the chosen colour.'),
  ]);
  expect(JSON.parse(only(turn.tools, 'AskUserQuestion').output ?? '')).toEqual({ answers: { 'Which colour?': 'Blue' } });
  expect(model.requests('main').at(-1)!.texts('tool').at(-1)).toContain('Blue');
});

test('undo and compaction on a restored 2.10.2 session keep the conversation consistent after a restart', async ({ engine, model }) => {
  const { id, restored } = await open(engine, corpus210);
  await continueTurn(engine, id, 'Add a turn to undo later.', [say('Temporary turn before undo.')]);
  await (await engine.session(id)).undoHistory(1);
  const prompts = restored.map((turn) => turn.prompt);
  expect(shownTurns(await engine.history(id)).map((turn) => turn.prompt)).toEqual(prompts);

  model.lane('main').unscripted({ reply: say('Compaction summary of the restored session.') });
  await engine.compact(id);
  model.lane('main').unscripted('fail');
  const after = await continueTurn(engine, id, 'Keep chatting after compaction.', [say('Continues after compaction.')]);
  expect(after.requests[0]!.texts('user').join('\n')).toContain('Compaction summary of the restored session.');
  expect(after.requests[0]!.texts('assistant').join('\n')).not.toContain('Temporary turn before undo.');

  await engine.close();
  const reopened = await engine.shown(id);
  expect(reopened.map((turn) => turn.prompt)).toEqual([...prompts, 'Keep chatting after compaction.']);
  expect(reopened.at(-1)).toMatchObject({ answers: ['Continues after compaction.'] });
});

test('TaskOutput with timeout 0 and no task_id on a restored 2.10.2 session fails as a tool result', async ({ engine }) => {
  const { id } = await open(engine, corpus210);
  const { turn } = await continueTurn(engine, id, 'Call TaskOutput with timeout zero and omit task_id.', [
    call('TaskOutput', { timeout: 0 }, { invalid: true }),
    say('Reported.'),
  ]);
  expect(only(turn.tools, 'TaskOutput')).toMatchObject({ failed: true, output: expect.stringContaining('task_id is required when timeout is 0') });
});

withoutWaiting('a tool policy that disables WaitFor governs a restored 2.10.2 session that used it', async ({ engine }) => {
  const { id, restored } = await open(engine, corpus210);
  expect(restored.flatMap((turn) => turn.tools).map((tool) => tool.name)).toContain('WaitFor');
  const { turn } = await continueTurn(engine, id, 'Try calling WaitFor while policy disables it.', [call('WaitFor', { timeout: 5 }), say('Handled.')]);
  expect(only(turn.tools, 'WaitFor')).toMatchObject({ failed: true, output: expect.stringContaining('disabled by the active tool policy') });
});

test('ReadMediaFile on a restored 2.10.2 session reports a missing file as a failed call', async ({ engine }) => {
  const { id } = await open(engine, corpus210, { withMedia: false });
  const { turn } = await continueTurn(engine, id, 'Read pixel.png again.', [call('ReadMediaFile', { path: 'pixel.png', full_resolution: true }), say('Handled.')]);
  expect(only(turn.tools, 'ReadMediaFile')).toMatchObject({ failed: true, output: expect.stringMatching(/\S/) });
});

test('ReadMediaFile stays available to a restored 2.10.2 session while a new session reads media with Read', async ({ engine }) => {
  const { id } = await open(engine, corpus210);
  const legacy = await continueTurn(engine, id, 'Read pixel.png with the restored media tool.', [
    call('ReadMediaFile', { path: 'pixel.png', full_resolution: true }),
    say('Read.'),
  ]);
  expect(only(legacy.turn.tools, 'ReadMediaFile')).toMatchObject({ failed: false, images: 1 });

  const fresh = await continueTurn(engine, await engine.create(), 'Check your tools.', [say('Checked.')]);
  expect(fresh.requests[0]!.tools).toContain('Read');
  expect(fresh.requests[0]!.tools).not.toContain('ReadMediaFile');
});

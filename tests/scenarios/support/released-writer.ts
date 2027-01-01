import { randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { AFTER_UNDO_ANSWER, AFTER_UNDO_PROMPT, kimiCliEnv, kimiServiceStubs, startHttpFixture, RELEASED_ANSWER, RELEASED_PROMPT, RELEASED_WORKSPACE, RICH_FINAL_ANSWER, RICH_FIRST_PROMPT, solidPng, STEER_PROMPT, STEERED_ANSWER, TOOL_INTERACTIVE_APPROVAL_ANSWER, TOOL_INTERACTIVE_APPROVAL_PROMPT, TOOL_INTERACTIVE_FIRST_ANSWER, TOOL_INTERACTIVE_FIRST_PROMPT, TOOL_INTERACTIVE_LAST_ANSWER, TOOL_INTERACTIVE_LAST_PROMPT, TOOL_INTERACTIVE_MID_ANSWER, TOOL_INTERACTIVE_MID_PROMPT, TOOL_INTERACTIVE_PLAN_ANSWER, TOOL_INTERACTIVE_PLAN_PROMPT, sleep, TestProcess, TIMEOUTS, UNDONE_ANSWER, UNDONE_PROMPT, until, writeKimiConfig, type TestHome } from '@moonshot-ai/testkit/fixtures';
import { agent, askUserQuestion, batch, bash, call, edit, exitPlanMode, fakeModelConfig, glob, grep, held, httpError, read, say, skill, taskOutput, taskStop, todoList, updateGoal, write, writePlan, type FakeModel, type ModelRequest } from '@moonshot-ai/testkit/model';

import { contextOf, type ContextMessage, type RecordedTurn } from './released-corpus';

type RichStep = { readonly prompt: string; readonly exitCode: number } | { readonly compact: true };

export const RICH_STEPS: readonly RichStep[] = [
  { prompt: RICH_FIRST_PROMPT, exitCode: 0 },
  { compact: true },
  { prompt: 'Write a note, check the workspace, edit the note and track the work.', exitCode: 0 },
  { prompt: 'Try the provider again.', exitCode: 1 },
  { prompt: 'Ask a helper to summarise the note.', exitCode: 0 },
  { prompt: '/goal Review the note.', exitCode: 0 },
];

const SUBAGENT_PROMPT = 'Summarise notes.txt.';
const COMPACTION_INSTRUCTION = 'You are about to run out of context.';

const WEB_ADDRESS = /(http:\/\/[^/\s]+)\/#token=([\w-]+)/;

export interface CapturedSession {
  readonly workspaceKey: string;
  readonly id: string;
}

export function writerEnv(work: TestHome): { readonly TZ: string; readonly TMPDIR: string } {
  return { TZ: 'UTC', TMPDIR: join(work.root, 'tmp') };
}

async function onlyEntry(dir: string, matches: (name: string) => boolean): Promise<string> {
  const names = (await readdir(dir)).filter(matches);
  if (names.length !== 1) throw new Error(`Expected exactly one matching entry in ${dir}, found ${names.length}: ${names.join(', ')}`);
  return names[0]!;
}

function scriptRichSession(model: FakeModel): void {
  model.route('released-subagent', (request) => request.metadata?.agentRole === 'subagent' || request.firstUserText === SUBAGENT_PROMPT)
    .script(say('The note has one edited line.'));
  model.route('released-compaction', (request) => request.metadata?.stepReason === 'compact' || request.userTextsSinceReply.some((text) => text.includes(COMPACTION_INSTRUCTION)))
    .script(say('Summary: a.log was read.'));
  model.script(
    read('a.log'),
    say('Read the log.'),
    batch(write({ path: 'notes.txt', content: 'first line\n' }), bash('ls')),
    edit({ path: 'notes.txt', old_string: 'first line', new_string: 'edited line' }),
    todoList([{ title: 'Write the note', status: 'done' }, { title: 'Check the workspace', status: 'done' }]),
    say('The note is written and edited.'),
    httpError(401, { message: 'invalid test credentials' }),
    agent({ prompt: SUBAGENT_PROMPT, description: 'Summarise the note' }),
    say('The helper says the note has one edited line.'),
    batch(say('Reviewing the note.'), updateGoal('complete')),
    say(RICH_FINAL_ANSWER),
  );
}

async function runPrint(spec: string, entry: string, work: TestHome, workspace: string, args: readonly string[], exitCode: number, env?: Readonly<Record<string, string | undefined>>): Promise<void> {
  const cli = TestProcess.start({
    label: `${spec} ${args.join(' ')}`,
    command: { entry },
    args,
    cwd: workspace,
    env: kimiCliEnv(work, { ...writerEnv(work), ...env }),
    logDir: work.root,
    fetchStubs: kimiServiceStubs(),
  });
  const timer = setTimeout(() => void cli.forceKill(), TIMEOUTS.server);
  const exit = await cli.closed.finally(() => clearTimeout(timer));
  const blocked = await cli.networkViolations();
  if (blocked.length > 0) throw new Error(`${spec} tried to reach non-loopback addresses: ${blocked.join(', ')}`);
  if (exit.code !== exitCode) throw new Error(`${spec} exited with ${String(exit.code)} instead of ${exitCode}\n${cli.describe()}`);
}

export async function wireTypes(work: TestHome, session: CapturedSession): Promise<string[]> {
  const wire = await readFile(join(work.dataDir, 'sessions', session.workspaceKey, session.id, 'agents', 'main', 'wire.jsonl'), 'utf8');
  return wire.trimEnd().split('\n').map((line) => (JSON.parse(line) as { type: string }).type);
}

async function compactOnServer(spec: string, entry: string, work: TestHome, session: CapturedSession, env?: Readonly<Record<string, string | undefined>>): Promise<void> {
  await withWebServer(spec, entry, work, env, async ({ post }) => {
    await post(`/api/v1/sessions/${session.id}:compact`, {});
    await until('the writer completes the manual compaction', async () => (await wireTypes(work, session)).includes('full_compaction.complete'));
  });
}

function messageKey(message: ContextMessage): string {
  if (message.role === 'tool') return `tool ${message.callId ?? ''}`;
  if (message.calls !== undefined) return `${message.role} calls ${message.calls.map((call) => call.id).toSorted().join(' ')}`;
  return `${message.role} ${message.text}`;
}

export function firstSentForms(requests: readonly ModelRequest[]): ContextMessage[] {
  const firstSent = new Map<string, ContextMessage>();
  for (const request of requests) {
    for (const message of contextOf(request.view.messages)) if (!firstSent.has(messageKey(message))) firstSent.set(messageKey(message), message);
  }
  return contextOf(requests.at(-1)!.view.messages).map((message) => firstSent.get(messageKey(message))!);
}

export function describeStep(step: RichStep): string {
  return 'compact' in step
    ? '- `POST /api/v1/sessions/{id}:compact` on its own web server (`kimi web`), waiting until the compaction completed'
    : `- \`kimi -S {id} -p '${step.prompt}'\` (exit code ${step.exitCode})`;
}

interface ReleasedWriterOptions {
  readonly spec: string;
  readonly entry: string;
  readonly work: TestHome;
  readonly model: FakeModel;
  readonly env?: Readonly<Record<string, string | undefined>>;
}

async function prepareReleasedWriter(work: TestHome, model: FakeModel, workspace: string): Promise<void> {
  await model.listen();
  await writeKimiConfig(work.dataDir, fakeModelConfig(model, { type: 'openai' }));
  await mkdir(workspace, { recursive: true });
  await mkdir(writerEnv(work).TMPDIR);
}

export async function writeInteractiveSession({ spec, entry, work, model, env }: ReleasedWriterOptions): Promise<{ session: CapturedSession; workspace: string }> {
  const workspace = work.workspace;
  await prepareReleasedWriter(work, model, workspace);
  model.script(say(RELEASED_ANSWER));
  const id = await withWebServer(spec, entry, work, env, async (server) => {
    const session = await server.post<{ readonly id: string }>('/api/v1/sessions', { cwd: workspace, title: RELEASED_PROMPT });
    await runPrompt(spec, server, session.id, RELEASED_PROMPT);
    await server.post(`/api/v1/sessions/${session.id}/profile`, { title: RELEASED_PROMPT });
    return session.id;
  });
  model.verify();
  const workspaceKey = await onlyEntry(join(work.dataDir, 'sessions'), name => name.startsWith('wd_'));
  const state = JSON.parse(await readFile(join(work.dataDir, 'sessions', workspaceKey, id, 'state.json'), 'utf8')) as { title?: string; lastPrompt?: string };
  if (state.title !== RELEASED_PROMPT || state.lastPrompt !== RELEASED_PROMPT) throw new Error(`${spec} did not persist the session title and last prompt`);
  return { session: { workspaceKey, id }, workspace };
}

interface ReleaseServer {
  readonly get: <T>(path: string) => Promise<T>;
  readonly post: <T>(path: string, body: unknown) => Promise<T>;
  readonly put: <T>(path: string, body: unknown) => Promise<T>;
}

async function withWebServer<T>(spec: string, entry: string, work: TestHome, env: Readonly<Record<string, string | undefined>> | undefined, use: (server: ReleaseServer) => Promise<T>): Promise<T> {
  const server = TestProcess.start({
    label: `the web server of ${spec}`,
    command: { entry },
    args: ['web', '--no-open', '--port', '0'],
    cwd: work.workspace,
    env: kimiCliEnv(work, { ...writerEnv(work), NO_COLOR: '1', ...env }),
    logDir: work.root,
    fetchStubs: kimiServiceStubs(),
  });
  let result: T;
  try {
    const line = await server.waitForLine((text) => WEB_ADDRESS.test(text), { description: 'its address' });
    const [, origin, token] = WEB_ADDRESS.exec(line)!;
    const request = async <R>(method: string, path: string, body?: unknown): Promise<R> => {
      const response = await fetch(`${origin}${path}`, {
        method,
        headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const text = await response.text();
      const reply = JSON.parse(text) as { readonly code: number; readonly data: R };
      if (!response.ok || reply.code !== 0) throw new Error(`${spec} answered ${method} ${path} with ${response.status}: ${text}`);
      return reply.data;
    };
    result = await use({
      get: (path) => request('GET', path),
      post: (path, body) => request('POST', path, body),
      put: (path, body) => request('PUT', path, body),
    });
    await request('POST', '/api/v1/shutdown', {});
    await server.closed;
  } finally {
    await server.forceKill();
  }
  const blocked = await server.networkViolations();
  if (blocked.length > 0) throw new Error(`${spec} tried to reach non-loopback addresses: ${blocked.join(', ')}`);
  return result;
}

export async function writeToolSession({ spec, entry, work, model, env }: ReleasedWriterOptions): Promise<{ session: CapturedSession; workspace: string }> {
  const workspace = work.workspace;
  await prepareReleasedWriter(work, model, workspace);
  const config = fakeModelConfig(model, { type: 'openai', capabilities: ['tool_use', 'image_in'] });
  await writeKimiConfig(work.dataDir, config);
  await writeFile(join(workspace, 'square.png'), solidPng(1200, 900, [30, 30, 200, 255]));
  model.script(call('TodoList', {}, { rawArguments: '' }), call('ReadMediaFile', { path: 'square.png' }), say(RELEASED_ANSWER));
  let written: CapturedSession | undefined;
  const stateOf = async (session: CapturedSession): Promise<{ title?: string; lastPrompt?: string; lastTurnReason?: string }> =>
    JSON.parse(await readFile(join(work.dataDir, 'sessions', session.workspaceKey, session.id, 'state.json'), 'utf8')) as { title?: string; lastPrompt?: string; lastTurnReason?: string };
  await withWebServer(spec, entry, work, env, async ({ post }) => {
    const { id } = await post<{ readonly id: string }>('/api/v1/sessions', { metadata: { cwd: workspace } });
    await post(`/api/v1/sessions/${id}/prompts`, { content: [{ type: 'text', text: RELEASED_PROMPT }], model: config.defaultModel });
    const session = { workspaceKey: await onlyEntry(join(work.dataDir, 'sessions'), (name) => name.startsWith('wd_')), id };
    await until(`${spec} completes the turn`, async () => (await stateOf(session)).lastTurnReason !== undefined);
    await post(`/api/v1/sessions/${id}/profile`, { title: RELEASED_PROMPT });
    written = session;
  });
  if (written === undefined) throw new Error(`${spec} wrote no session`);
  model.verify();
  const state = await stateOf(written);
  if (state.lastTurnReason !== 'completed') throw new Error(`${spec} ended the turn with ${String(state.lastTurnReason)}`);
  if (state.title !== RELEASED_PROMPT || state.lastPrompt !== RELEASED_PROMPT) throw new Error(`${spec} did not persist the session title and last prompt`);
  return { session: written, workspace };
}

export async function writeUndoAndSteerSession({ spec, entry, work, model, env }: ReleasedWriterOptions): Promise<{ session: CapturedSession; workspace: string }> {
  const workspace = work.workspace;
  await prepareReleasedWriter(work, model, workspace);
  const { defaultModel } = fakeModelConfig(model, { type: 'openai' });
  model.script(say(RELEASED_ANSWER), say(UNDONE_ANSWER), held('half', say(AFTER_UNDO_ANSWER), 1), say(STEERED_ANSWER));
  let written: CapturedSession | undefined;
  await withWebServer(spec, entry, work, env, async ({ post }) => {
    const { id } = await post<{ readonly id: string }>('/api/v1/sessions', { metadata: { cwd: workspace } });
    const send = async (text: string): Promise<string> =>
      (await post<{ readonly prompt_id: string }>(`/api/v1/sessions/${id}/prompts`, { content: [{ type: 'text', text }], model: defaultModel })).prompt_id;
    const ended = async (count: number): Promise<void> => {
      const session = { workspaceKey: await onlyEntry(join(work.dataDir, 'sessions'), (name) => name.startsWith('wd_')), id };
      await until(`${spec} ends turn ${count}`, async () => (await wireTypes(work, session)).filter((type) => type === 'turn.ended').length === count);
      written = session;
    };
    await send(RELEASED_PROMPT);
    await ended(1);
    await send(UNDONE_PROMPT);
    await ended(2);
    await post(`/api/v1/sessions/${id}:undo`, { count: 1 });
    await send(AFTER_UNDO_PROMPT);
    await model.hold('half').reached();
    await post(`/api/v1/sessions/${id}/prompts:steer`, { prompt_ids: [await send(STEER_PROMPT)] });
    model.hold('half').release();
    await ended(3);
    await post(`/api/v1/sessions/${id}/profile`, { title: RELEASED_PROMPT });
  });
  if (written === undefined) throw new Error(`${spec} wrote no session`);
  model.verify();
  const types = await wireTypes(work, written);
  if (!types.includes('context.undo') || !types.includes('turn.steer')) throw new Error(`${spec} did not record the undo and the steer: ${types.join(', ')}`);
  return { session: written, workspace };
}

function lastBashTaskId(request: ModelRequest): string {
  const texts = request.texts('tool').toReversed();
  for (const text of texts) {
    const match = /task_id:\s*(bash-[a-z0-9]+)/i.exec(text) ?? /\b(bash-[a-z0-9]{6,})\b/.exec(text);
    if (match !== null) return match[1]!;
  }
  throw new Error('Could not find any Bash task id in tool results of this request');
}

function lastCronId(request: ModelRequest): string {
  for (const text of request.texts('tool').toReversed()) {
    const match = /^id:\s*([a-zA-Z0-9_-]+)/m.exec(text);
    if (match !== null) return match[1]!;
  }
  throw new Error('Could not find a cron job id in tool results of this request');
}

interface PendingInteraction {
  readonly interaction_id: string;
  readonly kind: string;
  readonly request: { readonly questions?: readonly { readonly id: string; readonly options: readonly { readonly id: string }[] }[] };
}

function answerTo({ kind, request }: PendingInteraction): unknown {
  if (kind === 'approval') return { kind: 'approval', decision: 'approved' };
  return { kind: 'question', answers: Object.fromEntries(request.questions!.map((question) => [question.id, { kind: 'single', option_id: question.options[0]!.id }])) };
}

async function runPrompt(spec: string, server: ReleaseServer, sessionId: string, text: string, permissionMode?: string): Promise<void> {
  const session = `/api/v1/sessions/${sessionId}`;
  await server.put(`${session}/prompts/prompt_${randomUUID()}`, { content: [{ type: 'text', text }], ...(permissionMode === undefined ? {} : { permission_mode: permissionMode }) });
  const deadline = Date.now() + TIMEOUTS.server * 2;
  while (Date.now() < deadline) {
    const { items } = await server.get<{ readonly items: readonly PendingInteraction[] }>(`${session}/interactions`);
    for (const pending of items) await server.post(`${session}/interactions/${pending.interaction_id}`, answerTo(pending));
    const state = await server.get<{ readonly activity: string; readonly pending_interaction: string; readonly last_turn_outcome?: string }>(session);
    const queue = await server.get<{ readonly active: unknown; readonly queued: readonly unknown[] }>(`${session}/prompts`);
    if (state.activity === 'idle' && state.pending_interaction === 'none' && queue.active === null && queue.queued.length === 0) {
      if (state.last_turn_outcome !== 'completed') throw new Error(`${spec} ended the turn for '${text}' with ${String(state.last_turn_outcome)}`);
      return;
    }
    await sleep(50);
  }
  throw new Error(`${spec} did not finish the turn for '${text}'`);
}

export async function writeToolInteractiveSession({ spec, entry, work, model, env }: ReleasedWriterOptions): Promise<{ session: CapturedSession; workspace: string }> {
  const workspace = join(work.root, RELEASED_WORKSPACE);
  await prepareReleasedWriter(work, model, workspace);
  await writeKimiConfig(work.dataDir, {
    ...fakeModelConfig(model, { type: 'openai', capabilities: ['tool_use', 'image_in'] }),
    defaultPermissionMode: 'yolo',
  });
  await writeFile(join(workspace, 'pixel.png'), solidPng(1, 1, [30, 30, 200, 255]));
  const skillDir = join(workspace, '.agents', 'skills', 'compat-skill');
  await mkdir(skillDir, { recursive: true });
  await writeFile(join(skillDir, 'SKILL.md'), '---\nname: compat-skill\ndescription: Compatibility smoke skill.\n---\n\nCompatibility skill body.\n');

  const localHttp = await startHttpFixture((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end('<html><body><article><h1>Compat Fixture Page</h1><p>Local loopback document body.</p></article></body></html>');
  });
  const localUrl = `${localHttp.origin}/doc`;

  const subagentPrompt = 'Summarise notes.txt.';
  model.lane('main').unscripted({ reply: say('Background notification handled.') });
  model.route('compat-subagent', (request) => request.firstUserText === subagentPrompt || request.firstUserText.includes(subagentPrompt)).script(say('Subagent summary of notes.')).unscripted({ reply: say('Subagent fallback summary.') });

  let id: string;
  try {
    id = await withWebServer(spec, entry, work, { KIMI_CODE_EXPERIMENTAL_WAIT_FOR: '1', ...env }, async (server) => {
      const session = await server.post<{ readonly id: string }>('/api/v1/sessions', { cwd: workspace, title: TOOL_INTERACTIVE_FIRST_PROMPT });
      const profile = `/api/v1/sessions/${session.id}/profile`;

      model.script(
        call('Bash', { command: 'sleep 30', run_in_background: true, disable_timeout: true, description: 'long task to stop' }),
        (request: ModelRequest) => taskStop(lastBashTaskId(request)),
        call('Bash', { command: 'printf "legacy-task-payload-4242\\n"', run_in_background: true, disable_timeout: true, description: 'release smoke task' }),
        (request: ModelRequest) => call('WaitFor', { timeout: 30, task_id: lastBashTaskId(request) }),
        (request: ModelRequest) => taskOutput(lastBashTaskId(request)),
        call('TaskList', {}),
        say(TOOL_INTERACTIVE_FIRST_ANSWER),
      );
      await runPrompt(spec, server, session.id, TOOL_INTERACTIVE_FIRST_PROMPT);

      model.script(
        bash({ command: 'echo approved-in-manual', timeout: 30 }),
        say(TOOL_INTERACTIVE_APPROVAL_ANSWER),
      );
      await runPrompt(spec, server, session.id, TOOL_INTERACTIVE_APPROVAL_PROMPT, 'manual');

      model.script(
        write({ path: 'notes.txt', content: 'alpha line\nbeta line\n' }),
        read('notes.txt'),
        edit({ path: 'notes.txt', old_string: 'alpha line', new_string: 'edited alpha' }),
        grep('beta'),
        glob('*.txt'),
        todoList([{ title: 'Update notes', status: 'done' }, { title: 'Verify workspace', status: 'in_progress' }]),
        skill('compat-skill'),
        call('CronCreate', { cron: '0 9 * * *', prompt: 'compat cron check', recurring: true }),
        (request: ModelRequest) => call('CronDelete', { id: lastCronId(request) }),
        say(TOOL_INTERACTIVE_MID_ANSWER),
      );
      await runPrompt(spec, server, session.id, TOOL_INTERACTIVE_MID_PROMPT);

      await server.post(profile, { agent_config: { plan_mode: true } });
      model.script(
        writePlan('Inspect notes.txt and report the findings.'),
        exitPlanMode(),
        say(TOOL_INTERACTIVE_PLAN_ANSWER),
      );
      await runPrompt(spec, server, session.id, TOOL_INTERACTIVE_PLAN_PROMPT);
      await server.post(profile, { agent_config: { plan_mode: false, permission_mode: 'yolo' } });

      model.script(
        call('ReadMediaFile', { path: 'pixel.png', full_resolution: true }),
        call('Bash', { command: 'ls', timeout: 45, disable_timeout: false }),
        call('FetchURL', { url: localUrl }),
        agent({ prompt: subagentPrompt, description: 'Summarise notes' }),
        askUserQuestion({ questions: [{ question: 'Which colour label?', header: 'label', options: [{ label: 'Blue' }, { label: 'Green' }] }] }),
        call('GetGoal', {}),
        say(TOOL_INTERACTIVE_LAST_ANSWER),
      );
      await runPrompt(spec, server, session.id, TOOL_INTERACTIVE_LAST_PROMPT);

      await server.post(profile, { title: TOOL_INTERACTIVE_FIRST_PROMPT });
      return session.id;
    });
  } finally {
    await localHttp.close();
  }
  model.verify();

  const sessions = join(work.dataDir, 'sessions');
  const workspaceKey = await onlyEntry(sessions, (name) => name.startsWith('wd_'));
  const sessionDir = await onlyEntry(join(sessions, workspaceKey), (name) => name.startsWith('session_'));
  if (sessionDir !== id) throw new Error(`${spec} wrote session ${sessionDir} instead of ${id}`);
  return { session: { workspaceKey, id }, workspace };
}

export async function writeRichSession({ spec, entry, work, model, env }: ReleasedWriterOptions): Promise<{ session: CapturedSession; workspace: string }> {
  const workspace = join(work.root, RELEASED_WORKSPACE);
  await prepareReleasedWriter(work, model, workspace);
  scriptRichSession(model);
  await writeFile(join(workspace, 'a.log'), `${Array.from({ length: 20 }, (_, index) => `line ${index}`).join('\n')}\n`);

  const sessions = join(work.dataDir, 'sessions');
  let session: CapturedSession | undefined;
  for (const step of RICH_STEPS) {
    if ('compact' in step) {
      if (session === undefined) throw new Error('The rich recipe compacts before any session exists');
      await compactOnServer(spec, entry, work, session, env);
      continue;
    }
    await runPrint(spec, entry, work, workspace, [...(session === undefined ? [] : ['-S', session.id]), '-p', step.prompt], step.exitCode, env);
    if (session === undefined) {
      const workspaceKey = await onlyEntry(sessions, (name) => name.startsWith(`wd_${RELEASED_WORKSPACE}_`));
      session = { workspaceKey, id: await onlyEntry(join(sessions, workspaceKey), (name) => name.startsWith('session_')) };
    }
  }
  if (session === undefined) throw new Error(`${spec} did not write a session`);
  model.verify();
  if (model.requests('released-subagent').length !== 1) throw new Error(`${spec} sent ${model.requests('released-subagent').length} subagent requests instead of one`);
  const applied = (await wireTypes(work, session)).filter((type) => type === 'context.apply_compaction').length;
  if (applied !== 1) throw new Error(`${spec} applied ${applied} compactions instead of one`);

  return { session, workspace };
}

export async function writerTurns(spec: string, entry: string, work: TestHome, session: Pick<CapturedSession, 'id'>, env?: Readonly<Record<string, string | undefined>>): Promise<readonly RecordedTurn[]> {
  return withWebServer(spec, entry, work, env, async ({ get }) => {
    const { turns, has_more: more } = await get<{ readonly turns: readonly RecordedTurn[]; readonly has_more: boolean }>(`/api/v1/sessions/${session.id}/agents/main/turns?page_size=200`);
    if (more) throw new Error(`${spec} returned more than one page of turns`);
    return turns;
  });
}

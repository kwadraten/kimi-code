import { existsSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

import {
  createKimiHarness,
  type ContextMessage,
  type CreateSessionOptions,
  type Event,
  type KimiHarness,
  type KimiHarnessOptions,
  type Session,
} from '@moonshot-ai/kimi-code-sdk';
import {
  kimiCliCommand,
  kimiCliEnv,
  kimiServiceStubs,
  mergeKimiConfig,
  TestProcess,
  TIMEOUTS,
  until,
  waitForEvent,
  writeKimiConfig,
  writeMcpConfig,
  type KimiConfig,
  type McpServerEntry,
  type TestHome,
} from '@moonshot-ai/testkit/fixtures';
import { fakeModelConfig, type FakeModel, type FakeModelOptions, type FakeProviderOptions } from '@moonshot-ai/testkit/model';
import { homeFixtures, modelFixtures, type FixtureDefinition, type HomeFixtures, type ModelFixtures } from '@moonshot-ai/testkit/vitest';
import { onTestFinished, vi } from 'vitest';

const IDENTITY = { productName: 'testkit', version: '0.0.0-test', platform: 'testkit' } as const;
const BASE_CONFIG: KimiConfig = {
  defaultPermissionMode: 'yolo',
  promptPrediction: { enabled: false },
  extra: { model_catalog: { refresh_on_start: false, refresh_interval_ms: 0 } },
};

export interface EngineOptions {
  readonly provider?: FakeProviderOptions;
  readonly config?: KimiConfig;
  readonly mcpServers?: Readonly<Record<string, McpServerEntry>>;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly uiCapabilities?: KimiHarnessOptions['uiCapabilities'];
}

export interface ShownTool {
  readonly id: string;
  readonly name: string;
  readonly input: Readonly<Record<string, unknown>>;
  readonly output: string | undefined;
  readonly failed: boolean;
  readonly images: number;
}

export interface ShownTurn {
  readonly prompt: string;
  readonly reasoning: readonly string[];
  readonly answers: readonly string[];
  readonly tools: readonly ShownTool[];
}

type TurnEnded = Extract<Event, { readonly type: 'turn.ended' }>;
type StepCompleted = Extract<Event, { readonly type: 'turn.step.completed' }>;

export interface RanTurn {
  readonly reason: TurnEnded['reason'];
  readonly usage: readonly StepCompleted['usage'][];
}

export class EngineHost {
  private harness: KimiHarness | undefined;
  private readonly sessions = new Map<string, Session>();

  constructor(readonly home: TestHome, readonly model: FakeModel, private readonly options: EngineOptions = {}) {}

  async configure(config: KimiConfig = {}): Promise<void> {
    await this.model.listen();
    const layers = [fakeModelConfig(this.model, this.options.provider), this.options.config ?? {}, config];
    await writeKimiConfig(this.home.dataDir, layers.reduce((merged, next) => mergeKimiConfig(merged, next), BASE_CONFIG));
    if (this.options.mcpServers !== undefined) await writeMcpConfig(join(this.home.dataDir, 'mcp.json'), this.options.mcpServers);
  }

  get sdk(): KimiHarness {
    if (this.harness === undefined) {
      for (const [name, value] of Object.entries(this.options.env ?? {})) vi.stubEnv(name, value);
      this.harness = createKimiHarness({ homeDir: this.home.dataDir, identity: IDENTITY, uiCapabilities: this.options.uiCapabilities });
    }
    return this.harness;
  }

  async create(options: Partial<CreateSessionOptions> = {}): Promise<string> {
    const session = await this.sdk.createSession({ workDir: this.home.workspace, ...options });
    this.sessions.set(session.id, session);
    return session.id;
  }

  async session(id: string): Promise<Session> {
    const open = this.sessions.get(id);
    if (open !== undefined) return open;
    const session = await this.sdk.resumeSession({ id });
    this.sessions.set(id, session);
    return session;
  }

  async run(id: string, text: string, { turns = 1 }: { readonly turns?: number } = {}): Promise<RanTurn> {
    const session = await this.session(id);
    const usage: StepCompleted['usage'][] = [];
    let ended = 0;
    return waitForEvent<RanTurn>((settle, fail) => {
      const unsubscribe = session.onEvent((event) => {
        if (event.agentId !== 'main') return;
        if (event.type === 'turn.step.completed') usage.push(event.usage);
        if (event.type === 'turn.ended' && (ended += 1) === turns) settle({ reason: event.reason, usage });
      });
      session.prompt(text).catch(fail);
      return unsubscribe;
    }, { timeoutMs: TIMEOUTS.server, describe: () => `${turns} turn(s) in ${id} to end after ${JSON.stringify(text)}; ${ended} ended` });
  }

  async compact(id: string): Promise<'completed' | 'failed'> {
    const session = await this.session(id);
    return waitForEvent<'completed' | 'failed'>((settle, fail) => {
      const unsubscribe = session.onEvent((event) => {
        if (event.agentId !== 'main') return;
        if (event.type === 'compaction.completed') settle('completed');
        if (event.type === 'error' && event.code === 'compaction.failed') settle('failed');
      });
      session.compact().catch(fail);
      return unsubscribe;
    }, { timeoutMs: TIMEOUTS.server, describe: () => `the compaction of ${id} to finish` });
  }

  async history(id: string): Promise<readonly ContextMessage[]> {
    return (await (await this.session(id)).getContext()).history;
  }

  async shown(id: string): Promise<readonly ShownTurn[]> {
    const session = await this.session(id);
    const replay = session.getResumeState()?.agents['main']?.replay ?? [];
    return shownTurns(replay.flatMap((record) => (record.type === 'message' ? [record.message] : [])));
  }

  async close(): Promise<void> {
    const harness = this.harness;
    this.harness = undefined;
    this.sessions.clear();
    await harness?.close();
  }
}

export function startKimi(home: TestHome, args: readonly string[], cwd = home.workspace, env: Readonly<Record<string, string | undefined>> = {}): TestProcess {
  const cli = TestProcess.start({
    label: `kimi ${args.join(' ')}`,
    command: kimiCliCommand(),
    args,
    cwd,
    env: kimiCliEnv(home, env),
    logDir: home.root,
    fetchStubs: kimiServiceStubs(),
  });
  onTestFinished(async () => {
    await cli.forceKill();
  });
  return cli;
}

interface WireRecord {
  readonly type: string;
  readonly protocol_version?: string;
  readonly turnId?: number;
  readonly event?: { readonly type?: string; readonly turnId?: string };
}

export async function wireOf(home: TestHome, sessionId: string): Promise<readonly WireRecord[]> {
  const sessions = join(home.dataDir, 'sessions');
  for (const project of await readdir(sessions)) {
    const wire = join(sessions, project, sessionId, 'agents', 'main', 'wire.jsonl');
    if (existsSync(wire)) return (await readFile(wire, 'utf8')).trimEnd().split('\n').map((line) => JSON.parse(line) as WireRecord);
  }
  throw new Error(`No session ${sessionId} under ${sessions}`);
}

export async function untilStepIsOnDisk(home: TestHome, sessionId: string, step: number): Promise<void> {
  await until(`step ${step} of the last turn in ${sessionId} to be on disk`, async () => {
    const records = await wireOf(home, sessionId);
    const turnId = records.findLast((record) => record.type === 'turn.prompt')?.turnId;
    return records.filter(({ type, event }) => type === 'context.append_loop_event' && event?.type === 'step.begin' && event.turnId === String(turnId)).length === step;
  }, { timeoutMs: TIMEOUTS.server });
}

function textOf(message: ContextMessage): string {
  return message.content.map((part) => (part.type === 'text' ? part.text : '')).join('');
}

export function shownTurns(messages: readonly ContextMessage[]): readonly ShownTurn[] {
  const turns: { prompt: string; reasoning: string[]; answers: string[]; tools: ShownTool[] }[] = [];
  for (const message of messages) {
    if (message.role === 'user') {
      if (message.origin === undefined || message.origin.kind === 'user') turns.push({ prompt: textOf(message), reasoning: [], answers: [], tools: [] });
      continue;
    }
    const turn = turns.at(-1);
    if (turn === undefined) continue;
    if (message.role === 'assistant') {
      const text = textOf(message);
      if (text !== '') turn.answers.push(text);
      turn.reasoning.push(...message.content.flatMap((part) => (part.type === 'think' && part.think !== '' ? [part.think] : [])));
      for (const call of message.toolCalls) {
        turn.tools.push({ id: call.id, name: call.name, input: JSON.parse(call.arguments ?? '{}') as Record<string, unknown>, output: undefined, failed: false, images: 0 });
      }
    }
    if (message.role === 'tool') {
      const tools = turns.findLast(({ tools: calls }) => calls.some(({ id }) => id === message.toolCallId))?.tools ?? [];
      const index = tools.findIndex(({ id }) => id === message.toolCallId);
      const tool = tools[index];
      if (tool === undefined) continue;
      tools[index] = {
        ...tool,
        output: textOf(message),
        failed: message.isError === true,
        images: message.content.filter((part) => part.type === 'image_url').length,
      };
    }
  }
  return turns;
}

export interface EngineFixtures extends HomeFixtures, ModelFixtures {
  engine: EngineHost;
}

export interface EngineFixtureOptions extends EngineOptions {
  readonly modelOptions?: FakeModelOptions;
}

export interface EngineFixtureDefinitions extends ReturnType<typeof homeFixtures>, ReturnType<typeof modelFixtures> {
  readonly engine: FixtureDefinition<HomeFixtures & ModelFixtures, EngineHost>;
}

export function engineFixtures({ modelOptions, ...options }: EngineFixtureOptions = {}): EngineFixtureDefinitions {
  return {
    ...homeFixtures(),
    ...modelFixtures(modelOptions),
    engine: async ({ testHome, model }, use) => {
      const engine = new EngineHost(testHome, model, options);
      await engine.configure();
      try {
        await use(engine);
      } finally {
        await engine.close();
      }
    },
  };
}

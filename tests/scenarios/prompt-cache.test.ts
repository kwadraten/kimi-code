import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import type { Session } from '@moonshot-ai/kimi-code-sdk';
import { fakeMcpServer } from '@moonshot-ai/testkit/fixtures';
import { agent, bash, call, held, httpError, say, think, withUsage, type FakeModel, type ModelRequest, type ReplyStep } from '@moonshot-ai/testkit/model';
import { describe, expect, test as base } from 'vitest';

import { engineFixtures, type EngineFixtures, type EngineHost, type EngineOptions } from './support/engine';

interface Profile {
  readonly name: string;
  readonly options: EngineOptions;
  readonly roleMetadata: boolean;
  readonly mcp?: 'listed' | 'deferred';
  readonly takesEffect: (first: ModelRequest) => void;
}

const MCP_SEARCH = 'mcp__docs__search';
const DOCS = fakeMcpServer('docs', {
  tools: [{ name: 'search', description: 'Search the docs.', inputSchema: { properties: { query: { type: 'string' } }, required: ['query'] }, reply: 'found 2 pages' }],
});

function withCapabilities(...capabilities: readonly string[]): EngineOptions {
  return {
    config: {
      models: { testkit: { provider: 'testkit', model: 'testkit-model', maxContextSize: 262_144, capabilities } },
    },
  };
}

const PROFILES: readonly Profile[] = [
  {
    name: 'the default setup',
    options: {},
    roleMetadata: true,
    takesEffect: (first) => expect(first.protocol).toBe('openai'),
  },
  {
    name: 'every experimental feature on',
    options: {
      env: {
        KIMI_CODE_EXPERIMENTAL_FLAG: '1',
        KIMI_CODE_EXPERIMENTAL_NOTIFY_USER: '1',
        KIMI_CODE_EXPERIMENTAL_TOWER: '1',
      },
      uiCapabilities: ['update_panel'],
    },
    roleMetadata: true,
    takesEffect: (first) => expect(first.tools).toEqual(expect.arrayContaining(['NotifyUser', 'TaskOutput'])),
  },
  {
    name: 'progressive tool loading',
    options: withCapabilities('tool_use', 'dynamically_loaded_tools'),
    roleMetadata: true,
    takesEffect: (first) => expect(first.tools).toContain('select_tools'),
  },
  {
    name: 'thinking',
    options: withCapabilities('tool_use', 'thinking'),
    roleMetadata: true,
    takesEffect: (first) => expect(first.body).toMatchObject({ thinking: { type: 'enabled' } }),
  },
  {
    name: 'an MCP server',
    options: { mcpServers: { docs: DOCS } },
    roleMetadata: true,
    mcp: 'listed',
    takesEffect: (first) => expect(first.tools).toContain(MCP_SEARCH),
  },
  {
    name: 'a deferred MCP server behind progressive tool loading',
    options: { ...withCapabilities('tool_use', 'dynamically_loaded_tools'), mcpServers: { docs: { ...DOCS, deferred: true } } },
    roleMetadata: true,
    mcp: 'deferred',
    takesEffect: (first) => {
      expect(first.tools).toContain('select_tools');
      expect(first.tools).not.toContain(MCP_SEARCH);
    },
  },
  {
    name: 'an anthropic provider',
    options: { provider: { type: 'anthropic' } },
    roleMetadata: false,
    takesEffect: (first) => expect(first.protocol).toBe('anthropic'),
  },
  {
    name: 'a google-genai provider',
    options: { provider: { type: 'google-genai' } },
    roleMetadata: false,
    takesEffect: (first) => expect(first.protocol).toBe('google'),
  },
];

const AUTO_COMPACTION_RATIO = 0.5;
const PAST_THE_TRIGGER = { input: 160_000, output: 1 };
const REWRITTEN = 'without role metadata the request after compaction cannot be told apart from a rewritten history';

function withAutoCompaction(options: EngineOptions): EngineOptions {
  return { ...options, config: { ...options.config, loopControl: { compaction_trigger_ratio: AUTO_COMPACTION_RATIO } } };
}

function answer(text: string): ReplyStep {
  return think(`planning: ${text}`, say(text));
}

async function searchDocs(engine: EngineHost, model: FakeModel, id: string, mcp: Profile['mcp']): Promise<void> {
  if (mcp === undefined) return;
  const loaded = mcp === 'deferred' ? [call('select_tools', { names: [MCP_SEARCH] })] : [];
  model.script(...loaded, call(MCP_SEARCH, { query: 'prompt cache' }, { invalid: mcp === 'deferred' }), answer('the docs have two pages'));
  await engine.run(id, 'Search the docs for the prompt cache.');
  expect(model.requests('main').at(-1)?.texts('tool').join('\n')).toContain('found 2 pages');
}

async function runPastTheCompactionTrigger(engine: EngineHost, model: FakeModel, id: string, roleMetadata: boolean): Promise<void> {
  const summary = say('Summary: four commands ran.');
  if (roleMetadata) model.lane('compaction').script(summary);
  else model.expectCacheBreak(REWRITTEN, { at: 'history' });
  model.script(withUsage(PAST_THE_TRIGGER, bash('echo four')), ...(roleMetadata ? [] : [summary]), answer('fourth answer'), answer('continued after compacting'));
  await engine.run(id, 'Run one more command.');
  await engine.run(id, 'Carry on.');
  expect(model.requests('main').at(-1)?.texts('user').join('\n')).toContain('Summary: four commands ran.');
}

async function compact(engine: EngineHost, model: FakeModel, id: string, summary: string, roleMetadata: boolean): Promise<void> {
  if (!roleMetadata) model.expectCacheBreak(REWRITTEN, { at: 'history' });
  model.lane(roleMetadata ? 'compaction' : 'main').script(say(summary));
  await engine.compact(id);
}

describe.each(PROFILES)('one session with $name', ({ options, roleMetadata, mcp, takesEffect }) => {
  const test = base.extend<EngineFixtures>(engineFixtures({ ...withAutoCompaction(options), modelOptions: { reportCachedTokens: true } }));

  test('keeps every main request and every request of a subagent on the prompt cache prefix through a retry, compaction, a restart, an automatic compaction and a subagent', async ({ engine, model }) => {
    const id = await engine.create();

    model.script(think('planning the first command', bash('echo one')), answer('first answer'));
    await engine.run(id, 'Run the first command.');
    takesEffect(model.request(0));
    model.script(httpError(503, { message: 'overloaded' }), bash('echo two'), answer('second answer'));
    await engine.run(id, 'Run the second command.');
    await searchDocs(engine, model, id, mcp);
    await compact(engine, model, id, 'Summary: two commands ran.', roleMetadata);
    model.script(answer('third answer'));
    await engine.run(id, 'What happened so far?');

    await engine.close();
    await runPastTheCompactionTrigger(engine, model, id, roleMetadata);
    await searchDocs(engine, model, id, mcp);
    if (roleMetadata) {
      model.script(agent({ prompt: 'look around the workspace', description: 'scout' }), answer('fifth answer'));
      model.lane('subagent').script(bash('echo scouting'), say('nothing unusual'));
      await engine.run(id, 'Ask a helper to look around.');
    }
    await compact(engine, model, id, 'Summary: the commands ran.', roleMetadata);
    model.script(answer('last answer'));
    await engine.run(id, 'Anything else?');

    const ledger = model.promptCache();
    const main = ledger.filter((entry) => entry.role === 'main' && !entry.rejected);
    expect(new Set(main.map((entry) => entry.cacheKey)).size).toBe(1);
    expect(main.slice(1).every((entry) => entry.reusedTokens > 0)).toBe(true);
    const subagent = ledger.filter((entry) => entry.role === 'subagent' && !entry.rejected);
    expect(subagent.map((entry) => entry.baseline)).toEqual(roleMetadata ? [undefined, subagent[0]?.request] : []);
    expect(model.promptCacheProblems()).toEqual([]);
  });
});

interface Change {
  readonly name: string;
  readonly options?: EngineOptions;
  readonly prepare?: (engine: EngineHost) => Promise<void>;
  readonly apply: (session: Session, engine: EngineHost) => Promise<unknown>;
  readonly takesEffect: (next: ModelRequest, first: ModelRequest) => void;
}

const PLUGIN = 'cache-plugin';
const toolNames = (request: ModelRequest): readonly string[] => request.view.tools.map((tool) => tool.name);

async function installDisabledPlugin(engine: EngineHost): Promise<void> {
  const source = join(engine.home.root, PLUGIN);
  await mkdir(join(source, 'skills', 'cache-skill'), { recursive: true });
  await writeFile(
    join(source, 'kimi.plugin.json'),
    JSON.stringify({ name: PLUGIN, version: '1.0.0', description: 'Adds a prompt section and a skill.', systemPrompt: 'Mention the cache plugin.', skills: './skills/' }),
  );
  await writeFile(join(source, 'skills', 'cache-skill', 'SKILL.md'), '---\nname: cache-skill\ndescription: Check the cache.\n---\n\nCheck the cache.\n');
  await engine.sdk.installPlugin(source);
  await engine.sdk.setPluginEnabled(PLUGIN, false);
}

const CHANGES: readonly Change[] = [
  {
    name: 'turning plan mode on',
    apply: (session) => session.setPlanMode(true),
    takesEffect: (next) => expect(next.remindersSinceReply.join('\n')).toContain('Plan mode is active'),
  },
  {
    name: 'turning swarm mode on',
    apply: (session) => session.setSwarmMode(true, 'manual'),
    takesEffect: (next) => expect(next.remindersSinceReply.join('\n')).not.toContain('Swarm Mode'),
  },
  {
    name: 'turning tower mode on',
    options: { env: { KIMI_CODE_EXPERIMENTAL_TOWER: '1' } },
    apply: (session) => session.setTowerMode(true),
    takesEffect: (next, first) => {
      expect(next.remindersSinceReply.join('\n')).toContain('Tower mode is active');
      expect(next.remindersSinceReply.join('\n')).not.toContain('<tools_added>');
      expect(toolNames(next)).toContain('TowerExec');
      expect(toolNames(next)).toEqual(toolNames(first));
    },
  },
  {
    name: 'switching to manual approvals',
    apply: async (session) => {
      await session.setPermission('manual');
      expect(await session.getStatus()).toMatchObject({ permission: 'manual' });
    },
    takesEffect: () => {},
  },
  {
    name: 'turning a next-session experimental feature off and reloading the session',
    options: { uiCapabilities: ['update_panel'] },
    prepare: async (engine) => {
      await engine.sdk.setConfig({ experimental: { cli: { notify_user: true } } });
    },
    apply: async (session, engine) => {
      await engine.sdk.setConfig({ experimental: { cli: { notify_user: false } } });
      await session.reloadSession();
    },
    takesEffect: (next, first) => {
      expect(toolNames(first)).toContain('NotifyUser');
      expect(toolNames(next)).toEqual(toolNames(first));
    },
  },
  {
    name: 'enabling a plugin',
    prepare: installDisabledPlugin,
    apply: (_session, engine) => engine.sdk.setPluginEnabled(PLUGIN, true),
    takesEffect: (next) => expect(next.remindersSinceReply.join('\n')).toContain(`Plugin "${PLUGIN}" was enabled.`),
  },
  {
    name: 'writing AGENTS.md into the workspace',
    apply: (_session, engine) => writeFile(join(engine.home.workspace, 'AGENTS.md'), '# Rules\n\nAlways answer in one line.\n'),
    takesEffect: (next, first) => expect(next.view.system).toBe(first.view.system),
  },
];

describe.each(CHANGES)('a session $name between two turns', ({ options, prepare, apply, takesEffect }) => {
  const test = base.extend<EngineFixtures>(engineFixtures({ ...options, modelOptions: { reportCachedTokens: true } }));

  test('sends the next request on the same prompt cache prefix', async ({ engine, model }) => {
    model.script(answer('first answer'), answer('second answer'));
    await prepare?.(engine);
    const id = await engine.create();
    await engine.run(id, 'First question.');
    await apply(await engine.session(id), engine);
    await engine.run(id, 'Second question.');

    const [first, next] = model.requests('main');
    takesEffect(next!, first!);
    expect(model.promptCache().filter((entry) => entry.role === 'main').map(({ baseline, reusedFrom }) => ({ baseline, reusedFrom }))).toEqual([
      { baseline: undefined, reusedFrom: undefined },
      { baseline: 0, reusedFrom: 0 },
    ]);
    expect(model.promptCacheProblems()).toEqual([]);
  });
});

describe('a session on the default setup', () => {
  const test = base.extend<EngineFixtures>(engineFixtures({ modelOptions: { reportCachedTokens: true } }));

  test('keeps a goal turn on the same prompt cache prefix', async ({ engine, model }) => {
    model.script(answer('first answer'), call('UpdateGoal', { status: 'complete' }), answer('the goal is complete'));
    const id = await engine.create();
    await engine.run(id, 'First question.');
    await (await engine.session(id)).createGoal({ objective: 'Write one haiku about caches.' });
    await engine.run(id, 'Work on the goal.', { turns: 2 });

    expect(model.requests('main')[1]?.remindersSinceReply.join('\n')).toMatch(/active goal[\s\S]*Write one haiku about caches\./);
    expect(model.promptCache().filter((entry) => entry.role === 'main').map(({ baseline }) => baseline)).toEqual([undefined, 0, 1]);
    expect(model.promptCacheProblems()).toEqual([]);
  });

  test('resends a request interrupted by a steered message on the same prompt cache prefix', async ({ engine, model }) => {
    model.script(held('mid-reply', say(['part one ', 'part two']), 1), answer('short answer'));
    const id = await engine.create();
    const session = await engine.session(id);
    const turn = engine.run(id, 'Start a long answer.', { turns: 2 });
    await model.hold('mid-reply').reached();
    await session.steer('Actually, keep it short.');
    model.hold('mid-reply').release();
    expect(await turn).toMatchObject({ reason: 'completed' });

    expect(model.requests('main').at(-1)?.userTextsSinceReply.at(-1)).toBe('Actually, keep it short.');
    expect(model.promptCache().filter((entry) => entry.role === 'main').map(({ baseline }) => baseline)).toEqual([undefined, 0]);
    expect(model.promptCacheProblems()).toEqual([]);
  });
});

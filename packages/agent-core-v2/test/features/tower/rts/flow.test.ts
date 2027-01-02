import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { DisposableStore } from '#/_base/di/lifecycle';
import type { IAgentScopeHandle } from '#/_base/di/scope';
import { createServices, type TestInstantiationService } from '#/_base/di/test';
import { IAgentScopeContext } from '#/agent/scopeContext/scopeContext';
import { IAgentToolExecutorService, type AgentCoreTool } from '#/agent/toolExecutor/toolExecutor';
import { ISessionEventBus } from '#/app/event/eventBus';
import { EventBusService } from '#/app/event/eventBusService';
import { RTS_REGISTRY_FILE, RTS_RESULTS_DIR, TowerStore, type TowerMission } from '#/features/tower/protocol/index';
import {
  plannedMatches,
  type EvaluationKey,
  type EvidenceBody,
  type ReleaseSnapshot,
  type Genome,
  type MethodLibraryVersion,
  type TransitionSetVersion,
} from '#/features/tower/rts/contracts';
import { textHash } from '#/features/tower/rts/hash';
import { runKernel, type KernelReplay } from '#/features/tower/rts/kernel';
import { RtsRegistry } from '#/features/tower/rts/registry';
import type { RtsEventType, RtsRole } from '#/features/tower/rts/roles';
import type { ClaimResult } from '#/features/tower/rts/runner';
import { callRts, RTS_MAIN_METHODS, RTS_METHOD_INPUTS, type RtsMethod } from '#/features/tower/rts/service';
import { TowerCompleteOp, TowerReviewOp, TowerSendOp } from '#/features/tower/sandbox/ops/messaging';
import { ISessionUsageService } from '#/features/usage/session/sessionUsage';
import { IAgentLifecycleService } from '#/session/agentLifecycle/agentLifecycle';
import { ISessionContext } from '#/session/sessionContext/sessionContext';

import { stubAgentContext } from '../../../agent/agentContext/stubs';
import { runNativeTool } from '../../../tools/fixtures/execute-tool';
import { FAST_OPEN, KERNEL, playPanel, ROOT, RUSH, RUSH_TO_SIEGE, SIEGE } from './fixtures';

const execFileAsync = promisify(execFile);
const signal = new AbortController().signal;

const IDLE = { activeAgentIds: new Set<string>() };

let repo: string;
let store: TowerStore;
let disposables: DisposableStore;
let ix: TestInstantiationService;
let agentId: string;
let events: number;
const usage: Record<string, Record<string, { inputOther: number; inputCacheRead?: number; inputCacheCreation: number; output: number }>> = {};

async function git(...args: string[]): Promise<string> {
  return (await execFileAsync('git', args, { cwd: repo })).stdout.trim();
}

async function commitOn(branch: string, files: Record<string, string>): Promise<string> {
  const exists = await git('branch', '--list', branch);
  await git('checkout', ...(exists.length > 0 ? [branch] : ['-b', branch]));
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(repo, path)), { recursive: true });
    await writeFile(join(repo, path), content);
  }
  await git('add', '.');
  await git('commit', '-m', `work on ${branch}`);
  const tip = await git('rev-parse', 'HEAD');
  await git('checkout', 'main');
  return tip;
}

beforeEach(async () => {
  events = 0;
  agentId = 'main';
  repo = await mkdtemp(join(tmpdir(), 'tower-rts-'));
  await git('init', '-b', 'main');
  await git('config', 'user.email', 'tower-test@example.com');
  await git('config', 'user.name', 'Tower Test');
  await writeFile(join(repo, 'README.md'), '# fixture\n');
  await git('add', '.');
  await git('commit', '-m', 'initial');
  store = new TowerStore(repo);
  await store.init('session-1');
  disposables = new DisposableStore();
  ix = createServices(disposables, {
    additionalServices: (reg) => {
      reg.defineInstance(ISessionEventBus, disposables.add(new EventBusService()));
      reg.definePartialInstance(ISessionContext, { sessionId: 'session-1', cwd: repo });
      reg.defineInstance(IAgentScopeContext, {
        _serviceBrand: undefined,
        get agentId() {
          return agentId;
        },
        get agentContext() {
          return stubAgentContext(agentId, 0);
        },
        scope: (subKey?: string) => subKey ?? '',
      });
      reg.definePartialInstance(IAgentToolExecutorService, { handlers: () => [] });
      reg.definePartialInstance(IAgentLifecycleService, {
        handleOf: (id: string) =>
          usage[id] === undefined
            ? undefined
            : ({
                accessor: {
                  get: (service: unknown) =>
                    service === ISessionUsageService ? { status: () => ({ byModel: usage[id] }) } : { agentContext: undefined },
                },
              } as unknown as IAgentScopeHandle),
      });
    },
  });
});

afterEach(async () => {
  for (const id of Object.keys(usage)) delete usage[id];
  disposables.dispose();
  await rm(repo, { recursive: true, force: true });
});

async function run<Input>(tool: AgentCoreTool<Input>, args: Input) {
  const result = await runNativeTool(tool, { turnId: 0, toolCallId: 'call_1', args, signal });
  return { ok: result.isError !== true, output: typeof result.output === 'string' ? result.output : JSON.stringify(result.output) };
}

async function as<T>(name: string, body: () => Promise<T>): Promise<T> {
  agentId = name === 'tower' ? 'main' : `id-${name}`;
  try {
    return await body();
  } finally {
    agentId = 'main';
  }
}

async function plan(title: string, scope: string): Promise<TowerMission> {
  const [mission] = await store.plan([{ title, scope: [scope] }]);
  return mission!;
}

async function enlist(name: string, role: RtsRole | undefined, mission: TowerMission): Promise<void> {
  await store.registerSpawnedAgent(
    {
      name,
      agentId: `id-${name}`,
      sessionId: 'session-1',
      kind: role === 'reviewer' ? 'reviewer' : 'worker',
      ...(role === 'reviewer'
        ? { reviewMissionId: mission.id, reviewTarget: mission.branch }
        : { missionId: mission.id, branch: mission.branch }),
      role,
      spawnedAt: new Date().toISOString(),
    },
    role === 'reviewer' ? undefined : { id: mission.id, owner: name },
  );
}

function send(from: string, type: RtsEventType, payload: unknown, options: { to?: string; eventId?: string } = {}) {
  events += 1;
  const eventId = options.eventId ?? `event-${String(events)}`;
  return as(from, () =>
    run(ix.createInstance(TowerSendOp), {
      to: options.to ?? 'tower',
      subject: type,
      body: JSON.stringify({ schemaVersion: 1, eventId, payload }),
    }),
  );
}

const complete = (name: string) => as(name, () => run(ix.createInstance(TowerCompleteOp), { report: 'done' }));

const ANALYSIS = {
  analysisId: 'a1',
  replays: [{ path: 'replays/1.bin' }],
  own: { available: true, timeline: [{ frame: 100, fact: 'first refinery' }] },
  enemy: { available: true, timeline: [{ frame: 90, fact: 'two barracks' }] },
  keyEvents: [{ frame: 4000, event: 'enemy push' }],
  hypotheses: [
    { enemyPlay: 'infantry rush', verdict: 'PLAUSIBLE', support: ['two barracks'], counterEvidence: [], response: 'early towers' },
  ],
};
const report = (commit: string, override: object = {}) => ({
  commit,
  dataDriven: { dataSources: ['rules.ini'], reusedApis: ['world.query'], dynamicDecisions: 'reads unit costs from rules' },
  performance: { hotPath: 'plan step', complexity: 'O(n)', callFrequency: 'every 16 frames', budgetMs: 5, measuredMs: 2, regression: 'no change' },
  visual: { applies: false, reason: 'no placement or formation' },
  ...override,
});
const GAP = {
  action: 'report', gapId: 'gap-1', capability: 'enemy tech query', inputs: ['player'], outputs: ['tech list'],
  useCase: 'counter selection', performanceBudget: '1ms', level: 'blocker',
};

function rts<T>(method: RtsMethod, input: unknown = {}, caller = 'tower'): Promise<T> {
  return callRts(method, input, {
    store,
    caller,
    runningAgentIds: new Set(),
    notify: async (to, subject, body) => {
      await store.send(caller, { to, subject, body });
    },
  }) as Promise<T>;
}

describe('RTS messages', () => {
  it('refuses malformed events and events outside the sender role, leaving no trace', async () => {
    const mission = await plan('Rush method', 'src/methods/**');
    await enlist('strategist', 'strategy', mission);
    await enlist('generic', undefined, await plan('Other work', 'docs/**'));

    const bad = await as('strategist', () =>
      run(ix.createInstance(TowerSendOp), { to: 'tower', subject: 'rts.method-ready.v1', body: 'done!' }),
    );
    expect(bad).toMatchObject({ ok: false, output: expect.stringContaining('not JSON') });
    expect((await send('strategist', 'rts.method-ready.v1', { method: { ...RUSH, extra: 1 } })).output).toContain('payload is invalid');
    expect((await send('strategist', 'rts.unknown.v1' as RtsEventType, {})).output).toContain('unknown RTS event');
    expect((await send('strategist', 'rts.transition-found.v1', { transition: RUSH_TO_SIEGE })).output).toContain('role "strategy" cannot send');
    expect((await send('generic', 'rts.replay-analysis.v1', ANALYSIS)).output).toContain('needs an RTS role');
    expect((await send('strategist', 'rts.genome-proposed.v1', { genomeHash: 'a'.repeat(64), parents: [], generation: 0, evidence: [] })).ok).toBe(false);

    expect(new RtsRegistry(store).exists()).toBe(false);
    expect(await store.readInbox('tower', 10)).toEqual([]);
  });

  it('accepts a counter without a method, and only a registered counterMethod', async () => {
    await enlist('spotter', 'counter', await plan('Counter', 'src/methods/**'));
    const counter = {
      counterId: 'early-infantry', targets: ['rush'], failure: 'no defence before the first attack',
      reproduction: { map: 'two-rivers', seed: 11, opponent: 'baseline', engineVersion: 'e1', steps: 'attack at frame 2900' },
      replays: [{ path: 'replays/1.bin' }],
    };
    const named = { ...counter, counterId: 'answered', counterMethod: 'rush' };
    const refused = await send('spotter', 'rts.counter-found.v1', named);
    expect(refused).toMatchObject({ ok: false, output: expect.stringContaining('names the unregistered counterMethod "rush"') });
    expect((await send('spotter', 'rts.counter-found.v1', counter)).ok).toBe(true);
    expect((await send('spotter', 'rts.method-ready.v1', { method: RUSH })).ok).toBe(true);
    expect((await send('spotter', 'rts.counter-found.v1', named)).ok).toBe(true);
    await expect(rts('rts.get', { kind: 'method', id: 'rush' }, 'spotter')).rejects.toThrow('no method has the id "rush" — registered: rush@1');
    await expect(rts('rts.get', { kind: 'job', id: 'x' }, 'spotter')).rejects.toThrow('none is registered');
    expect(Object.keys((await new RtsRegistry(store).load()).counters)).toEqual(['early-infantry', 'answered']);
  });

  it('delivers an ordinary message unchanged', async () => {
    const mission = await plan('Rush method', 'src/methods/**');
    await enlist('strategist', 'strategy', mission);
    const sent = await as('strategist', () =>
      run(ix.createInstance(TowerSendOp), { to: 'tower', subject: 'clarify-request', body: 'which map?' }),
    );
    expect(sent.ok).toBe(true);
    expect((await store.readInbox('tower', 10)).map((item) => item.subject)).toEqual(['clarify-request']);
    expect(new RtsRegistry(store).exists()).toBe(false);
  });

  it('registers a repeated event once and rejects a reused event id', async () => {
    const mission = await plan('Rush method', 'src/methods/**');
    await enlist('strategist', 'strategy', mission);
    expect((await send('strategist', 'rts.method-ready.v1', { method: RUSH }, { eventId: 'm1' })).ok).toBe(true);
    const again = await send('strategist', 'rts.method-ready.v1', { method: RUSH }, { eventId: 'm1' });
    expect(again.output).toContain('already registered');
    expect(await store.readInbox('tower', 10)).toHaveLength(1);
    const reused = await send('strategist', 'rts.method-ready.v1', { method: SIEGE }, { eventId: 'm1' });
    expect(reused).toMatchObject({ ok: false, output: expect.stringContaining('already used') });
    const changed = await send('strategist', 'rts.method-ready.v1', { method: { ...RUSH, exitStates: ['done'] } });
    expect(changed).toMatchObject({ ok: false, output: expect.stringContaining('new version') });
  });

  it('routes a gap to the architecture worker and the tower, and its answer back to the reporter', async () => {
    await enlist('architect', 'architecture', await plan('Kernel', 'src/kernel/**'));
    await enlist('strategist', 'strategy', await plan('Rush method', 'src/methods/**'));

    expect((await send('strategist', 'rts.architecture-gap.v1', GAP)).output).toContain('message sent to architect');
    expect((await store.readInbox('tower', 10)).map((item) => item.to).toSorted()).toEqual(['architect', 'tower']);

    const own = await send('strategist', 'rts.architecture-gap.v1', { action: 'update', gapId: 'gap-1', status: 'declined', resolution: 'worked around' });
    expect(own).toMatchObject({ ok: false, output: expect.stringContaining('only the architecture worker or the tower') });

    expect((await complete('architect')).output).toContain('blocker architecture-gap "gap-1" is open and has no answer');
    await send('architect', 'rts.architecture-gap.v1', { action: 'update', gapId: 'gap-1', status: 'accepted', resolution: 'adding world.tech' });
    expect(await store.readInbox('strategist', 10)).toHaveLength(1);
    expect((await rts<{ openIssues: unknown[] }>('rts.status')).openIssues).toEqual([
      expect.objectContaining({ issueId: 'gap-1', status: 'accepted', responsible: 'architecture' }),
    ]);
  });

  it('routes a validation failure to the responsible worker', async () => {
    await enlist('strategist', 'strategy', await plan('Rush method', 'src/methods/**'));
    await enlist('validator', 'validation', await plan('Validate', 'tests/**'));
    await send('validator', 'rts.validation-failed.v1', {
      failureId: 'F1', subject: 'rush', replays: [{ path: 'replays/f1.bin' }], cause: 'method', detail: 'stalls at frame 900',
      environment: { engineVersion: 'vera-0.5.0', map: 'm1', seed: 3 }, responsible: 'strategy', level: 'blocker',
    });
    expect((await store.readInbox('strategist', 10)).map((item) => item.subject)).toEqual(['rts.validation-failed.v1']);
  });
});

describe('RTS completion and review gates', () => {
  it('holds back completion until deliverable, two-sided analysis, and current discipline report exist', async () => {
    const mission = await plan('Rush method', 'src/methods/**');
    const tip = await commitOn(mission.branch, { 'src/methods/rush.rs': 'one' });
    await enlist('strategist', 'strategy', mission);

    const first = await complete('strategist');
    expect(first.ok).toBe(false);
    for (const type of ['rts.method-ready.v1', 'rts.replay-analysis.v1', 'rts.discipline-report.v1']) {
      expect(first.output).toContain(`no ${type}`);
    }
    expect((await store.load()).missions[0]!.status).toBe('active');

    await send('strategist', 'rts.method-ready.v1', { method: { ...RUSH, code: { ...RUSH.code, commit: tip } } });
    const oneSided = await send('strategist', 'rts.replay-analysis.v1', { ...ANALYSIS, enemy: undefined });
    expect(oneSided).toMatchObject({ ok: false, output: expect.stringContaining('enemy') });
    const noHypothesis = await send('strategist', 'rts.replay-analysis.v1', { ...ANALYSIS, hypotheses: [] });
    expect(noHypothesis).toMatchObject({ ok: false, output: expect.stringContaining('enemy-play hypothesis') });
    await send('strategist', 'rts.replay-analysis.v1', ANALYSIS);
    await send('strategist', 'rts.discipline-report.v1', report(tip));

    const moved = await commitOn(mission.branch, { 'src/methods/rush.rs': 'two' });
    expect((await complete('strategist')).output).toContain(`covers ${tip.slice(0, 7)}, but the branch tip is ${moved.slice(0, 7)}`);
    await send('strategist', 'rts.discipline-report.v1', report(moved, { visual: { applies: true, available: false, gap: 'gap-frames' } }));
    expect((await complete('strategist')).output).toContain('no rts.architecture-gap.v1 reported it');
    await send('strategist', 'rts.architecture-gap.v1', { ...GAP, gapId: 'gap-frames', capability: 'frame extraction', level: 'degraded' });
    expect(await complete('strategist')).toMatchObject({ ok: true });
    expect((await store.load()).missions[0]!.status).toBe('completed');
  });

  it('refuses a visual claim without frames and a report without an architecture API or gap', async () => {
    const mission = await plan('Rush method', 'src/methods/**');
    await enlist('strategist', 'strategy', mission);
    const commit = await git('rev-parse', 'HEAD');
    const visual = await send('strategist', 'rts.discipline-report.v1', report(commit, {
      visual: { applies: true, available: true, frames: [], observations: ['looks fine'], assertions: ['x'], corrections: [] },
    }));
    expect(visual.ok).toBe(false);
    const apis = await send('strategist', 'rts.discipline-report.v1', report(commit, {
      dataDriven: { dataSources: ['rules.ini'], reusedApis: [], dynamicDecisions: 'none' },
    }));
    expect(apis.output).toContain('name the architecture APIs you reused');
  });

  it('does not gate generic workers', async () => {
    const mission = await plan('Docs', 'docs/**');
    await commitOn(mission.branch, { 'docs/a.md': 'a' });
    await enlist('writer', undefined, mission);
    expect(await complete('writer')).toMatchObject({ ok: true });
  });

  it('refuses a clean RTS review without the four discipline checks', async () => {
    const mission = await plan('Rush method', 'src/methods/**');
    const tip = await commitOn(mission.branch, { 'src/methods/rush.rs': 'one' });
    await enlist('critic', 'reviewer', mission);
    const review = (checks?: string[]) =>
      as('critic', () =>
        run(ix.createInstance(TowerReviewOp), {
          target: mission.branch, reviewed_tip: tip, status: 'clean', merge: 'merge', findings: 'None', decision: 'ok', checks,
        }),
      );
    const CLEAN = ['[data-driven] reads rules.ini', '[replay] both sides cited', '[performance] O(n)', '[visual] not applicable: no placement'];
    expect((await review(['[data-driven] reads rules.ini', '[replay]'])).output).toContain('[replay], [performance], [visual]');
    expect((await review(CLEAN)).ok).toBe(true);

    await enlist('strategist', 'strategy', mission);
    expect((await review(CLEAN)).output).toContain('the registered evidence does not cover this tip');
    await send('strategist', 'rts.method-ready.v1', { method: RUSH });
    await send('strategist', 'rts.replay-analysis.v1', ANALYSIS);
    await send('strategist', 'rts.discipline-report.v1', report(tip));
    await send('critic', 'rts.architecture-gap.v1', GAP);
    expect((await review(CLEAN)).output).toContain('"gap-1" is open and has no answer');
    await as('tower', () => send('tower', 'rts.architecture-gap.v1', { action: 'update', gapId: 'gap-1', status: 'declined', resolution: 'not needed' }, { to: 'strategist' }));
    expect((await review(CLEAN)).ok).toBe(true);
  });
});

describe('RTS registry', () => {
  it('refuses to overwrite an unreadable registry', async () => {
    await mkdir(dirname(store.abs(RTS_REGISTRY_FILE)), { recursive: true });
    await writeFile(store.abs(RTS_REGISTRY_FILE), '{"version": 1');
    await expect(rts('rts.budget', { matches: 1, wallClockMs: 1 })).rejects.toThrow(/unreadable/);
    expect(await readFile(store.abs(RTS_REGISTRY_FILE), 'utf8')).toBe('{"version": 1');
  });

  it('keeps every concurrent update and leaves the tower state file alone', async () => {
    const before = await readFile(store.abs('.tower/comms/state.json'), 'utf8');
    const registries = Array.from({ length: 8 }, () => new RtsRegistry(new TowerStore(repo)));
    await Promise.all(
      registries.map((registry) => registry.update((draft) => {
        draft.budget.limitMatches += 1;
      })),
    );
    const state = await new RtsRegistry(store).load();
    expect(state).toMatchObject({ revision: 8, budget: { limitMatches: 8 } });
    expect(await readFile(store.abs('.tower/comms/state.json'), 'utf8')).toBe(before);
  });

  it('writes nothing when a mutation fails or changes nothing', async () => {
    const registry = new RtsRegistry(store);
    await registry.update(() => undefined);
    expect(registry.exists()).toBe(false);
    await expect(registry.update((draft) => {
      draft.budget.limitMatches = 5;
      throw new Error('boom');
    })).rejects.toThrow('boom');
    expect(registry.exists()).toBe(false);
  });

  it('survives losing the tower state, and still invents no mission status', async () => {
    const mission = await plan('Rush method', 'src/methods/**');
    await enlist('strategist', 'strategy', mission);
    await send('strategist', 'rts.method-ready.v1', { method: RUSH });
    await rm(store.abs('.tower/comms'), { recursive: true, force: true });
    const recovered = await store.loadOrRecover();
    expect(recovered.recoveredAt).toBeDefined();
    const status = await rts<{ methods: string[]; recovery: { scenario: string } }>('rts.status');
    expect(status.methods).toEqual(['rush@1']);
    expect(status.recovery.scenario).toBe('state-lost');
    expect((await store.load()).missions).toEqual([]);
  });

  it('gives workers read methods only', async () => {
    await expect(rts('rts.budget', { matches: 1, wallClockMs: 1 }, 'strategist')).rejects.toThrow(/only available to the main agent/);
    await expect(rts('rts.status', {}, 'strategist')).resolves.toMatchObject({ revision: 0 });
    await expect(rts('rts.help', {}, 'strategist')).resolves.toMatchObject({ output: expect.stringContaining('rts.method-ready.v1') });
    await expect(rts('rts.help', { event: 'rts.architecture-gap.v1' }, 'strategist')).resolves.toMatchObject({
      output: expect.stringMatching(/"gapId": "rendered-frames"[^]*- `blocker`: the mission cannot be completed/),
      payloadSchema: expect.any(Object),
      roles: expect.arrayContaining(['strategy', 'reviewer']),
    });
  });

  it('documents every method and every input field in the guide', async () => {
    const { output: guide } = await rts<{ output: string }>('rts.help');
    expect(guide).toContain('Bounded RTS research loop');
    expect(guide).toContain('tower.mission({ id, note })');
    expect(guide).toContain('Never reset the budget on recovery');
    for (const method of RTS_MAIN_METHODS) expect(guide).toContain(`tower.${method}(`);
    for (const field of Object.keys(RTS_METHOD_INPUTS['rts.evolve'].shape)) expect(guide).toContain(field);
  });
});

describe('prompt experiment runs', () => {
  it('takes token use from the runtime when a worker completes, and never from the call', async () => {
    const mission = await plan('Kernel', 'src/kernel/**');
    const tip = await commitOn(mission.branch, { 'src/kernel/k0.rs': 'k0' });
    await enlist('builder', 'architecture', mission);
    await new RtsRegistry(store).update((registry) => {
      registry.runs.push({
        sessionId: 'session-1', agentId: 'id-builder', name: 'builder', role: 'architecture', tower: 'T', missionId: mission.id,
        promptProfile: 'tower-core', promptVersion: '2', promptConfigHash: 'a'.repeat(64), layersHash: 'a'.repeat(64), briefingHash: 'a'.repeat(64),
        systemPromptHash: 'a'.repeat(64), interfaceVersion: null, model: 'm', thinking: 'high', tools: null, disallowedTools: [], spawnedAt: '',
      });
    });
    await send('builder', 'rts.discipline-report.v1', report(tip));
    usage['id-builder'] = { m: { inputOther: 100, inputCacheRead: 40, inputCacheCreation: 5, output: 7 }, fallback: { inputOther: 1, inputCacheCreation: 0, output: 2 } };
    expect((await complete('builder')).output).toContain('persisted as completed');
    expect(await rts('rts.get', { kind: 'run', id: 'builder' })).toMatchObject({ usage: [{ model: 'm', tokens: 152 }, { model: 'fallback', tokens: 3 }] });

    const conditions = { experimentId: 'ab', role: 'architecture', model: 'm', effort: 'high', interfaceVersion: null, tasks: ['t'], fixedMatches: 1, fixedTokens: 100 };
    await rts('rts.experiment', conditions);
    await expect(rts('rts.experiment', { ...conditions, effort: 'low' })).rejects.toThrow(/other conditions/);
    const trial = { arm: 'A', budget: 'tokens', task: 't', repeat: 0, run: { sessionId: 'session-1', agentId: 'id-builder' }, evidence: ['a'.repeat(64)] };
    const judged = await rts<{ valid: boolean; problems: string[] }>('rts.compare', { experimentId: 'ab', trials: [trial] });
    expect(judged.valid).toBe(false);
    expect(judged.problems.join('\n')).toContain('used 155 tokens, over the fixed 100');
    expect(judged.problems.join('\n')).toContain('also used model fallback');
    expect(await rts('rts.status')).toMatchObject({ experiments: [{ experimentId: 'ab', comparisons: 1, latestValid: false }] });
  });
});

describe('first slice: from a registered method to a release snapshot', () => {
  const SEEDS = Array.from({ length: 64 }, (_, seed) => seed);
  const CHECKS = ['[data-driven] ok, reads rules', '[replay] both sides', '[performance] measured', '[visual] not applicable'];

  async function deliver(
    role: 'architecture' | 'strategy' | 'transition',
    title: string,
    scope: string,
    files: Record<string, string>,
    publish: (name: string, tip: string) => Promise<void>,
  ): Promise<TowerMission> {
    const mission = await plan(title, scope);
    const tip = await commitOn(mission.branch, files);
    const name = `${role}-worker`;
    await enlist(name, role, mission);
    await publish(name, tip);
    if (role !== 'architecture') await send(name, 'rts.replay-analysis.v1', { ...ANALYSIS, analysisId: `analysis-${role}` });
    await send(name, 'rts.discipline-report.v1', report(tip));
    const done = await complete(name);
    expect(done.output).toContain('persisted as completed');
    const reviewer = `${role}-reviewer`;
    await enlist(reviewer, 'reviewer', mission);
    const review = await as(reviewer, () =>
      run(ix.createInstance(TowerReviewOp), {
        target: mission.branch, reviewed_tip: tip, status: 'clean', merge: 'merge', findings: 'None', decision: 'ok', checks: CHECKS,
      }),
    );
    expect(review.ok, review.output).toBe(true);
    return mission;
  }

  async function writeResult(name: string, key: EvaluationKey, body: Partial<EvidenceBody>): Promise<void> {
    await mkdir(store.abs(RTS_RESULTS_DIR), { recursive: true });
    await writeFile(store.abs(join(RTS_RESULTS_DIR, 'match.json')), 'replay');
    await writeFile(
      store.abs(join(RTS_RESULTS_DIR, name)),
      JSON.stringify({
        scope: 'scripted results, no engine ran', matchesPlayed: plannedMatches(key), wallClockMs: 10,
        engine: { version: key.engineVersion, mode: key.engineMode }, replays: [{ path: 'match.json', sha256: textHash('replay') }],
        ...body,
      }),
    );
  }

  it('walks the protocol with scripted results: L0, Runner reuse, review, merge, release gate, and rollback', async () => {
    await mkdir(join(repo, 'data'), { recursive: true });
    await writeFile(join(repo, 'data/kernel.json'), JSON.stringify(KERNEL));
    await git('add', 'data/kernel.json');
    await git('commit', '-m', 'kernel data');
    const kernelMission = await deliver('architecture', 'Kernel', 'src/kernel/**', { 'src/kernel/k0.rs': 'k0' }, async () => {});
    const methods = [ROOT, FAST_OPEN, RUSH, SIEGE];
    await deliver(
      'strategy', 'Methods', 'src/methods/**',
      Object.fromEntries(methods.map((item) => [`src/methods/${item.methodId}.rs`, item.methodId])),
      async (name, tip) => {
        for (const item of methods) {
          const sent = await send(name, 'rts.method-ready.v1', { method: { ...item, code: { ...item.code, commit: tip } } });
          expect(sent.ok, sent.output).toBe(true);
        }
      },
    );
    await deliver('transition', 'Edges', 'src/transitions/**', { 'src/transitions/rush-to-siege.rs': 'edge' }, async (name, tip) => {
      await send(name, 'rts.transition-found.v1', { transition: { ...RUSH_TO_SIEGE, code: { ...RUSH_TO_SIEGE.code, commit: tip } } });
    });

    const frozen = await rts<{ methods: number; transitions: number }>('rts.freeze', { kernel: KERNEL, kernelMission: kernelMission.id });
    expect(frozen).toMatchObject({ methods: 4, transitions: 1, skipped: [] });

    await rts('rts.budget', { matches: 20_000, wallClockMs: 10_000_000 });
    const evolved = await rts<{ proposals: { genomeHash: string; job: { outcome: string } }[] }>('rts.evolve', {
      seed: 11,
      size: 1,
      wallClockMsPerJob: 1_000,
      evaluate: {
        baseline: 'k0', botBuild: 'build-1', candidateCommit: await git('rev-parse', 'HEAD'), engineVersion: 'vera-0.5.0', engineMode: 'abstract', fidelity: 'L2',
        maps: ['m1'], opponents: ['o1'], seeds: SEEDS,
      },
    });
    const [proposal] = evolved.proposals;
    expect(proposal!.job.outcome).toBe('queued');
    const { genomeHash } = proposal!;
    const { genome } = await rts<{ genome: { transitions: string[]; methods: Record<string, string[]> } }>('rts.get', { kind: 'genome', id: genomeHash });
    expect(genome.methods['fight']).toEqual(['rush', 'siege']);
    expect(genome.transitions).toEqual(['rush-to-siege']);

    const settleNext = async (body: (key: EvaluationKey) => Partial<EvidenceBody>) => {
      const { claimed } = await rts<{ claimed: (ClaimResult['claimed'][number] & { jobFile: string; resultsDir: string })[] }>('rts.claim');
      const [job] = claimed;
      const handed = JSON.parse(await readFile(store.abs(job!.jobFile), 'utf8')) as Record<string, unknown>;
      expect(handed).toMatchObject({ jobId: job!.jobId, key: job!.request.key, genome: { genomeHash }, reservation: { matches: plannedMatches(job!.request.key) }, resultsDir: job!.resultsDir });
      expect(job!.resultsDir).toBe(store.abs(`.tower/rts/results/${job!.jobId.slice(0, 12)}-1`));
      expect((handed['methods'] as { methodId: string; code: object }[]).map((item) => item.methodId)).toEqual(expect.arrayContaining(['rush', 'siege']));
      await writeResult(`${job!.jobId}.json`, job!.request.key, body(job!.request.key));
      return rts<{ nextLevel: string }>('rts.settle', { jobId: job!.jobId, leaseId: job!.leaseId, resultsFile: `${job!.jobId}.json` });
    };
    const wins = (key: EvaluationKey) => ({
      pairs: playPanel(key, () => ({ baseline: 'loss', candidate: 'win' })),
      performance: { decisionP95Ms: 12, decisionMaxMs: 40, timeouts: 0 },
    });
    expect(await settleNext(wins)).toMatchObject({ nextLevel: 'L3' });
    const { key: screened } = (await new RtsRegistry(store).load()).jobs[Object.keys((await new RtsRegistry(store).load()).jobs)[0]!]!.request;
    const repeated = { key: screened, budget: { matches: plannedMatches(screened), wallClockMs: 1_000 }, reason: 'again' };
    expect(await rts('rts.request', repeated)).toMatchObject({ outcome: 'cached' });

    const gateFor = (commit: string) => ({ genomeHash, candidateCommit: commit, botBuild: 'build-1', baseline: 'k0', engineVersion: 'vera-0.5.0' });
    const early = await rts<{ promoted: boolean; blocks: { reason: string }[] }>('rts.promote', gateFor(await git('rev-parse', 'HEAD')));
    expect(early.promoted).toBe(false);
    expect(new Set(early.blocks.map((item) => item.reason))).toEqual(
      new Set(['mission-not-merged', 'code-not-on-base', 'runtime-unverified', 'level-unaccounted', 'evidence-missing', 'holdout-missing', 'regression-missing']),
    );

    for (const mission of (await store.load()).missions) {
      const { branch } = (await store.load()).missions.find((item) => item.id === mission.id)!;
      if (!(await git('merge-base', '--is-ancestor', 'main', branch).then(() => true, () => false))) {
        await git('worktree', 'add', store.abs(join('.tower/worktrees', mission.worktree)), branch);
        await store.rebaseMission('tower', mission.id, IDLE);
      }
      await store.merge(branch, IDLE);
    }
    expect((await store.load()).missions.map((mission) => mission.status)).toEqual(['merged', 'merged', 'merged']);

    const tip = await git('rev-parse', 'HEAD');
    const build = { candidateCommit: tip, botBuild: 'build-1', baseline: 'k0', engineVersion: 'vera-0.5.0' };
    const skip = (level: string, candidate = build) =>
      rts('rts.decide', { genomeHash, candidate, level, decision: 'skip', reason: 'no replay corpus or engine snapshot in this test' });
    await skip('L1', { ...build, candidateCommit: 'b'.repeat(40) });
    for (const level of ['L2', 'L3']) await skip(level);
    for (const panel of ['training', 'holdout', 'full-regression'] as const) {
      const key: EvaluationKey = {
        ...screened, fidelity: 'L4', engineMode: 'official', candidateCommit: tip, panel, maps: panel === 'holdout' ? ['hidden'] : ['m1'],
      };
      await rts('rts.request', { key, budget: { matches: plannedMatches(key), wallClockMs: 1_000 }, reason: panel });
      await settleNext((claimed) => ({
        ...wins(claimed),
        checks: claimed.panel === 'full-regression' ? [{ name: 'complete-ai', passed: true, detail: '' }] : [],
      }));
    }

    const library = await rts<MethodLibraryVersion>('rts.get', { kind: 'library', id: screened.libraryHash });
    const transitionSet = await rts<TransitionSetVersion>('rts.get', { kind: 'transitionSet', id: screened.transitionSetHash });
    const initialState = { economy: 0, 'enemy-seen': false, pressure: 0 };
    const replay = runKernel({ library, transitionSet, genome: genome as Genome, initialState });
    const checkTrace = async (trace: KernelReplay['trace']) => {
      await writeFile(store.abs(join(RTS_RESULTS_DIR, 'trace.json')), JSON.stringify({ initialState, outcome: 'completed', trace }));
      return rts('rts.conform', { genomeHash, candidate: build, traceFile: 'trace.json' });
    };
    expect(await checkTrace(replay.trace)).toMatchObject({ conforms: true, transitions: ['rush-to-siege'] });

    const unaccounted = await rts<{ blocks: { reason: string; message: string }[] }>('rts.gate', gateFor(tip));
    expect(unaccounted.blocks).toEqual([{ reason: 'level-unaccounted', message: expect.stringContaining('L1 has neither') }]);
    await skip('L1');
    expect(await rts('rts.gate', gateFor(tip))).toMatchObject({ ready: true, blocks: [] });
    const promoted = await rts<{ promoted: boolean; snapshot: ReleaseSnapshot }>('rts.promote', { ...gateFor(tip), notes: 'scripted' });
    expect(promoted).toMatchObject({ promoted: true, snapshot: { genomeHash, candidateCommit: tip, missions: ['M1', 'M2', 'M3'] } });
    expect(await rts('rts.promote', gateFor(tip))).toMatchObject({ snapshot: { snapshotId: promoted.snapshot.snapshotId } });
    await expect(rts('rts.rollback', { reason: 'test' })).rejects.toThrow(/no earlier snapshot/);
    const second = await rts<{ snapshot: ReleaseSnapshot }>('rts.promote', { ...gateFor(tip), policy: { minSeedClusters: 32 } });
    expect(second.snapshot.previous).toBe(promoted.snapshot.snapshotId);
    expect(await rts('rts.rollback', { reason: 'test' })).toMatchObject({ currentSnapshot: promoted.snapshot.snapshotId });

    await rts('rts.freeze', { kernelFile: 'data/kernel.json' });
    expect(await rts('rts.gate', gateFor(tip))).toMatchObject({ ready: true, blocks: [] });
    await new RtsRegistry(store).update((registry) => {
      registry.kernelFile!.commit = 'b'.repeat(40);
    });
    expect(await rts('rts.gate', gateFor(tip))).toMatchObject({
      blocks: [{ reason: 'code-not-on-base', message: expect.stringContaining('the kernel') }],
    });
    await rts('rts.freeze', { kernel: KERNEL, kernelMission: kernelMission.id });

    expect(await checkTrace(replay.trace.filter((event) => !('task' in event) || event.task !== 'regroup'))).toMatchObject({ conforms: false });
    const deviating = await rts<{ blocks: { reason: string; message: string }[] }>('rts.gate', gateFor(tip));
    expect(deviating.blocks).toEqual([{ reason: 'runtime-unverified', message: expect.stringContaining('(bridge)') }]);

    await writeFile(join(repo, 'README.md'), '# moved\n');
    await git('commit', '-am', 'base moved');
    const moved = await rts<{ blocks: { reason: string }[] }>('rts.gate', gateFor(await git('rev-parse', 'HEAD')));
    expect(moved.blocks.map((item) => item.reason)).toContain('evidence-stale');
  }, 60_000);

  it('takes the pairs from Ares files and everything else from the result file', async () => {
    await mkdir(store.abs(RTS_RESULTS_DIR), { recursive: true });
    const put = (name: string, value: unknown) => writeFile(store.abs(join(RTS_RESULTS_DIR, name)), JSON.stringify(value));
    const row = { map: 'm1', side: 6, enemy_side: 0, opponent: 'o1', seed: 1, swap: false, seconds: 2 };
    await put('base.json', { rows: [{ ...row, outcome: 'loss' }], shroud: true });
    await put('cand.json', { rows: [{ ...row, outcome: 'win' }], shroud: true });
    await put('body.json', { scope: 'two rows', replays: [{ path: 'cand.json', sha256: '0'.repeat(64) }] });
    const settle = { jobId: 'a'.repeat(64), leaseId: 'lease', ares: { baselineFile: 'base.json', candidateFile: 'cand.json' } };
    await put('complete.json', { pairs: [] });
    await expect(rts('rts.settle', { ...settle, resultsFile: 'complete.json' })).rejects.toThrow(/settle them without ares/);
    await expect(rts('rts.settle', { ...settle, resultsFile: 'elsewhere.json' })).rejects.toThrow(/relative to that folder/);
    await expect(rts('rts.settle', { ...settle, resultsFile: store.abs(join(RTS_RESULTS_DIR, 'complete.json')) })).rejects.toThrow(/settle them without ares/);
    await expect(rts('rts.settle', { ...settle, resultsFile: join(repo, 'README.md') })).rejects.toThrow(/is outside/);
    await expect(rts('rts.settle', { ...settle, resultsFile: 'body.json' })).rejects.toThrow(/"cand\.json" does not match its sha256/);
    await put('body.json', { scope: 'two rows' });
    await expect(rts('rts.settle', { ...settle, resultsFile: 'body.json' })).rejects.toThrow(/unknown evaluation job/);
    await expect(rts('rts.settle', { ...settle, resultsFile: 'body.json', body: {} })).rejects.toThrow(/either resultsFile or body/);
  });

  it('refuses a listed replay that does not match its hash', async () => {
    await mkdir(store.abs(RTS_RESULTS_DIR), { recursive: true });
    await writeFile(store.abs(join(RTS_RESULTS_DIR, 'match.json')), 'something else');
    const body = { scope: 'x', matchesPlayed: 0, wallClockMs: 0, replays: [{ path: 'match.json', sha256: textHash('replay') }] };
    await expect(rts('rts.settle', { jobId: 'a'.repeat(64), leaseId: 'lease', body })).rejects.toThrow(/does not match its sha256/);
  });

  it('registers a comparison file and keeps an unqualified mode out of the Runner', async () => {
    await mkdir(store.abs(RTS_RESULTS_DIR), { recursive: true });
    const runs = [{ map: 'm1', seed: 1, referenceHashes: ['a', 'b'], fastHashes: ['a', 'c'] }];
    await writeFile(
      store.abs(join(RTS_RESULTS_DIR, 'fast.json')),
      JSON.stringify({ mode: 'exact-fast', engineVersion: 'vera-0.5.0', referenceVersion: 'vera-0.5.0', runs }),
    );
    expect(await rts('rts.qualify', { resultsFile: 'fast.json' })).toMatchObject({ qualified: false, metrics: { mismatchedRuns: 1 } });
    expect(await rts('rts.status')).toMatchObject({ engineModes: { 'exact-fast@vera-0.5.0': { qualified: false } } });
  });

  it('refuses another kernel under a published interface version', async () => {
    const mission = await plan('Kernel', 'src/kernel/**');
    await rts('rts.freeze', { kernel: KERNEL, kernelMission: mission.id });
    const changed = { ...KERNEL, atomicTasks: KERNEL.atomicTasks.slice(1) };
    await expect(rts('rts.freeze', { kernel: changed, kernelMission: mission.id })).rejects.toThrow(/already published with different content/);
    await rts('rts.freeze', { kernel: { ...changed, interfaceVersion: 'k0.2' }, kernelMission: mission.id });
  });

  it('freezes a kernel file that is committed on the base branch without a mission', async () => {
    await writeFile(join(repo, 'kernel.json'), JSON.stringify(KERNEL));
    await expect(rts('rts.freeze', { kernelFile: 'kernel.json' })).rejects.toThrow(/is not committed on main/);
    await git('add', 'kernel.json');
    await git('commit', '-m', 'kernel');
    const commit = await git('rev-parse', 'HEAD');
    await writeFile(join(repo, 'kernel.json'), JSON.stringify({ ...KERNEL, interfaceVersion: 'k9.9' }));
    await git('add', 'kernel.json');
    await rts('rts.freeze', { kernelFile: 'kernel.json' });
    const registry = await new RtsRegistry(store).load();
    expect(registry.kernel).toEqual(KERNEL);
    expect(registry.kernelFile).toEqual({ path: 'kernel.json', commit });
    expect(registry.kernelMission).toBeUndefined();
  });

  it('refuses a kernel file that is not a kernel, and a second source for the kernel', async () => {
    await writeFile(join(repo, 'broken.json'), '{');
    await writeFile(join(repo, 'other.json'), JSON.stringify({ ...KERNEL, rootTask: 7 }));
    await git('add', 'broken.json', 'other.json');
    await git('commit', '-m', 'files');
    await expect(rts('rts.freeze', { kernelFile: 'broken.json' })).rejects.toThrow(/broken\.json is not JSON/);
    await expect(rts('rts.freeze', { kernelFile: 'other.json' })).rejects.toThrow(/other\.json" is not a valid kernel: rootTask/);
    await expect(rts('rts.freeze', { kernelFile: 'other.json', kernel: KERNEL })).rejects.toThrow(/pass either kernelFile/);
    await expect(rts('rts.freeze', { kernel: KERNEL })).rejects.toThrow(/pass only kernelFile/);
  });

  it('reads results only from the results directory', async () => {
    await writeFile(join(repo, 'outside.json'), '{}');
    await mkdir(store.abs(RTS_RESULTS_DIR), { recursive: true });
    let linkedFile = 'link.json';
    try {
      await symlink(join(repo, 'outside.json'), store.abs(join(RTS_RESULTS_DIR, linkedFile)));
    } catch (error) {
      if (process.platform !== 'win32' || (error as NodeJS.ErrnoException).code !== 'EPERM') throw error;
      // A directory junction exercises the same real-path boundary without symlink privileges.
      await symlink(repo, store.abs(join(RTS_RESULTS_DIR, 'via-junction')), 'junction');
      linkedFile = 'via-junction/outside.json';
    }
    const lease = { jobId: 'a'.repeat(64), leaseId: 'lease' };
    await expect(rts('rts.settle', { ...lease, resultsFile: '../../../outside.json' })).rejects.toThrow(/outside/);
    await expect(rts('rts.settle', { ...lease, resultsFile: linkedFile })).rejects.toThrow(/outside/);
    await expect(rts('rts.settle', { ...lease, resultsFile: 'missing.json' })).rejects.toThrow(/does not exist/);
  });
});

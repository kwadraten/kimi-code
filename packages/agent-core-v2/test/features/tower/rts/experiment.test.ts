import { describe, expect, it } from 'vitest';

import { createEvidence, createGenome, plannedMatches, type EvaluationKey } from '#/features/tower/rts/contracts';
import { comparePromptTrials, createPromptExperiment, type PromptTrial } from '#/features/tower/rts/experiment';
import { composeRtsLayers, CORE_DISCIPLINES_PROMPT } from '#/features/tower/rts/prompts/index';
import { emptyRegistryState, type RtsRunRecord } from '#/features/tower/rts/registryState';

import { evaluationKey, library as fixtureLibrary, playPanel } from './fixtures';

const { library, transitionSet } = fixtureLibrary();
const PLAN = {
  experimentId: 'ab-1',
  role: 'strategy' as const,
  model: 'model-x',
  effort: 'high',
  interfaceVersion: 'k0.1',
  tasks: ['anti-rush', 'expand'],
  fixedMatches: 10,
  fixedTokens: 1_000,
};
const EXPERIMENT = createPromptExperiment(PLAN);

interface TrialInput {
  readonly arm: 'A' | 'B';
  readonly budget: 'matches' | 'tokens';
  readonly task: string;
  readonly repeat: number;
  readonly wins: number;
  readonly run?: Partial<RtsRunRecord>;
  readonly key?: Partial<EvaluationKey>;
  readonly tokens?: number;
  readonly matches?: number;
}

function scenario(inputs: readonly TrialInput[]) {
  const registry = emptyRegistryState();
  const trials = inputs.map((input, index): PromptTrial => {
    const { arm, budget, task, repeat } = input;
    const name = `worker-${String(index)}`;
    const genome = createGenome({
      libraryHash: library.libraryHash, transitionSetHash: transitionSet.transitionSetHash,
      methods: { win: ['standard-win'], open: [arm === 'A' ? 'fast-open' : 'safe-open'], fight: ['siege'] }, transitions: [],
    });
    const key = evaluationKey(genome, { seeds: [1, 2, 3, 4], pairing: 'same-seed', ...input.key });
    const evidence = createEvidence(key, {
      pairs: playPanel(key, ({ seed }) => ({ baseline: 'loss', candidate: seed <= input.wins ? 'win' : 'loss' })),
      checks: [], replays: [], checkpoints: [], scope: 'unit test', matchesPlayed: plannedMatches(key), wallClockMs: 1,
    });
    const jobId = String(index).padStart(64, '0');
    registry.evidence[evidence.evidenceHash] = evidence;
    registry.jobs[jobId] = {
      jobId, status: 'settled', maxAttempts: 3, attempts: [], createdAt: '', evidenceHash: evidence.evidenceHash,
      request: { key, budget: { matches: plannedMatches(key), wallClockMs: 1 }, priority: 0, reason: 'x' },
      requesters: [{ name, tower: 'T', missionId: `M${String(index)}`, reason: 'x', at: '' }],
    };
    registry.budget.ledger.push({ at: '', jobId, leaseId: 'l', outcome: 'settled', matches: input.matches ?? 8, wallClockMs: 1 });
    registry.runs.push({
      sessionId: 's1', agentId: name, name, role: 'strategy', tower: 'T', missionId: `M${String(index)}`,
      promptProfile: 'x', promptVersion: '2', promptConfigHash: EXPERIMENT.arms.find((item) => item.arm === arm)!.promptConfigHash,
      layersHash: 'a'.repeat(64), briefingHash: 'a'.repeat(64), systemPromptHash: 'a'.repeat(64), interfaceVersion: 'k0.1',
      model: 'model-x', providerModel: 'provider-x', thinking: 'high', tools: ['Read'], disallowedTools: [], spawnedAt: '',
      usage: [{ model: 'model-x', tokens: input.tokens ?? 900, recordedAt: '' }], ...input.run,
    });
    return { arm, budget, task, repeat, run: { sessionId: 's1', agentId: name }, evidence: [evidence.evidenceHash] };
  });
  return { registry, trials, compare: () => comparePromptTrials(EXPERIMENT, trials, registry, new Date(0)) };
}

function grid(change: (input: TrialInput, index: number) => Partial<TrialInput> = () => ({}), repeats = 1): TrialInput[] {
  const cells = (['matches', 'tokens'] as const).flatMap((budget) =>
    PLAN.tasks.flatMap((task) =>
      Array.from({ length: repeats }, (_, repeat) => (['A', 'B'] as const).map((arm) => ({ arm, budget, task, repeat, wins: arm === 'A' ? 1 : 3 }))).flat(),
    ),
  );
  return cells.map((input, index) => ({ ...input, ...change(input, index) }));
}

describe('prompt experiment', () => {
  it('switches only the reference package between arms and plans both budgets apart', () => {
    expect(EXPERIMENT.arms.map((arm) => [arm.arm, arm.budget, arm.prompt.profile])).toEqual([
      ['A', { kind: 'matches', amount: 10 }, 'tower-core'],
      ['B', { kind: 'matches', amount: 10 }, 'claude-inspired-v1'],
      ['A', { kind: 'tokens', amount: 1_000 }, 'tower-core'],
      ['B', { kind: 'tokens', amount: 1_000 }, 'claude-inspired-v1'],
    ]);
    for (const { prompt } of EXPERIMENT.arms) expect(composeRtsLayers(prompt)).toContain(CORE_DISCIPLINES_PROMPT);
    expect(createPromptExperiment({ ...PLAN, effort: 'low' }).controlsHash).not.toBe(EXPERIMENT.controlsHash);
  });

  it('pairs the arms per task and reports each budget on its own', () => {
    const { compare } = scenario(grid(({ arm, budget }) => ({ wins: arm === 'B' && budget === 'matches' ? 3 : 1 })));
    const result = compare();
    expect(result).toMatchObject({ valid: true, problems: [] });
    expect(result.effects).toMatchObject([
      { budget: 'matches', pairs: 2, meanDifference: 0.5, verdict: 'inconclusive', matches: { A: 16, B: 16 }, tokens: { A: 1_800, B: 1_800 } },
      { budget: 'tokens', pairs: 2, meanDifference: 0, verdict: 'inconclusive' },
    ]);
  });

  it('names a better arm only when the interval excludes zero', () => {
    const better = scenario(grid(({ arm }) => ({ wins: arm === 'A' ? 0 : 4 }), 40)).compare();
    expect(better.effects.map((item) => item.verdict)).toEqual(['B-better', 'B-better']);
    const worse = scenario(grid(({ arm }) => ({ wins: arm === 'A' ? 4 : 0 }), 40)).compare();
    expect(worse.effects.map((item) => item.verdict)).toEqual(['A-better', 'A-better']);
  });

  const first = (change: Partial<TrialInput>) => grid((_input, index) => (index === 0 ? change : {}));
  it.each<[string, readonly TrialInput[], string]>([
    ['another model', first({ run: { model: 'model-y' } }), 'used model model-y'],
    ['another effort', first({ run: { thinking: 'low' } }), 'used effort low'],
    ['another role', first({ run: { role: 'counter' } }), 'used role counter'],
    ['another interface version', first({ run: { interfaceVersion: 'k0.2' } }), 'used interface version k0.2'],
    ['the prompt of the other arm', first({ run: { promptConfigHash: 'f'.repeat(64) } }), 'used prompt configuration'],
    ['another provider model', first({ run: { providerModel: 'provider-y' } }), 'differ in provider model'],
    ['other tools', first({ run: { tools: ['Read', 'Bash'] } }), 'differ in tools'],
    ['a model that changed on the way', first({ run: { usage: [{ model: 'model-x', tokens: 1, recordedAt: '' }, { model: 'model-y', tokens: 5, recordedAt: '' }] } }), 'also used model model-y'],
    ['no measured token use', first({ run: { usage: undefined } }), 'has no recorded token use'],
    ['too many matches', first({ matches: 11 }), 'played 11 matches, over the fixed 10'],
    ['too many tokens', grid((input, index) => (index === 4 ? { tokens: 1_001 } : {})), 'used 1001 tokens, over the fixed 1000'],
    ['another panel', first({ key: { seeds: [1, 2, 3, 5] } }), 'compares results from different panels'],
    ['a missing arm', grid().slice(1), 'needs exactly one trial of each arm'],
    ['a task without trials', grid().filter((input) => input.task !== 'expand'), 'has no trial of expand'],
  ])('refuses a comparison with %s', (_name, inputs, message) => {
    const result = scenario(inputs).compare();
    expect(result.valid).toBe(false);
    expect(result.problems.join('\n')).toContain(message);
  });

  it('refuses runs that Tower never spawned, repeated runs, and evidence the run never asked for', () => {
    const base = scenario(grid());
    const [a, b, ...rest] = base.trials;
    const judge = (trials: PromptTrial[]) => comparePromptTrials(EXPERIMENT, trials, base.registry, new Date(0)).problems.join('\n');
    expect(judge([{ ...a!, run: { sessionId: 's1', agentId: 'ghost' } }, b!, ...rest])).toContain('Tower never spawned');
    expect(judge([a!, { ...b!, run: a!.run }, ...rest])).toContain('reuses the run of another trial');
    expect(judge([{ ...a!, evidence: b!.evidence }, b!, ...rest])).toContain('which its run never requested');
    base.registry.evidence[a!.evidence[0]!]!.body.scope = 'edited';
    expect(judge([...base.trials])).toContain('missing or changed');
  });
});

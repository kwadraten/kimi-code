import { beforeEach, describe, expect, it } from 'vitest';

import type { TowerMission, TowerState } from '#/features/tower/protocol/index';
import {
  createEvidence,
  createGenome,
  evidenceKeyProblems,
  EvaluationRequestSchema,
  plannedMatches,
  type EvaluationKey,
  type Evidence,
  type EvidenceBody,
  type Genome,
} from '#/features/tower/rts/contracts';
import { falseEliminationRate, qualifyEngineMode, EngineQualificationPolicySchema, rankCorrelation } from '#/features/tower/rts/engineModes';
import { createRtsEvent, senderProblem, type RtsEventPayloads } from '#/features/tower/rts/events';
import { assessFitness, selectParents, type Fitness } from '#/features/tower/rts/genetic';
import { completionProblems, recordEvent } from '#/features/tower/rts/intake';
import { ISSUE_RULES } from '#/features/tower/rts/issues';
import { emptyRegistryState, type RtsRegistryState } from '#/features/tower/rts/registryState';
import { DEFAULT_RELEASE_POLICY, evaluateReleaseGate, type ReleaseGateInput } from '#/features/tower/rts/releaseGate';
import type { RtsEventType, RtsRole } from '#/features/tower/rts/roles';
import { claimJobs, expireLeases, failJob, heartbeatJob, remainingBudget, settleJob, submitEvaluation } from '#/features/tower/rts/runner';
import { summarizePairs } from '#/features/tower/rts/statistics';

import { binding, COMMIT, conformance, ENGINE, evaluationKey, KERNEL, library as fixtureLibrary, playPanel, REPLAY, RUSH, RUSH_TO_SIEGE, SIEGE } from './fixtures';

const { library, transitionSet } = fixtureLibrary();
const TOWER = '2026-12-30T00:00:00.000Z';
const NOW = new Date('2026-12-31T00:00:00.000Z');
const FIX = 'f'.repeat(40);
const later = (ms: number) => new Date(NOW.getTime() + ms);
const genome = (methods: Record<string, string[]>, transitions: string[] = []): Genome =>
  createGenome({ libraryHash: library.libraryHash, transitionSetHash: transitionSet.transitionSetHash, methods, transitions });
const FULL = genome({ win: ['standard-win'], open: ['fast-open'], fight: ['rush', 'siege'] }, ['rush-to-siege']);
const PLAIN = genome({ win: ['standard-win'], open: ['fast-open'], fight: ['rush'] });
const THIRD = genome({ win: ['standard-win'], open: ['safe-open'], fight: ['siege'] });

let state: RtsRegistryState;
let events = 0;
beforeEach(() => {
  state = emptyRegistryState();
  state.budget.limitMatches = 1_000;
  state.budget.limitWallClockMs = 100_000;
});

function record<K extends RtsEventType>(
  role: RtsRole,
  type: K,
  payload: RtsEventPayloads[K],
  origin: { name?: string; missionId?: string; tower?: string } = {},
) {
  events += 1;
  return recordEvent(state, createRtsEvent(type, `event-${String(events)}`, payload), {
    from: origin.name ?? role, role, tower: origin.tower ?? TOWER, missionId: origin.missionId ?? `M-${role}`, now: NOW,
  });
}

function evidence(key: EvaluationKey, override: Partial<EvidenceBody> = {}): Evidence {
  return createEvidence(key, {
    pairs: playPanel(key, () => ({ baseline: 'loss', candidate: 'win' })),
    checks: [], replays: [REPLAY], checkpoints: [], engine: { version: key.engineVersion, mode: key.engineMode },
    scope: 'test', matchesPlayed: plannedMatches(key), wallClockMs: 1, ...override,
  });
}

const FAILURE = {
  failureId: 'F1', subject: 'rush', replays: [REPLAY], environment: { engineVersion: ENGINE, map: 'm1', seed: 3 },
  cause: 'method' as const, detail: 'stalls', responsible: 'strategy' as const, level: 'blocker' as const,
};
const GAP = {
  action: 'report' as const, gapId: 'G1', capability: 'enemy tech query', inputs: ['player'], outputs: ['tech'], useCase: 'counter',
  reusePoints: [], replayEvidence: [], performanceBudget: '1ms', level: 'blocker' as const,
};

describe('issues are closed only by the role that owns them', () => {
  const verify = (hashes: string[], outcome: 'resolved' | 'still-failing' = 'resolved') =>
    record('validation', 'rts.validation-resolution.v1', { action: 'verified', failureId: 'F1', outcome, evidence: hashes, resolution: 'replayed the case' });
  const store = (item: Evidence): string => {
    state.evidence[item.evidenceHash] = item;
    return item.evidenceHash;
  };

  it('keeps an architecture gap update away from a validation failure', () => {
    record('validation', 'rts.validation-failed.v1', FAILURE);
    const close = () =>
      record('architecture', 'rts.architecture-gap.v1', { action: 'update', gapId: 'F1', status: 'resolved', resolution: 'done', commit: FIX });
    expect(close).toThrow(/validation failure, not an architecture gap/);
    expect(state.issues['F1']).toMatchObject({ status: 'open', updates: [] });
  });

  it('closes a validation failure after the responsible fix and evidence for the failing case', () => {
    record('validation', 'rts.validation-failed.v1', FAILURE);
    const passing = store(evidence(evaluationKey(FULL, { candidateCommit: FIX, seeds: [3, 4] })));
    expect(() => verify([passing])).toThrow(/no reported fix/);
    const fixed = (role: RtsRole) =>
      record(role, 'rts.validation-resolution.v1', { action: 'fixed', failureId: 'F1', commit: FIX, resolution: 'wait for the escort' });
    expect(() => fixed('architecture')).toThrow(/responsible role "strategy"/);
    fixed('strategy');
    expect(state.issues['F1']!.status).toBe('accepted');

    expect(() => verify(['0'.repeat(64)])).toThrow(/not registered/);
    expect(() => verify([store(evidence(evaluationKey(FULL, { seeds: [3] })))])).toThrow(/does not measure the fix commit/);
    expect(() => verify([store(evidence(evaluationKey(FULL, { candidateCommit: FIX, seeds: [9] })))])).toThrow(/repeats the failing case/);
    const failing = evaluationKey(FULL, { candidateCommit: FIX, seeds: [3] });
    const faulty = store(evidence(failing, { pairs: playPanel(failing, () => ({ baseline: 'win', candidate: 'timeout' })) }));
    expect(() => verify([faulty])).toThrow(/still shows/);
    verify([faulty], 'still-failing');
    expect(state.issues['F1']!.status).toBe('open');

    fixed('strategy');
    verify([passing]);
    expect(state.issues['F1']).toMatchObject({ status: 'resolved' });
    expect(state.issues['F1']!.updates.at(-1)).toMatchObject({ commit: FIX, evidence: [passing] });
  });

  it('lets only a validation worker verify, and requires a commit for a resolved gap', () => {
    record('validation', 'rts.validation-failed.v1', FAILURE);
    record('strategy', 'rts.validation-resolution.v1', { action: 'fixed', failureId: 'F1', commit: FIX, resolution: 'x' });
    const passing = store(evidence(evaluationKey(FULL, { candidateCommit: FIX, seeds: [3] })));
    expect(() =>
      record('strategy', 'rts.validation-resolution.v1', { action: 'verified', failureId: 'F1', outcome: 'resolved', evidence: [passing], resolution: 'x' }),
    ).toThrow(/only a validation worker/);
    const event = createRtsEvent('rts.validation-resolution.v1', 'e', { action: 'fixed', failureId: 'F1', commit: FIX, resolution: 'x' });
    expect(senderProblem(event, { kind: 'tower' })).toContain('cannot send');
  });
});

describe('the Runner keeps every job inside its budget', () => {
  const request = (override: Partial<EvaluationKey> = {}, wallClockMs = 1_000) => {
    const key = evaluationKey(FULL, override);
    return EvaluationRequestSchema.parse({ key, budget: { matches: plannedMatches(key), wallClockMs }, reason: 'test' });
  };
  const submit = (item = request()) => submitEvaluation(state, item, { name: 'v', tower: TOWER, missionId: 'M1' }, NOW);
  const claim = (now = NOW) => claimJobs(state, { owner: 'tower', limit: 1, graceMs: 100, now }).claimed[0]!;

  it.each([
    ['matches', { matchesPlayed: 9 }, /9 matches of 8/],
    ['wall clock', { wallClockMs: 1_001 }, /1001ms of 1000ms/],
  ] as const)('records no evidence when the run exceeds its reserved %s, and charges what was used', (_name, usage, message) => {
    const { jobId } = submit();
    const job = claim();
    const { body } = evidence(job.request.key, { ...usage });
    const settled = settleJob(state, { ...job, body, now: NOW });
    expect(settled).toMatchObject({ recorded: false, overBudget: expect.stringMatching(message) });
    expect(state.evidence).toEqual({});
    expect(state.jobs[jobId]).toMatchObject({ status: 'failed' });
    expect(state.budget.ledger).toEqual([
      expect.objectContaining({ outcome: 'over-budget', matches: body.matchesPlayed, wallClockMs: body.wallClockMs }),
    ]);
    expect(() => settleJob(state, { ...job, body, now: NOW })).toThrow(/already ended \(over-budget\)/);
    expect(state.budget.ledger).toHaveLength(1);
  });

  it('does not retry a failed run that overspent', () => {
    const { jobId } = submit();
    failJob(state, { ...claim(), error: 'crash', matches: 50, wallClockMs: 1, retry: true, now: NOW });
    expect(state.jobs[jobId]!.status).toBe('failed');
    expect(state.budget).toMatchObject({ spentMatches: 50 });
  });

  it('stops claims once overspending has used up the total budget', () => {
    state.budget.limitMatches = 20;
    submit();
    settleJob(state, { ...claim(), body: evidence(evaluationKey(FULL), { matchesPlayed: 15 }).body, now: NOW });
    submit(request({ botBuild: 'build-2' }));
    const { claimed, deferred } = claimJobs(state, { owner: 'tower', limit: 1, graceMs: 0, now: NOW });
    expect(claimed).toEqual([]);
    expect(deferred[0]!.reason).toContain('5 matches');
  });

  it('extends a lease only within the job budget and the total budget', () => {
    submit();
    const job = claim();
    const beat = (extendMs: number, now = NOW) => heartbeatJob(state, { ...job, extendMs, now });
    expect(() => beat(1_000_000_000)).toThrow(/of its 1000ms budget/);
    expect(() => beat(1)).toThrow(/of its 1000ms budget/);
    submit(request({}, 200_000));
    expect(() => beat(99_001)).toThrow(/left in the total budget/);
    expect(beat(500)).toBe(later(1_600).toISOString());
    expect(remainingBudget(state).wallClockMs).toBe(98_500);
    expect(expireLeases(state, later(1_600))).toEqual([job.jobId]);
    expect(state.budget.spentWallClockMs).toBe(1_500);
    expect(() => beat(1, later(1_601))).toThrow(/already ended/);
  });

  it('reserves wall clock for replay jobs that play no match', () => {
    submit(request({ fidelity: 'L1', engineMode: 'none' }));
    claim();
    expect(remainingBudget(state)).toEqual({ matches: 1_000, wallClockMs: 99_000 });
  });

  it('charges each expired attempt in full, up to the attempt limit', () => {
    const { jobId } = submit();
    for (let attempt = 0; attempt < 3; attempt += 1) {
      claim(later(attempt * 2_000));
      expireLeases(state, later(attempt * 2_000 + 1_100));
    }
    expect(state.jobs[jobId]!.status).toBe('failed');
    expect(state.budget).toMatchObject({ spentMatches: 24, spentWallClockMs: 3_000 });
  });

  it('refuses fast engine modes until they are qualified', () => {
    const fast = request({ engineMode: 'approx-fast' });
    expect(() => submit(fast)).toThrow(/not qualified/);
    const official = Array.from({ length: 16 }, (_, index) => index / 16);
    const compare = (fastDelta: (value: number, index: number) => number) =>
      qualifyEngineMode(
        {
          mode: 'approx-fast', engineVersion: ENGINE, referenceVersion: ENGINE,
          candidates: official.map((referenceDelta, index) => ({
            genomeHash: String(index).padStart(64, '0'), referenceDelta, fastDelta: fastDelta(referenceDelta, index),
          })),
        },
        EngineQualificationPolicySchema.parse({}),
        { path: 'compare.json' },
      );
    const reversed = compare((value) => -value);
    expect(reversed).toMatchObject({ qualified: false, metrics: { rankCorrelation: -1 } });
    state.engineModes['approx-fast@vera-0.5.0'] = reversed;
    expect(() => submit(fast)).toThrow(/not qualified/);
    state.engineModes['approx-fast@vera-0.5.0'] = compare((value) => value / 2);
    expect(submit(fast).outcome).toBe('queued');
  });

  it('calls a mode exact only when every frame hash matches', () => {
    const hashes = Array.from({ length: 2_000 }, (_, frame) => `h${String(frame)}`);
    const compare = (fast: (seed: number) => string[]) =>
      qualifyEngineMode(
        {
          mode: 'exact-fast', engineVersion: ENGINE, referenceVersion: ENGINE,
          runs: Array.from({ length: 8 }, (_, seed) => ({ map: 'm1', seed, referenceHashes: hashes, fastHashes: fast(seed) })),
        },
        EngineQualificationPolicySchema.parse({}),
        { path: 'compare.json' },
      );
    expect(compare(() => hashes).qualified).toBe(true);
    expect(compare((seed) => (seed === 5 ? hashes.with(1_500, 'x') : hashes)).problems).toEqual(['m1 seed 5 diverges at frame 1500']);
    const everyOther = compare(() => hashes.filter((_, frame) => frame % 2 === 0));
    expect(everyOther).toMatchObject({ qualified: false, metrics: { mismatchedRuns: 8 } });
  });

  it('measures rank agreement and wrongly dropped candidates', () => {
    expect(rankCorrelation([1, 2, 3, 4], [10, 20, 30, 40])).toBeCloseTo(1, 12);
    expect(rankCorrelation([1, 2, 3], [5, 5, 5])).toBe(0);
    const rows = [0.4, 0.3, 0.2, 0.1].map((referenceDelta, index) => ({ referenceDelta, fastDelta: index === 0 ? 0 : referenceDelta }));
    expect(falseEliminationRate(rows, 0.5)).toBe(0.5);
  });
});

describe('invalid cells', () => {
  it.each(['same-seed', 'swap-seats'] as const)('count 3 of 100 as 3% with pairing %s', (pairing) => {
    const key = evaluationKey(FULL, { pairing, seeds: Array.from({ length: 100 }, (_, seed) => seed) });
    const summary = summarizePairs(
      playPanel(key, ({ seed }) =>
        seed < 3 ? { baseline: 'win', candidate: 'invalid', fault: 'environment' } : { baseline: 'loss', candidate: 'win' }),
    );
    expect(summary).toMatchObject({ allCells: 100, validCells: 97, excludedCells: 3, invalidCellRate: 0.03 });
  });
});

describe('search fitness', () => {
  const measured = (value: Genome, override: Partial<EvaluationKey>, wins: boolean) => {
    const key = evaluationKey(value, override);
    return evidence(key, { pairs: playPanel(key, () => (wins ? { baseline: 'loss', candidate: 'win' } : { baseline: 'win', candidate: 'loss' })) });
  };

  it.each([
    ['the holdout panel', { panel: 'holdout' }],
    ['the full regression', { panel: 'full-regression' }],
    ['another commit', { candidateCommit: 'b'.repeat(40) }],
    ['another build', { botBuild: 'build-0' }],
    ['another library', { libraryHash: '0'.repeat(64) }],
    ['another transition set', { transitionSetHash: '0'.repeat(64) }],
    ['another interface', { interfaceVersion: 'k0.0' }],
    ['another engine', { engineVersion: 'vera-0.4.9' }],
    ['another baseline', { baseline: 'k9' }],
  ] as const)('ignores evidence from %s', (_name, override) => {
    const current = measured(FULL, {}, false);
    const [fitness] = assessFitness([FULL], [current, measured(FULL, override, true)], binding(FULL));
    expect(fitness).toMatchObject({ delta: -1, pairs: 4 });
  });

  it('ignores evidence that does not match its content', () => {
    const forged = { ...measured(FULL, {}, false), body: measured(FULL, {}, true).body };
    expect(assessFitness([FULL], [forged], binding(FULL))[0]).toMatchObject({ pairs: 0, delta: 0, uncertainty: 1 });
  });

  it('prefers the more certain of two otherwise equal candidates', () => {
    const fit = (genomeHash: string, uncertainty: number): Fitness => ({
      genomeHash, pairs: 8, delta: 0.2, worstOpponent: 0.1, uncertainty, overheadMs: 5, uniqueScenarios: [],
    });
    expect(selectParents([fit('a', 0.9), fit('b', 0.1)], 1).map((item) => item.genomeHash)).toEqual(['b']);
  });

  it('treats a missing overhead as unknown, not as the fastest', () => {
    const fit = (genomeHash: string, delta: number, overheadMs?: number): Fitness => ({
      genomeHash, pairs: 8, delta, worstOpponent: 0, uncertainty: 0.5, uniqueScenarios: [], ...(overheadMs === undefined ? {} : { overheadMs }),
    });
    expect(selectParents([fit('a', 0.1), fit('b', 0.2, 50)], 1).map((item) => item.genomeHash)).toEqual(['b']);
    expect(assessFitness([FULL], [measured(FULL, {}, true)], binding(FULL))[0]!.overheadMs).toBeUndefined();
  });

  it('calls a scenario unique only when every measured peer was measured there', () => {
    const both = { opponents: ['o1', 'o2'] };
    const row = (value: Genome, wins: string) => {
      const key = evaluationKey(value, both);
      return evidence(key, {
        pairs: playPanel(key, ({ opponent }) => (opponent === wins ? { baseline: 'loss', candidate: 'win' } : { baseline: 'win', candidate: 'loss' })),
      });
    };
    const unique = (genomes: Genome[], items: Evidence[]) => assessFitness(genomes, items, binding(FULL)).map((item) => item.uniqueScenarios);
    expect(unique([FULL], [row(FULL, 'o1')])).toEqual([[]]);
    expect(unique([FULL, PLAIN], [row(FULL, 'o1'), row(PLAIN, 'o2')])).toEqual([['o1@m1'], ['o2@m1']]);
    expect(unique([FULL, THIRD], [row(FULL, 'o1'), measured(THIRD, { opponents: ['o2'] }, false)])).toEqual([[], []]);
  });
});

describe('packages are immutable once registered', () => {
  beforeEach(() => {
    for (const method of [RUSH, SIEGE]) record('strategy', 'rts.method-ready.v1', { method });
    record('transition', 'rts.transition-found.v1', { transition: RUSH_TO_SIEGE });
  });

  it.each([
    ['guard', { guard: [{ fact: 'pressure', op: 'gte', value: 1 }] }],
    ['bridge', { bridge: [] }],
    ['code', { code: { ...RUSH_TO_SIEGE.code, commit: 'b'.repeat(40) } }],
  ] as const)('refuses a transition with the same version and another %s', (_name, change) => {
    const transition = { ...RUSH_TO_SIEGE, ...change } as typeof RUSH_TO_SIEGE;
    expect(() => record('transition', 'rts.transition-found.v1', { transition })).toThrow(/different content/);
    expect(state.transitions['rush-to-siege@1']!.transition).toEqual(RUSH_TO_SIEGE);
    record('transition', 'rts.transition-found.v1', { transition: { ...transition, version: '2' } });
    expect(Object.keys(state.transitions)).toEqual(['rush-to-siege@1', 'rush-to-siege@2']);
  });

  it('refuses the same transition or method from another origin, and accepts a repeat from the same one', () => {
    const again = (origin: { missionId?: string; tower?: string }) =>
      record('transition', 'rts.transition-found.v1', { transition: RUSH_TO_SIEGE }, origin);
    expect(() => again({ missionId: 'M-other' })).toThrow(/already belongs to/);
    expect(() => again({ tower: 'another tower' })).toThrow(/already belongs to/);
    expect(() => record('strategy', 'rts.method-ready.v1', { method: RUSH }, { missionId: 'M-other' })).toThrow(/already belongs to/);
    again({});
    expect(state.transitions['rush-to-siege@1']!.origin.missionId).toBe('M-transition');
  });
});

describe('evidence levels', () => {
  const problems = (override: Partial<EvaluationKey>, body: Partial<EvidenceBody>) => {
    const key = evaluationKey(FULL, override);
    return evidenceKeyProblems(key, evidence(key, body).body).join('; ');
  };
  const L1: Partial<EvaluationKey> = { fidelity: 'L1', engineMode: 'none', maps: [], opponents: [], seeds: [], pairing: 'none' };
  const sample = { replay: REPLAY.path, frame: 900, baseline: ['attack'], candidate: ['retreat'] };
  const behavior = { compared: 40, changed: 1, triggered: { rush: 3 }, samples: [sample] };

  it('L1 needs a replayed behavior change, not just a passed check', () => {
    const passed = { pairs: [], checks: [{ name: 'ok', passed: true, detail: '' }] };
    expect(problems(L1, passed)).toContain('does not show a behavior change');
    expect(problems(L1, { ...passed, behavior: { ...behavior, samples: [] } })).toContain('must cite at least one changed state');
    expect(problems(L1, { ...passed, behavior: { ...behavior, samples: [{ ...sample, candidate: ['attack'] }] } })).toContain('same commands on both sides');
    expect(problems(L1, { ...passed, behavior: { ...behavior, samples: [{ ...sample, replay: 'other' }] } })).toContain('not in a listed replay');
    expect(problems(L1, { ...passed, replays: [], behavior })).toContain('with sha256');
    expect(problems(L1, { ...passed, behavior })).toBe('');
  });

  it('L3 needs an engine checkpoint, and L4 the official engine and its replays', () => {
    const L3 = { fidelity: 'L3', engineMode: 'official' } as const;
    const L4 = { fidelity: 'L4', engineMode: 'official' } as const;
    expect(problems(L3, {})).toContain('engine checkpoints with sha256');
    expect(problems(L3, { checkpoints: [{ path: 'c.bin' }] })).toContain('engine checkpoints with sha256');
    expect(problems(L3, { checkpoints: [REPLAY] })).toBe('');
    expect(problems(L4, { replays: [] })).toContain('match replays with sha256');
    expect(problems(L4, { engine: undefined })).toContain('it reports no engine');
    expect(problems(L4, { engine: { version: ENGINE, mode: 'approx-fast' } })).toContain('approx-fast mode');
    expect(problems(L4, {})).toBe('');
  });
});

describe('the release gate binds every level to the candidate', () => {
  const SEEDS = Array.from({ length: 64 }, (_, seed) => seed);
  const official = (panel: EvaluationKey['panel']) =>
    evidence(evaluationKey(FULL, { panel, fidelity: 'L4', engineMode: 'official', seeds: SEEDS }), {
      checks: [{ name: 'complete-ai', passed: true, detail: '' }],
      performance: { decisionP95Ms: 20, decisionMaxMs: 90, timeouts: 0 },
    });
  const L4 = [official('training'), official('holdout'), official('full-regression')];
  const skip = (level: 'L1' | 'L2' | 'L3', override = {}) => ({
    at: '', binding: { ...binding(FULL), genomeHash: FULL.genomeHash, ...override }, level, decision: 'skip' as const, reason: `no ${level} source`, evidence: [],
  });
  const gate = (override: Partial<ReleaseGateInput>) =>
    evaluateReleaseGate({
      policy: DEFAULT_RELEASE_POLICY, library, transitionSet, genome: FULL,
      candidate: { candidateCommit: COMMIT, baseCommit: COMMIT, botBuild: 'build-1', baseline: 'k0', interfaceVersion: 'k0.1', engineVersion: ENGINE },
      missions: [{ missionId: 'M1', status: 'merged' }], commitsOffBase: [], issues: [], conformance: [conformance(FULL)],
      evidence: L4, decisions: [skip('L1'), skip('L2'), skip('L3')], ...override,
    });
  const reasons = (override: Partial<ReleaseGateInput>) => [...new Set(gate(override).blocks.map((item) => item.reason))];

  it.each([
    ['candidateCommit', { candidateCommit: 'b'.repeat(40) }],
    ['botBuild', { botBuild: 'build-0' }],
    ['libraryHash', { libraryHash: '0'.repeat(64) }],
    ['transitionSetHash', { transitionSetHash: '0'.repeat(64) }],
    ['interfaceVersion', { interfaceVersion: 'k0.0' }],
    ['engineVersion', { engineVersion: 'vera-0.4.9' }],
  ] as const)('refuses an L2 result or a skip from another %s', (field, override) => {
    const old = evidence(evaluationKey(FULL, override));
    const blocked = gate({ evidence: [old, ...L4], decisions: [skip('L1'), skip('L3')] });
    expect(blocked.blocks.map((item) => item.reason)).toEqual(['level-unaccounted']);
    expect(blocked.blocks[0]!.message).toContain(field);
    expect(reasons({ decisions: [skip('L1'), skip('L2', override), skip('L3')] })).toEqual(['level-unaccounted']);
  });

  it('refuses a tampered lower level and an L1 replay without a behavior change', () => {
    const screened = evidence(evaluationKey(FULL));
    expect(reasons({ evidence: [screened, ...L4], decisions: [skip('L1'), skip('L3')] })).toEqual([]);
    const forged = { ...screened, body: { ...screened.body, scope: 'edited' } };
    expect(reasons({ evidence: [forged, ...L4], decisions: [skip('L1'), skip('L3')] })).toEqual(['evidence-tampered', 'level-unaccounted']);
    const same = evidence(evaluationKey(FULL, { fidelity: 'L1', engineMode: 'none' }), {
      pairs: [], behavior: { compared: 40, changed: 0, triggered: {}, samples: [] },
    });
    expect(reasons({ evidence: [same, ...L4], decisions: [skip('L2'), skip('L3')] })).toEqual(['level-failed']);
  });

  it('keeps the reason of every skipped level in the result', () => {
    expect(gate({}).skipped).toEqual(['L1', 'L2', 'L3'].map((level) => ({ level, reason: `no ${level} source` })));
  });

  it('applies the cell rate and the worst opponent to the complete regression too', () => {
    const key = evaluationKey(FULL, { panel: 'full-regression', fidelity: 'L4', engineMode: 'official', seeds: SEEDS });
    const lost = evidence(key, { ...L4[2]!.body, pairs: playPanel(key, () => ({ baseline: 'win', candidate: 'loss' })) });
    expect(reasons({ evidence: [L4[0]!, L4[1]!, lost] })).toEqual(['worst-opponent']);
  });
});

describe('completion', () => {
  const REPORT = {
    commit: COMMIT,
    dataDriven: { dataSources: ['rules.ini'], reusedApis: ['world.query'], dynamicDecisions: 'reads costs', gaps: [] as string[] },
    performance: { hotPath: 'plan', complexity: 'O(n)', callFrequency: 'each step', budgetMs: 5, regression: 'none' },
    visual: { applies: false as const, reason: 'no placement' },
  };
  const ANALYSIS = {
    analysisId: 'a', replays: [], own: { available: false as const, reason: 'none' }, enemy: { available: false as const, reason: 'none' },
    keyEvents: [], hypotheses: [], candidates: [],
  };
  const problems = (role: RtsRole, override: Partial<TowerMission> = {}) =>
    completionProblems({
      role, mission: { id: `M-${role}`, scope: ['**'], owner: 'same-name', ...override } as TowerMission,
      state: { createdAt: TOWER } as TowerState, registry: state, branchTip: COMMIT,
    });
  const deliver = (role: 'strategy' | 'counter' | 'transition' | 'validation' | 'architecture', gaps: string[] = []) => {
    if (role === 'strategy') record(role, 'rts.method-ready.v1', { method: RUSH });
    if (role === 'counter') {
      record(role, 'rts.counter-found.v1', {
        counterId: 'c', targets: ['rush'], failure: 'x', replays: [REPLAY], uniqueScenarios: [],
        reproduction: { map: 'm1', seed: 1, opponent: 'o1', engineVersion: ENGINE, steps: 'x' },
      });
    }
    if (role === 'transition') {
      for (const method of [RUSH, SIEGE]) record('strategy', 'rts.method-ready.v1', { method }, { missionId: 'M-methods' });
      record(role, 'rts.transition-found.v1', { transition: RUSH_TO_SIEGE });
    }
    if (role === 'validation') request('M-validation', TOWER, true);
    record(role, 'rts.replay-analysis.v1', { ...ANALYSIS, analysisId: `a-${role}` });
    record(role, 'rts.discipline-report.v1', { ...REPORT, dataDriven: { ...REPORT.dataDriven, gaps } });
  };
  function request(missionId: string, tower: string, settle: boolean, seeds = [1, 2]) {
    state.genomes[FULL.genomeHash] = { genome: FULL, lineage: [], repairs: [], proposedAt: '' };
    const key = evaluationKey(FULL, { seeds });
    record('validation', 'rts.evaluation-requested.v1', { key, budget: { matches: plannedMatches(key), wallClockMs: 1_000 }, priority: 50, reason: 'x' }, {
      name: 'same-name', missionId, tower,
    });
    if (!settle) return;
    const [job] = claimJobs(state, { owner: 'tower', limit: 1, graceMs: 0, now: NOW }).claimed;
    settleJob(state, { ...job!, body: evidence(job!.request.key).body, now: NOW });
  }

  it.each(['strategy', 'counter', 'transition', 'validation', 'architecture'] as const)(
    'holds back a %s worker while its blocker gap is unanswered or undelivered',
    (role) => {
      deliver(role);
      expect(problems(role)).toEqual([]);
      record(role, 'rts.architecture-gap.v1', GAP);
      expect(problems(role)).toEqual(['blocker architecture-gap "G1" is open and has no answer']);
      const answer = (status: 'accepted' | 'resolved' | 'declined') =>
        record('architecture', 'rts.architecture-gap.v1', { action: 'update', gapId: 'G1', status, resolution: 'x', commit: FIX });
      answer('accepted');
      expect(problems(role)).toEqual([expect.stringContaining('the capability is not delivered yet')]);
      answer('declined');
      expect(problems(role)).toEqual([]);
      record(role, 'rts.discipline-report.v1', { ...REPORT, dataDriven: { ...REPORT.dataDriven, gaps: ['G1'] } });
      expect(problems(role)).toEqual([expect.stringContaining('still relies on it')]);
      answer('resolved');
      expect(problems(role)).toEqual([]);
    },
  );

  it('holds back a method built on a task the kernel does not have', () => {
    deliver('strategy');
    const invented = { ...RUSH, methodId: 'sentries', subtasks: [...RUSH.subtasks, { id: 'place', task: 'place-sentry', after: [] }] };
    record('strategy', 'rts.method-ready.v1', { method: invented });
    expect(problems('strategy')).toEqual([]);
    state.kernel = KERNEL;
    expect(problems('strategy')).toEqual([expect.stringMatching(/"sentries@1" uses task\(s\) that kernel interface k0\.1 does not have: place-sentry/)]);
    expect(problems('counter')).not.toContainEqual(expect.stringContaining('place-sentry'));
  });

  it('leaves other missions out, and lets a degraded gap pass', () => {
    deliver('strategy');
    record('counter', 'rts.architecture-gap.v1', GAP);
    record('strategy', 'rts.architecture-gap.v1', { ...GAP, gapId: 'G2', level: 'degraded' });
    expect(problems('strategy')).toEqual([]);
  });

  it('holds back the worker responsible for a failure until the fix is verified', () => {
    deliver('strategy');
    record('validation', 'rts.validation-failed.v1', { ...FAILURE, responsibleMission: 'M-strategy' });
    expect(problems('strategy')).toEqual([expect.stringContaining('validation-failed "F1" is open')]);
    expect(problems('counter').join()).not.toContain('F1');
    record('strategy', 'rts.validation-resolution.v1', { action: 'fixed', failureId: 'F1', commit: FIX, resolution: 'x' });
    expect(problems('strategy')).toEqual([expect.stringContaining('no verification evidence yet')]);
  });

  it('counts only the evaluations this mission requested in this tower', () => {
    deliver('validation');
    request('M-other', TOWER, false, [5]);
    request('M-validation', 'an earlier tower', false, [6]);
    expect(problems('validation')).toEqual([]);
    request('M-validation', TOWER, false, [7]);
    expect(problems('validation')).toEqual([expect.stringContaining('1 evaluation(s) you requested')]);
  });

  it('does not accept the settled job of a worker with the same name', () => {
    request('M-other', TOWER, true, [5]);
    request('M-validation', TOWER, false, [6]);
    const own = Object.values(state.jobs).find((job) => job.requesters[0]!.missionId === 'M-validation')!;
    own.status = 'failed';
    expect(problems('validation').join()).toContain('none of your evaluations produced evidence');
  });

  it('defines every level and status', () => {
    expect(Object.fromEntries(Object.entries(ISSUE_RULES['blocker']).map(([status, rule]) => [status, [rule.completion, rule.promotion]]))).toEqual({
      open: ['deny', 'deny'], accepted: ['deny', 'deny'], resolved: ['allow', 'allow'], declined: ['allow-if-unused', 'allow'],
    });
    expect(ISSUE_RULES['degraded'].open).toEqual({ completion: 'allow', promotion: 'deny' });
  });
});

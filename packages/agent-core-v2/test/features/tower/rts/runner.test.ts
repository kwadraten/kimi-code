import { beforeEach, describe, expect, it } from 'vitest';

import { pairAresRows, parseAresRows } from '#/features/tower/rts/aresAdapter';
import {
  createGenome,
  EvaluationKeySchema,
  evaluationKeyHash,
  EvaluationRequestSchema,
  plannedMatches,
  type EvaluationKey,
  type EvidenceBody,
} from '#/features/tower/rts/contracts';
import { emptyRegistryState, type RtsRegistryState } from '#/features/tower/rts/registryState';
import {
  claimJobs,
  expireLeases,
  failJob,
  remainingBudget,
  schedulingPriority,
  settleJob,
  submitEvaluation,
} from '#/features/tower/rts/runner';
import {
  asyncHalvingDecisions,
  halvingSchedule,
  sequentialDecision,
  summarizePairs,
} from '#/features/tower/rts/statistics';

import { COMMIT, evaluationKey, library, playPanel, REPLAY } from './fixtures';

const versions = library();
const GENOME = createGenome({
  libraryHash: versions.library.libraryHash,
  transitionSetHash: versions.transitionSet.transitionSetHash,
  methods: { win: ['standard-win'] },
  transitions: [],
});
const from = (name: string, missionId?: string, tower = 't1') => ({ name, tower, ...(missionId === undefined ? {} : { missionId }) });
const NOW = new Date('2026-12-31T00:00:00.000Z');
const later = (ms: number) => new Date(NOW.getTime() + ms);

function request(override: Partial<EvaluationKey> = {}, priority = 50) {
  const key = evaluationKey(GENOME, override);
  return EvaluationRequestSchema.parse({
    key,
    budget: { matches: plannedMatches(key), wallClockMs: 1_000 },
    priority,
    reason: 'test',
  });
}

function result(key: EvaluationKey, override: Partial<EvidenceBody> = {}): EvidenceBody {
  return {
    pairs: playPanel(key, () => ({ baseline: 'loss', candidate: 'win' })),
    checks: [],
    replays: [REPLAY],
    checkpoints: [],
    engine: { version: key.engineVersion, mode: key.engineMode },
    scope: 'test panel',
    matchesPlayed: plannedMatches(key),
    wallClockMs: 500,
    ...override,
  };
}

let state: RtsRegistryState;
beforeEach(() => {
  state = emptyRegistryState();
  state.budget.limitMatches = 100;
  state.budget.limitWallClockMs = 100_000;
});
const claim = (now = NOW, limit = 1) => claimJobs(state, { owner: 'tower', limit, graceMs: 100, now });

describe('evaluation keys', () => {
  it('ignores list order and changes with every input that affects the result', () => {
    const base = evaluationKeyHash(evaluationKey(GENOME, { seeds: [1, 2], maps: ['a', 'b'] }));
    expect(evaluationKeyHash(evaluationKey(GENOME, { seeds: [2, 1, 1], maps: ['b', 'a'] }))).toBe(base);
    const changes: Partial<EvaluationKey>[] = [
      { genomeHash: '0'.repeat(64) },
      { libraryHash: '0'.repeat(64) },
      { transitionSetHash: '0'.repeat(64) },
      { baseline: 'other' },
      { botBuild: 'build-2' },
      { candidateCommit: 'b'.repeat(40) },
      { interfaceVersion: 'k0.2' },
      { engineVersion: 'vera-0.5.1' },
      { engineMode: 'approx-fast' },
      { panel: 'holdout' },
      { maps: ['a'] },
      { opponents: ['o2'] },
      { seeds: [1, 3] },
      { pairing: 'same-seed' },
      { fidelity: 'L3', engineMode: 'official' },
    ];
    const hashes = changes.map((change) => evaluationKeyHash(evaluationKey(GENOME, { seeds: [1, 2], maps: ['a', 'b'], ...change })));
    expect(new Set([base, ...hashes]).size).toBe(changes.length + 1);
  });

  it('never labels a fast engine as formal evidence', () => {
    const l4 = evaluationKey(GENOME, { fidelity: 'L4', candidateCommit: COMMIT });
    expect(EvaluationKeySchema.safeParse({ ...l4, engineMode: 'exact-fast' }).success).toBe(false);
    expect(EvaluationKeySchema.safeParse({ ...l4, engineMode: 'official' }).success).toBe(true);
    expect(EvaluationKeySchema.safeParse(evaluationKey(GENOME, { fidelity: 'L3' })).success).toBe(false);
  });
});

describe('shared Runner', () => {
  it('merges identical requests in flight and serves finished ones from the cache', () => {
    const first = submitEvaluation(state, request(), from('a'), NOW);
    expect(submitEvaluation(state, request({}, 90), from('b'), NOW)).toEqual({ jobId: first.jobId, outcome: 'merged' });
    const { claimed } = claim();
    expect(claimed).toHaveLength(1);
    expect(claimed[0]!.request.priority).toBe(90);
    expect(submitEvaluation(state, request(), from('c'), NOW).outcome).toBe('merged');
    expect(claim().claimed).toEqual([]);

    const settled = settleJob(state, { ...claimed[0]!, body: result(claimed[0]!.request.key), now: later(10) });
    expect(settled.job.requesters.map((item) => item.name)).toEqual(['a', 'b', 'c']);
    expect(submitEvaluation(state, request(), from('d'), NOW)).toEqual({
      jobId: first.jobId,
      outcome: 'cached',
      evidenceHash: settled.evidence.evidenceHash,
    });
    expect(state.runner).toEqual({ cacheHits: 1, merged: 2, avoidedMatches: 24 });
    expect(state.budget).toMatchObject({ spentMatches: 8, spentWallClockMs: 500 });
  });

  it('records a repeated settle once and refuses results from an ended lease', () => {
    submitEvaluation(state, request(), from('a'), NOW);
    const [old] = claim().claimed;
    expect(expireLeases(state, later(2_000))).toEqual([old!.jobId]);
    const [fresh] = claim(later(2_000)).claimed;
    const body = result(fresh!.request.key);
    expect(() => settleJob(state, { ...old!, body, now: later(2_100) })).toThrow(/already ended \(expired\)/);
    expect(settleJob(state, { ...fresh!, body, now: later(2_100) }).recorded).toBe(true);
    expect(settleJob(state, { ...fresh!, body, now: later(2_200) }).recorded).toBe(false);
    expect(() => settleJob(state, { ...fresh!, body: { ...body, scope: 'other' }, now: later(2_200) })).toThrow(/not recorded/);
    expect(state.budget.ledger.map((entry) => entry.outcome)).toEqual(['expired', 'settled']);
    expect(state.budget.spentMatches).toBe(16);
  });

  it('stops retrying after three attempts, and starts over when asked again', () => {
    const { jobId } = submitEvaluation(state, request(), from('a'), NOW);
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const [job] = claim().claimed;
      failJob(state, { ...job!, error: 'engine crashed', matches: 1, wallClockMs: 1, retry: true, now: NOW });
    }
    expect(state.jobs[jobId]!.status).toBe('failed');
    expect(claim().claimed).toEqual([]);
    expect(submitEvaluation(state, request(), from('a'), NOW).outcome).toBe('requeued');
    expect(claim().claimed).toHaveLength(1);
  });

  it('claims by priority and never reserves more than the budget', () => {
    submitEvaluation(state, request({ botBuild: 'low' }, 10), from('a'), NOW);
    submitEvaluation(state, request({ botBuild: 'high' }, 80), from('a'), NOW);
    submitEvaluation(state, request({ botBuild: 'big', seeds: Array.from({ length: 30 }, (_, i) => i) }, 99), from('a'), NOW);
    state.budget.limitMatches = 12;
    const { claimed, deferred } = claim(NOW, 5);
    expect(claimed.map((job) => job.request.key.botBuild)).toEqual(['high']);
    expect(deferred.map((item) => item.reason)).toEqual([
      expect.stringContaining('needs 120 matches'),
      expect.stringContaining('needs 8 matches'),
    ]);
    expect(remainingBudget(state).matches).toBe(4);
  });

  it('refuses results that do not cover the requested panel, and keeps the lease', () => {
    const l4 = request({ fidelity: 'L4', engineMode: 'official', candidateCommit: COMMIT });
    submitEvaluation(state, l4, from('a'), NOW);
    const [job] = claim().claimed;
    const { pairs } = result(l4.key);
    const settle = (body: EvidenceBody) => settleJob(state, { ...job!, body, now: NOW });
    expect(() => settle(result(l4.key, { pairs: pairs.slice(1) }))).toThrow(/1 panel cell/);
    expect(() => settle(result(l4.key, { pairs: [...pairs, pairs[0]!] }))).toThrow(/reported twice/);
    expect(() => settle(result(l4.key, { pairs: [...pairs, { ...pairs[0]!, map: 'elsewhere' }] }))).toThrow(/not in the requested panel/);
    expect(settle(result(l4.key)).recorded).toBe(true);
  });

  it('gives no priority to work whose prerequisites are missing', () => {
    const factors = { failureFrequency: 1, uncertainty: 1, uncovered: 1, transitionReuse: 1, cacheHitRate: 0, blockedDependents: 1 };
    expect(schedulingPriority({ ...factors, prerequisitesMet: false })).toBe(0);
    expect(schedulingPriority({ ...factors, prerequisitesMet: true })).toBe(100);
    expect(schedulingPriority({ ...factors, cacheHitRate: 1, prerequisitesMet: true })).toBe(95);
  });
});

describe('statistics with the Ares semantics', () => {
  const pair = (seed: number, baseline: 'win' | 'loss', candidate: 'win' | 'loss', seat: 'normal' | 'swapped' = 'normal') =>
    ({ map: 'm', opponent: 'o', seed, seat, condition: 'default', baseline, candidate }) as const;

  it('bounds the paired delta by seed clusters', () => {
    const pairs = Array.from({ length: 100 }, (_, seed) => [pair(seed, 'loss', 'win'), pair(seed, 'win', 'win', 'swapped')]).flat();
    const summary = summarizePairs(pairs);
    expect(summary).toMatchObject({ pairs: 200, gained: 100, lost: 0, delta: 0.5, seedClusters: 100 });
    expect(summary.hoeffding95![0]).toBeCloseTo(0.5 - Math.sqrt((2 * Math.log(40)) / 100), 12);
    expect(summary.hoeffding95![1]).toBeCloseTo(0.5 + Math.sqrt((2 * Math.log(40)) / 100), 12);
  });

  it('drops both seats of an invalid cell and gives no interval then', () => {
    const summary = summarizePairs([
      pair(1, 'loss', 'win'),
      { ...pair(1, 'loss', 'win', 'swapped'), candidate: 'invalid', fault: 'opponent' },
      pair(2, 'loss', 'win'),
    ]);
    expect(summary).toMatchObject({ pairs: 1, excludedCells: 1, opponentFaults: 1, delta: 1, hoeffding95: null });
  });

  it('follows the sequential stopping rule', () => {
    const decide = (value: number, samples: number) =>
      sequentialDecision(Array.from({ length: samples }, () => value), { minSamples: 8, maxSamples: 64 });
    for (let samples = 1; samples < 8; samples += 1) expect(decide(2, samples).decision).toBe('continue');
    const first = (value: number, wanted: string) =>
      Array.from({ length: 57 }, (_, index) => index + 8).find((samples) => decide(value, samples).decision === wanted);
    expect(first(2, 'accept')).toBeLessThan(64);
    expect(first(-2, 'reject')).toBeLessThan(64);
    for (let samples = 1; samples < 64; samples += 1) expect(decide(0, samples).decision).toBe('continue');
    expect(decide(0, 64).decision).toBe('reject');
    expect(() => sequentialDecision(Array.from({ length: 8 }, () => 2.5))).toThrow(RangeError);
  });

  it('plans successive halving', () => {
    expect(halvingSchedule(9, 4, 32)).toEqual([
      { round: 0, candidates: 9, budget: 4, keep: 5 },
      { round: 1, candidates: 5, budget: 8, keep: 3 },
      { round: 2, candidates: 3, budget: 16, keep: 2 },
      { round: 3, candidates: 2, budget: 32, keep: 1 },
    ]);
    expect(halvingSchedule(8, 4, 16)).toHaveLength(3);
  });

  it('advances the leaders, holds uncertain and unique candidates, and stops only the rest', () => {
    const rung = (genomeHash: string, score: number, decision: 'accept' | 'continue' | 'reject', unique: string[] = []) => ({
      genomeHash, score, decision, uniqueScenarios: unique,
    });
    const decisions = asyncHalvingDecisions([
      rung('a', 0.5, 'accept'),
      rung('b', 0.3, 'continue'),
      rung('c', 0.1, 'continue'),
      rung('d', -0.2, 'reject', ['o3@m1']),
      rung('e', -0.3, 'reject'),
    ]);
    expect(Object.fromEntries(decisions.map((item) => [item.genomeHash, item.decision]))).toEqual({
      a: 'advance', b: 'advance', c: 'hold', d: 'hold', e: 'stop',
    });
  });
});

describe('Ares adapter', () => {
  const row = (override: object = {}) => ({
    map: 'TOUR OF EGYPT.MAP', side: 'Russians', enemy_side: 'Americans', opponent: 'native-brutal',
    seed: 3, swap: false, shroud: true, outcome: 'win', diags: {}, ...override,
  });
  const lines = (...rows: object[]) => rows.map((item) => JSON.stringify(item)).join('\n');

  it('pairs rows by the Ares key and names who faulted', () => {
    const base = parseAresRows(lines(row({ outcome: 'loss' }), row({ swap: true }), row({ seed: 4 }), row({ seed: 5 })));
    const other = parseAresRows(
      JSON.stringify([
        row({ seed: 5, outcome: 'error' }),
        row({ seed: 4, outcome: 'invalid', opponent_forfeit: true }),
        row({ swap: true, outcome: 'invalid' }),
        row(),
      ]),
    );
    expect(pairAresRows(base, other)).toEqual([
      { map: 'TOUR-OF-EGYPT.MAP', opponent: 'native-brutal', seed: 3, seat: 'normal', condition: 'Russians-Americans-shroud', baseline: 'loss', candidate: 'win' },
      expect.objectContaining({ seat: 'swapped', candidate: 'invalid', fault: 'candidate' }),
      expect.objectContaining({ seed: 4, candidate: 'invalid', fault: 'opponent' }),
      expect.objectContaining({ seed: 5, candidate: 'invalid', fault: 'environment' }),
    ]);
  });

  it('reads the summary file of a league run, whose rows carry numeric sides and no shroud', () => {
    const summary = (outcome: string) => {
      const { shroud, ...played } = row({ map: 'PCOFDUNE.MAP', side: 6, enemy_side: 0, outcome, seconds: 32.47 });
      return JSON.stringify({ summary: { valid: 1 }, rows: [played], seat: 'both', shroud }, null, 2);
    };
    expect(pairAresRows(parseAresRows(summary('loss')), parseAresRows(summary('win')))).toEqual([
      { map: 'PCOFDUNE.MAP', opponent: 'native-brutal', seed: 3, seat: 'normal', condition: '6-0-shroud', baseline: 'loss', candidate: 'win' },
    ]);
  });

  it('refuses unpaired, repeated, and malformed rows', () => {
    const base = parseAresRows(lines(row()));
    expect(() => pairAresRows(base, parseAresRows(lines(row({ seed: 9 }))))).toThrow(/not paired/);
    expect(() => pairAresRows([...base, ...base], base)).toThrow(/twice/);
    expect(() => parseAresRows(lines(row({ seed: 'x' })))).toThrow(/row 1 is invalid: seed/);
  });
});

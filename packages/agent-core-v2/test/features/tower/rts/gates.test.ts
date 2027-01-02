import { describe, expect, it } from 'vitest';

import { USER_STOP_REASON } from '#/_base/utils/abort';
import type { TowerMission, TowerRosterEntry, TowerState } from '#/features/tower/protocol/index';
import {
  createEvidence,
  createGenome,
  plannedMatches,
  type Evidence,
  type EvaluationKey,
} from '#/features/tower/rts/contracts';
import { mergedBranches, planRecovery, userStoppedAgents } from '#/features/tower/rts/recovery';
import { emptyRegistryState, type RtsRunRecord } from '#/features/tower/rts/registryState';
import {
  createReleaseSnapshot,
  DEFAULT_RELEASE_POLICY,
  evaluateReleaseGate,
  type ReleaseGateInput,
} from '#/features/tower/rts/releaseGate';

import { binding, COMMIT, conformance, evaluationKey, library as fixtureLibrary, playPanel, REPLAY } from './fixtures';

const { library, transitionSet } = fixtureLibrary();
const GENOME = createGenome({
  libraryHash: library.libraryHash,
  transitionSetHash: transitionSet.transitionSetHash,
  methods: { win: ['standard-win'], open: ['fast-open'], fight: ['rush', 'siege'] },
  transitions: ['rush-to-siege'],
});
const SEEDS = Array.from({ length: 64 }, (_, seed) => seed);

function official(panel: EvaluationKey['panel'], override: Partial<EvaluationKey> = {}, body: Partial<Evidence['body']> = {}): Evidence {
  const key = evaluationKey(GENOME, {
    panel,
    fidelity: 'L4',
    engineMode: 'official',
    candidateCommit: COMMIT,
    seeds: SEEDS,
    ...override,
  });
  return createEvidence(key, {
    pairs: playPanel(key, () => ({ baseline: 'loss', candidate: 'win' })),
    checks: panel === 'full-regression' ? [{ name: 'complete-ai', passed: true, detail: '' }] : [],
    performance: { decisionP95Ms: 20, decisionMaxMs: 90, timeouts: 0 },
    replays: [REPLAY],
    checkpoints: [],
    engine: { version: key.engineVersion, mode: key.engineMode },
    scope: 'official panel',
    matchesPlayed: plannedMatches(key),
    wallClockMs: 1,
    ...body,
  });
}

function gateInput(override: Partial<ReleaseGateInput> = {}): ReleaseGateInput {
  return {
    policy: DEFAULT_RELEASE_POLICY,
    library,
    transitionSet,
    genome: GENOME,
    candidate: {
      candidateCommit: COMMIT,
      baseCommit: COMMIT,
      botBuild: 'build-1',
      baseline: 'k0',
      interfaceVersion: 'k0.1',
      engineVersion: 'vera-0.5.0',
    },
    missions: [{ missionId: 'M1', status: 'merged' }],
    commitsOffBase: [],
    evidence: [official('training'), official('holdout'), official('full-regression')],
    issues: [],
    conformance: [conformance(GENOME)],
    decisions: (['L1', 'L2', 'L3'] as const).map((level) => ({
      at: '2026-12-31T00:00:00.000Z', binding: { ...binding(GENOME), genomeHash: GENOME.genomeHash }, level, decision: 'skip' as const, reason: 'no engine snapshot', evidence: [],
    })),
    ...override,
  };
}
const reasons = (override: Partial<ReleaseGateInput>) => [
  ...new Set(evaluateReleaseGate(gateInput(override)).blocks.map((block) => block.reason)),
];

describe('RTS release gate', () => {
  it('needs a checked run of this exact build that used every method and transition', () => {
    const other = { ...conformance(GENOME).binding, botBuild: 'build-0' };
    expect(reasons({ conformance: [] })).toEqual(['runtime-unverified']);
    expect(reasons({ conformance: [conformance(GENOME, { binding: other })] })).toEqual(['runtime-unverified']);
    const partial = conformance(GENOME, { methods: ['standard-win', 'fast-open', 'rush'], transitions: [] });
    expect(evaluateReleaseGate(gateInput({ conformance: [partial] })).blocks.map((item) => item.message)).toEqual([
      expect.stringContaining('siege, rush-to-siege'),
    ]);
    const rest = conformance(GENOME, { traceHash: 'b'.repeat(64), methods: ['siege'] });
    expect(reasons({ conformance: [partial, rest] })).toEqual([]);
    const broken = conformance(GENOME, { traceHash: 'c'.repeat(64), problems: [{ event: 3, rule: 'ownership', message: 'shared army' }] });
    expect(reasons({ conformance: [conformance(GENOME), broken] })).toEqual(['runtime-unverified']);
    const input = gateInput();
    expect(evaluateReleaseGate({ ...input, conformance: [conformance(GENOME, { traceHash: 'b'.repeat(64) })] }).bindingHash)
      .not.toBe(evaluateReleaseGate(input).bindingHash);
  });

  it('opens for a merged, legal, fully evaluated candidate and snapshots it', () => {
    const input = gateInput();
    const gate = evaluateReleaseGate(input);
    expect(gate).toMatchObject({ ready: true, blocks: [] });
    const first = createReleaseSnapshot({ gateInput: input, gate, promptConfigs: [] });
    const second = createReleaseSnapshot({ gateInput: input, gate, promptConfigs: [], previous: first.snapshotId });
    expect(first.previous).toBeUndefined();
    expect(second.previous).toBe(first.snapshotId);
    expect(second.snapshotId).not.toBe(first.snapshotId);
  });

  it('needs the tower merge gate first and never fills in a lost mission', () => {
    expect(reasons({ missions: [{ missionId: 'M1', status: 'not-merged' }] })).toEqual(['mission-not-merged']);
    expect(reasons({ missions: [{ missionId: 'M1', status: 'unknown' }] })).toEqual(['mission-not-merged']);
    expect(reasons({ commitsOffBase: ['method rush'] })).toEqual(['code-not-on-base']);
  });

  it.each([
    ['candidateCommit', { candidateCommit: 'b'.repeat(40) }],
    ['engineVersion', { engineVersion: 'vera-0.5.1' }],
    ['botBuild', { botBuild: 'build-0' }],
    ['transitionSetHash', { transitionSetHash: '0'.repeat(64) }],
    ['interfaceVersion', { interfaceVersion: 'k0.0' }],
  ] as const)('treats evidence as stale when %s changed', (_field, change) => {
    const evidence = (['training', 'holdout', 'full-regression'] as const).map((panel) => official(panel, change));
    expect(reasons({ evidence })).toEqual(['evidence-stale', 'evidence-missing', 'holdout-missing', 'regression-missing']);
  });

  it('refuses tampered evidence, missing panels, and unexplained level gaps', () => {
    const training = official('training');
    const forged = { ...training, body: { ...training.body, scope: 'edited' } };
    expect(reasons({ evidence: [forged, official('holdout'), official('full-regression')] })).toEqual([
      'evidence-tampered',
      'evidence-missing',
    ]);
    expect(reasons({ evidence: [official('training')] })).toEqual(['holdout-missing', 'regression-missing']);
    expect(reasons({ decisions: [] })).toEqual(['level-unaccounted']);
  });

  it('judges strength, the worst opponent, faults, and timing', () => {
    const others = [official('holdout'), official('full-regression')];
    const played = (play: Parameters<typeof playPanel>[1], override: Partial<EvaluationKey> = {}) => {
      const key = evaluationKey(GENOME, { seeds: SEEDS, ...override });
      return official('training', override, { pairs: playPanel(key, play) });
    };
    const small = official('training', { seeds: [1, 2, 3] });
    expect(reasons({ evidence: [small, ...others] })).toEqual(['evidence-insufficient']);
    expect(reasons({ evidence: [played(({ seed }) => ({ baseline: 'loss', candidate: seed < 6 ? 'win' : 'loss' })), ...others] })).toEqual([
      'evidence-insufficient',
    ]);
    const uneven = played(
      ({ opponent }) => (opponent === 'o3' ? { baseline: 'win', candidate: 'loss' } : { baseline: 'loss', candidate: 'win' }),
      { opponents: ['o1', 'o2', 'o3', 'o4', 'o5'], seeds: SEEDS },
    );
    expect(reasons({ evidence: [uneven, ...others] })).toEqual(['worst-opponent', 'regression-failed']);
    const faulted = played(({ seed }) =>
      seed === 0 ? { baseline: 'win', candidate: 'invalid', fault: 'candidate' } : { baseline: 'loss', candidate: 'win' },
    );
    expect(reasons({ evidence: [faulted, ...others] })).toEqual(['invalid-matches', 'evidence-insufficient']);
    const slow = official('training', {}, { performance: { decisionP95Ms: 900, decisionMaxMs: 900, timeouts: 0 } });
    expect(reasons({ evidence: [slow, ...others] })).toEqual(['performance']);
  });

  it('blocks on an open blocker that concerns the candidate', () => {
    const issue = {
      issueId: 'F1', kind: 'validation-failed' as const, level: 'blocker' as const, status: 'open' as const, summary: 'stalls', subject: 'rush',
      responsible: 'strategy' as const, updates: [],
      origin: { eventId: 'e', from: 'v', tower: 't', at: '2026-12-31T00:00:00.000Z' },
    };
    expect(reasons({ issues: [issue] })).toEqual(['open-blocker']);
    expect(reasons({ issues: [{ ...issue, subject: 'unrelated' }] })).toEqual([]);
    expect(reasons({ issues: [{ ...issue, status: 'resolved' }] })).toEqual([]);
  });
});

describe('recovery matrix', () => {
  const CREATED = '2026-12-30T00:00:00.000Z';
  const USER_STOP = USER_STOP_REASON;
  const mission = (id: string, status: TowerMission['status'] = 'active') =>
    ({ id, status, branch: `feat/${id}`, owner: 'w' }) as TowerMission;
  const agent = (override: Partial<TowerRosterEntry>): TowerRosterEntry => ({
    name: 'w', agentId: 'agent-1', sessionId: 's1', kind: 'worker', missionId: 'M1', role: 'strategy', spawnedAt: CREATED, ...override,
  });
  const run = (override: Partial<RtsRunRecord> = {}) =>
    ({ sessionId: 's0', agentId: 'agent-1', name: 'old', role: 'strategy', tower: CREATED, missionId: 'M1', ...override }) as RtsRunRecord;

  function plan(input: {
    agents?: TowerRosterEntry[];
    missions?: TowerMission[];
    runs?: RtsRunRecord[];
    running?: string[];
    stopped?: string[];
    recoveredAt?: string;
    createdAt?: string;
  }) {
    return planRecovery({
      state: {
        version: 1, base: 'main', mode: 'branch', createdAt: input.createdAt ?? CREATED,
        recoveredAt: input.recoveredAt, roster: { agents: input.agents ?? [] }, missions: input.missions ?? [mission('M1')],
      } as TowerState,
      registry: { ...emptyRegistryState(), runs: input.runs ?? [] },
      runningAgentIds: new Set(input.running),
      userStoppedAgents: new Set(input.stopped),
    });
  }
  const died = { diedAt: CREATED, deathStatus: 'timed_out', deathReason: 'Timed out' };
  const stopped = { diedAt: CREATED, deathStatus: 'killed', deathReason: USER_STOP };

  it.each([
    ['running worker', agent({}), ['agent-1'], 'leave-running'],
    ['timed-out worker', agent(died), [], 'diagnose-then-resume'],
    ['idle worker that never completed', agent({}), [], 'diagnose-then-resume'],
    ['user-stopped worker', agent(stopped), [], 'ask-human'],
    ['dead reviewer', agent({ kind: 'reviewer', role: 'reviewer', missionId: undefined, reviewMissionId: 'M1', ...died }), [], 'fresh-reviewer-if-needed'],
    ['user-stopped reviewer', agent({ kind: 'reviewer', role: 'reviewer', missionId: undefined, reviewMissionId: 'M1', ...stopped }), [], 'ask-human'],
    ['finished reviewer', agent({ kind: 'reviewer', role: 'reviewer', missionId: undefined, reviewMissionId: 'M1' }), [], 'none'],
  ])('same session: %s', (_name, entry, running, action) => {
    const result = plan({ agents: [entry], running });
    expect(result.scenario).toBe('same-session');
    expect(result.steps.map((step) => step.action)).toEqual([action]);
    expect(result.steps[0]!.agentId).toBe('agent-1');
  });

  it('same session: leaves completed and closed missions alone', () => {
    for (const status of ['completed', 'merged', 'abandoned'] as const) {
      expect(plan({ agents: [agent(died)], missions: [mission('M1', status)] }).steps[0]!.action).toBe('none');
    }
  });

  it('across sessions: plans a new worker, never the retired agent id', () => {
    const result = plan({ runs: [run()] });
    expect(result.scenario).toBe('cross-session');
    expect(result.steps).toEqual([expect.objectContaining({ action: 'respawn-worker', missionId: 'M1', role: 'strategy' })]);
    expect(result.steps[0]!.agentId).toBeUndefined();
    expect(plan({ runs: [run()], missions: [mission('M1', 'merged')] }).steps).toEqual([]);
  });

  it('across sessions: remembers that the user stopped the worker', () => {
    expect(plan({ runs: [run()], stopped: ['s0/agent-1'] }).steps).toEqual([
      expect.objectContaining({ action: 'ask-human', userStopped: 'this-tower', reason: expect.stringContaining('ask in your reply') }),
    ]);
    const log = [
      `${CREATED} tower died name=a agent=agent-1 kind=worker status=killed reason=${USER_STOP} mission=M1 session=s0 pid=1`,
      `${CREATED} tower died name=b agent=agent-1 kind=worker status=failed reason=Timed out mission=M2 session=s1 pid=1`,
      `${CREATED} tower died name=c agent=agent-2 kind=worker status=killed reason=${USER_STOP} mission=M3 session=s0 pid=1`,
      `${CREATED} tower revived name=c agent=agent-2 kind=worker session=s0 pid=1`,
    ];
    expect([...userStoppedAgents(log)]).toEqual(['s0/agent-1']);
  });

  it('across sessions: remembers a reviewer the user stopped until a newer one reviewed', () => {
    const review = run({ agentId: 'agent-2', role: 'reviewer', spawnedAt: CREATED });
    const newer = run({ agentId: 'agent-3', role: 'reviewer', spawnedAt: '2026-12-30T01:00:00.000Z' });
    const completed = { missions: [mission('M1', 'completed')], stopped: ['s0/agent-2'] };
    expect(plan({ ...completed, runs: [review] })).toEqual({
      scenario: 'cross-session',
      steps: [expect.objectContaining({ action: 'ask-human', missionId: 'M1', role: 'reviewer', userStopped: 'this-tower' })],
    });
    expect(plan({ ...completed, runs: [review, newer] }).steps).toEqual([]);
    expect(plan({ ...completed, runs: [review], missions: [mission('M1', 'merged')] }).steps).toEqual([]);
  });

  it('across sessions: keeps an old run apart from a new agent that got the same id', () => {
    const result = plan({
      agents: [agent({ missionId: 'M2' })],
      missions: [mission('M1'), mission('M2')],
      runs: [run()],
      running: ['agent-1'],
      stopped: ['s1/agent-1'],
    });
    expect(result.steps.map((step) => [step.action, step.missionId])).toEqual([
      ['leave-running', 'M2'],
      ['respawn-worker', 'M1'],
    ]);
  });

  it('after a state loss: reconciles and invents no completion', () => {
    const result = plan({ recoveredAt: CREATED, createdAt: '2026-12-31T00:00:00.000Z', missions: [], runs: [run()] });
    expect(result.scenario).toBe('state-lost');
    expect(result.steps.map((step) => step.action)).toEqual(['reconcile', 'ask-human']);
  });

  it('after a state loss followed by a fresh init: still reports the earlier runs', () => {
    const fresh = { createdAt: '2026-12-31T00:00:00.000Z', missions: [] };
    const result = plan({ ...fresh, runs: [run({ branch: 'feat/a' }), run({ agentId: 'agent-2', role: 'reviewer' })], stopped: ['s0/agent-1'] });
    expect(result.scenario).toBe('state-lost');
    expect(result.steps.map((step) => step.action)).toEqual(['reconcile', 'ask-human']);
    expect(result.steps[1]!.reason).toMatch(/the user stopped this strategy agent.*feat\/a/);
    expect(plan({ ...fresh, runs: [run({ branch: 'feat/a', outcome: 'merged' })] })).toEqual({ scenario: 'same-session', steps: [] });
  });

  it('after a state loss: drops earlier runs once new work starts, except what the user stopped', () => {
    const fresh = { createdAt: '2026-12-31T00:00:00.000Z', missions: [] };
    const next = (role: RtsRunRecord['role']) => run({ sessionId: 's1', tower: fresh.createdAt, role, missionId: 'M9' });
    expect(plan({ ...fresh, runs: [run(), next('counter')] }).steps).toEqual([]);
    expect(plan({ ...fresh, recoveredAt: fresh.createdAt, runs: [run(), next('counter')] }).steps).toEqual([]);
    const stoppedRun = run({ outcome: 'user-stopped' });
    expect(plan({ ...fresh, runs: [stoppedRun, next('counter')] }).steps.map((step) => step.action)).toEqual(['reconcile', 'ask-human']);
    expect(plan({ ...fresh, runs: [stoppedRun, next('strategy')] }).steps).toEqual([]);
    expect(plan({ ...fresh, runs: [{ ...stoppedRun, userDecidedAt: CREATED }, next('counter')] }).steps).toEqual([]);
  });

  it('reads merged branches from the activity log', () => {
    expect(mergedBranches([
      '2027-01-01T00:00:00.000Z tower merge branch=feat/a base=main merge_commit=1234567',
      '2027-01-01T00:00:00.000Z tower merge.noop branch=feat/b kind=survey',
      '2027-01-01T00:00:00.000Z tower merge.blocked branch=feat/c reason=dirty',
    ])).toEqual(new Set(['feat/a', 'feat/b']));
  });
});

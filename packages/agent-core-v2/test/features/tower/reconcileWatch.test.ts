import { describe, expect, it } from 'vitest';

import { USER_STOP_REASON, userCancellationReason } from '#/_base/utils/abort';
import {
  collectTowerReconcileGaps,
  type TowerReconcileLoopView,
} from '#/features/tower/reconcileWatch';
import type {
  TowerMission,
  TowerRosterEntry,
  TowerState,
} from '#/features/tower/protocol/types';

function mission(overrides: Partial<TowerMission> = {}): TowerMission {
  return {
    id: 'M1',
    title: 'build thing',
    slug: 'build-thing',
    kind: 'build',
    scope: ['src/thing/**'],
    branch: 'feat/build-thing',
    worktree: 'wt-1',
    deps: [],
    status: 'completed',
    tasks: [{ text: 'implement', done: true }],
    notes: [],
    blockers: [],
    ...overrides,
  };
}

function reviewer(overrides: Partial<TowerRosterEntry> = {}): TowerRosterEntry {
  return {
    name: 'r1',
    agentId: 'agent-r1',
    kind: 'reviewer',
    reviewTarget: 'feat/build-thing',
    reviewMissionId: 'M1',
    spawnedAt: '2026-12-24T00:00:00.000Z',
    ...overrides,
  };
}

function collect(input: {
  mission: TowerMission;
  allMissions?: TowerMission[];
  roster?: TowerRosterEntry[];
  hasReviewFor?: (candidate: TowerMission) => boolean;
  alerted?: ReadonlySet<string>;
  running?: ReadonlySet<string>;
}) {
  const target = input.mission;
  const state: TowerState = {
    version: 1,
    base: 'main',
    mode: 'branch',
    createdAt: '2026-12-24T00:00:00.000Z',
    roster: { agents: input.roster ?? [] },
    missions: [target, ...(input.allMissions ?? [])],
  };
  const idleView: TowerReconcileLoopView = { idle: true, fingerprint: '1:1' };
  return collectTowerReconcileGaps({
    state,
    runningAgentIds: input.running ?? new Set(),
    loopView: () => idleView,
    hasReviewBy: () => true,
    hasReviewFor: input.hasReviewFor ?? (() => false),
    alerted: input.alerted ?? new Set(),
  });
}

describe('collectTowerReconcileGaps unassigned review', () => {
  it('reports a completed build mission that has no reviewer assigned and no review', () => {
    const gaps = collect({ mission: mission() });
    const unassigned = gaps.filter((gap) => gap.key.includes('unassigned-review'));
    expect(unassigned).toHaveLength(1);
    expect(unassigned[0]).toMatchObject({
      agentId: 'mission:M1:unassigned-review',
      missionId: 'M1',
    });
    expect(unassigned[0]!.subject).toContain('M1');
    expect(unassigned[0]!.subject).toContain('spawn a reviewer');
  });

  it('is not reported once alerted for the same key, and re-arms when mission notes grow', () => {
    const target = mission({ notes: ['completion report'] });
    const first = collect({ mission: target });
    const key = first.find((gap) => gap.key.includes('unassigned-review'))!.key;
    expect(collect({ mission: target, alerted: new Set([key]) }).some((g) => g.key === key)).toBe(false);
    expect(
      collect({ mission: { ...target, notes: [...target.notes, 'update'] }, alerted: new Set([key]) })
        .some((g) => g.key.includes('unassigned-review')),
    ).toBe(true);
  });

  it('skips missions that already have a reviewer in roster or a review on disk', () => {
    expect(collect({ mission: mission(), roster: [reviewer()] })).toEqual([]);
    expect(
      collect({
        mission: mission(),
        roster: [reviewer({ reviewMissionId: undefined })],
      }),
    ).toEqual([]);
    expect(collect({ mission: mission(), hasReviewFor: () => true })).toEqual([]);
  });

  it('skips non-completed and non-build missions, blockers, open tasks, and unmerged dependencies', () => {
    for (const status of ['planned', 'active', 'blocked', 'paused', 'merged', 'abandoned'] as const) {
      expect(collect({ mission: mission({ status }) })).toEqual([]);
    }
    expect(collect({ mission: mission({ kind: 'survey' }) })).toEqual([]);
    expect(collect({ mission: mission({ blockers: ['waiting on api'] }) })).toEqual([]);
    expect(
      collect({ mission: mission({ tasks: [{ text: 'todo', done: false }] }) }),
    ).toEqual([]);
    expect(
      collect({
        mission: mission({
          tasks: [{ text: 'dropped', done: false, dropped: true }],
        }),
      }).some((g) => g.key.includes('unassigned-review')),
    ).toBe(true);

    const openDep = mission({ id: 'M0', branch: 'feat/dep', status: 'active' });
    expect(collect({ mission: mission({ deps: ['M0'] }), allMissions: [openDep] })).toEqual([]);
    const mergedDep = mission({ id: 'M0', branch: 'feat/dep', status: 'merged' });
    expect(
      collect({ mission: mission({ deps: ['M0'] }), allMissions: [mergedDep] }).some((g) =>
        g.key.includes('unassigned-review'),
      ),
    ).toBe(true);
  });
});

describe('collectTowerReconcileGaps dead worker', () => {
  it.each([
    ['provider blew up', 1],
    [USER_STOP_REASON, 0],
    [userCancellationReason().message, 0],
  ])('wakes the tower for a worker that ended with "%s": %i', (deathReason, count) => {
    const worker: TowerRosterEntry = {
      name: 'w1', agentId: 'agent-w1', kind: 'worker', missionId: 'M1', spawnedAt: '2026-12-24T00:00:00.000Z',
      diedAt: '2026-12-24T01:00:00.000Z', deathStatus: 'killed', deathReason,
    };
    expect(collect({ mission: mission({ status: 'active', owner: 'w1' }), roster: [worker] })).toHaveLength(count);
  });
});

describe('collectTowerReconcileGaps unclosed survey', () => {
  const survey = mission({ kind: 'survey' });
  const surveyor = (overrides: Partial<TowerRosterEntry> = {}): TowerRosterEntry => ({
    name: 'w1',
    agentId: 'agent-w1',
    kind: 'worker',
    missionId: 'M1',
    role: 'architecture',
    spawnedAt: '2026-12-24T00:00:00.000Z',
    ...overrides,
  });

  it('reports a completed research survey once its worker has finished', () => {
    const roster = [surveyor()];
    expect(collect({ mission: survey, roster, running: new Set(['agent-w1']) })).toEqual([]);
    const [gap] = collect({ mission: survey, roster });
    expect(gap).toMatchObject({ missionId: 'M1', subject: expect.stringContaining('tower.merge') });
    expect(collect({ mission: survey, roster, alerted: new Set([gap!.key]) })).toEqual([]);
  });

  it('leaves surveys without a role, blocked surveys, and surveys the user stopped alone', () => {
    expect(collect({ mission: survey, roster: [surveyor({ role: undefined })] })).toEqual([]);
    expect(collect({ mission: { ...survey, blockers: ['waiting'] }, roster: [surveyor()] })).toEqual([]);
    const stopped = surveyor({ diedAt: '2026-12-24T01:00:00.000Z', deathReason: userCancellationReason().message });
    expect(collect({ mission: survey, roster: [stopped] })).toEqual([]);
  });
});

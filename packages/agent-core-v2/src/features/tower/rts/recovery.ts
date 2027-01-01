import { isUserStopReason } from '#/_base/utils/abort';

import type { TowerStore } from '../protocol/store';
import type { TowerMission, TowerRosterEntry, TowerState } from '../protocol/types';
import { RtsRegistry } from './registry';
import type { RtsRegistryState, RtsRunRecord } from './registryState';

export type RecoveryScenario = 'same-session' | 'cross-session' | 'state-lost';

export type RecoveryAction =
  | 'none'
  | 'leave-running'
  | 'diagnose-then-resume'
  | 'respawn-worker'
  | 'fresh-reviewer-if-needed'
  | 'ask-human'
  | 'reconcile';

export interface RecoveryStep {
  readonly action: RecoveryAction;
  readonly agent?: string;
  readonly agentId?: string;
  readonly missionId?: string;
  readonly role?: string;
  readonly userStopped?: 'this-tower' | 'lost-tower';
  readonly reason: string;
}

export interface RecoveryPlan {
  readonly scenario: RecoveryScenario;
  readonly steps: readonly RecoveryStep[];
}

export interface RecoveryInput {
  readonly state: TowerState;
  readonly registry: RtsRegistryState;
  readonly runningAgentIds: ReadonlySet<string>;
  readonly userStoppedAgents: ReadonlySet<string>;
}

export const ASK_ABOUT_STOP =
  'ask in your reply whether to restart it, then end your turn, in auto mode too; a general request to continue does not answer this, and until the user answers, leave its branch and worktree alone';

export function agentKey(sessionId: string | undefined, agentId: string): string {
  return `${sessionId ?? ''}/${agentId}`;
}

function isClosed(mission: TowerMission | undefined): boolean {
  return mission?.status === 'merged' || mission?.status === 'abandoned';
}

function rosterStep(entry: TowerRosterEntry, input: RecoveryInput): RecoveryStep {
  const { state, runningAgentIds } = input;
  const missionId = entry.missionId ?? entry.reviewMissionId;
  const mission = state.missions.find((candidate) => candidate.id === missionId);
  const base = { agent: entry.name, agentId: entry.agentId, missionId, role: entry.role };
  if (runningAgentIds.has(entry.agentId)) {
    return { ...base, action: 'leave-running', reason: 'the agent is running; send it a message instead of starting another one' };
  }
  if (entry.diedAt !== undefined && isUserStopReason(entry.deathReason)) {
    return {
      ...base,
      action: 'ask-human',
      userStopped: 'this-tower',
      reason: 'the user stopped this agent, so it is never resumed, reassigned, or replaced without the user asking',
    };
  }
  if (isClosed(mission)) return { ...base, action: 'none', reason: `mission ${missionId ?? ''} is closed` };
  if (entry.kind === 'reviewer') {
    if (entry.diedAt === undefined) return { ...base, action: 'none', reason: 'the reviewer finished; reviewers are one-shot' };
    return {
      ...base,
      action: 'fresh-reviewer-if-needed',
      reason: `the reviewer died (${entry.deathStatus ?? 'unknown'}: ${entry.deathReason ?? 'no reason recorded'}); after diagnosis, spawn a new reviewer only if the mission still needs a review`,
    };
  }
  if (mission?.status === 'completed') return { ...base, action: 'none', reason: `mission ${mission.id} is completed` };
  if (entry.diedAt !== undefined) {
    return {
      ...base,
      action: 'diagnose-then-resume',
      reason: `check deathStatus "${entry.deathStatus ?? 'unknown'}", the reason "${entry.deathReason ?? 'none recorded'}", and the task state first; resume the same agent id for a transient cause, and fix or escalate a systematic one`,
    };
  }
  return { ...base, action: 'diagnose-then-resume', reason: 'the worker is idle without completing its mission; read its last turn, then resume the same agent id' };
}

export function userStoppedAgents(activityLog: readonly string[]): Set<string> {
  const stopped = new Set<string>();
  for (const line of activityLog) {
    const agent = /^\S+ \S+ (died|revived) .*?\bagent=(\S+)/.exec(line);
    if (agent === null) continue;
    const key = agentKey(/.* session=(\S+)/.exec(line)?.[1], agent[2]!);
    if (agent[1] === 'revived') stopped.delete(key);
    else if (isUserStopReason(/ reason=(.*?)(?: (?:mission|target|session|pid|ref)=|$)/.exec(line)?.[1])) stopped.add(key);
  }
  return stopped;
}

export function mergedBranches(activityLog: readonly string[]): Set<string> {
  return new Set(activityLog.flatMap((line) => /^\S+ \S+ merge(?:\.noop)? .*?\bbranch=(\S+)/.exec(line)?.[1] ?? []));
}

function stoppedByUser(run: RtsRunRecord, input: RecoveryInput): boolean {
  return run.outcome === 'user-stopped' || input.userStoppedAgents.has(agentKey(run.sessionId, run.agentId));
}

function lostRuns(runs: readonly RtsRunRecord[], input: RecoveryInput): RtsRunRecord[] {
  const { state, registry } = input;
  const current = registry.runs.filter((run) => run.tower === state.createdAt);
  const open = runs.filter((run) => {
    if (run.tower === state.createdAt || run.outcome === 'merged' || run.userDecidedAt !== undefined) return false;
    const stopped = stoppedByUser(run, input);
    if (run.role === 'reviewer' && !stopped) return false;
    return !current.some((other) => !stopped || other.role === run.role);
  });
  return [...new Map(open.map((run) => [`${run.tower}/${run.missionId ?? run.name}/${run.role}`, run])).values()];
}

export function planRecovery(input: RecoveryInput): RecoveryPlan {
  const { state, registry } = input;
  const listed = new Set(state.roster.agents.map((entry) => agentKey(entry.sessionId, entry.agentId)));
  const runs = registry.runs.filter((run) => !listed.has(agentKey(run.sessionId, run.agentId)));
  const steps = state.roster.agents.map((entry) => rosterStep(entry, input));
  const retired = runs.filter((run) => run.tower === state.createdAt && run.role !== 'reviewer');
  const steppedMissions = new Set(state.roster.agents.map((entry) => entry.missionId));
  const respawn = [...new Map(retired.map((run) => [run.missionId, run])).values()].flatMap((run): RecoveryStep[] => {
    const mission = state.missions.find((candidate) => candidate.id === run.missionId);
    if (mission === undefined || steppedMissions.has(mission.id) || isClosed(mission) || mission.status === 'completed') return [];
    const base = { agent: run.name, missionId: mission.id, role: run.role };
    if (stoppedByUser(run, input)) {
      return [
        {
          ...base,
          action: 'ask-human',
          userStopped: 'this-tower',
          reason: `the user stopped this worker in an earlier session, so its mission is not reassigned without the user asking: ${ASK_ABOUT_STOP}`,
        },
      ];
    }
    return [
      {
        ...base,
        action: 'respawn-worker',
        reason: `an earlier session ran this mission and its roster entry is retired; its agent context cannot be resumed, so check branch ${mission.branch} and the RTS registry, then spawn a new worker`,
      },
    ];
  });
  const stoppedReviews = runs.flatMap((run): RecoveryStep[] => {
    if (run.tower !== state.createdAt || run.role !== 'reviewer' || !stoppedByUser(run, input)) return [];
    const mission = state.missions.find((candidate) => candidate.id === run.missionId);
    if (mission === undefined || isClosed(mission)) return [];
    const replaced = registry.runs.some(
      (other) =>
        other.role === 'reviewer' &&
        other.tower === run.tower &&
        other.missionId === run.missionId &&
        other.spawnedAt > run.spawnedAt,
    );
    if (replaced) return [];
    return [
      {
        action: 'ask-human',
        agent: run.name,
        missionId: mission.id,
        role: run.role,
        userStopped: 'this-tower',
        reason: `the user stopped this reviewer in an earlier session, so no new reviewer replaces it without the user asking: ${ASK_ABOUT_STOP}`,
      },
    ];
  });
  const lost = lostRuns(runs, input);
  const restarted = registry.runs.some((run) => run.tower === state.createdAt);
  if (lost.length > 0 || (state.recoveredAt !== undefined && !restarted)) {
    return {
      scenario: 'state-lost',
      steps: [
        ...steps,
        {
          action: 'reconcile',
          reason: `the tower state was ${state.recoveredAt === undefined ? `created again at ${state.createdAt}` : `recovered at ${state.recoveredAt}`} without its history; compare Git branches, the activity log, and the RTS registry, then plan again — completion, reviews, and acceptance stay unrecorded until they happen again`,
        },
        ...lost.map((run) => lostRunStep(run, input)),
        ...respawn,
        ...stoppedReviews,
      ],
    };
  }
  return {
    scenario: retired.length > 0 || stoppedReviews.length > 0 ? 'cross-session' : 'same-session',
    steps: [...steps, ...respawn, ...stoppedReviews],
  };
}

function lostRunStep(run: RtsRunRecord, input: RecoveryInput): RecoveryStep {
  const branch = run.branch === undefined ? '' : ` Its branch was ${run.branch}.`;
  const stopped = stoppedByUser(run, input);
  return {
    action: 'ask-human',
    agent: run.name,
    missionId: run.missionId,
    role: run.role,
    ...(stopped ? { userStopped: 'lost-tower' } : {}),
    reason: stopped
      ? `the user stopped this ${run.role} agent before the tower state was lost, so its work is not reassigned without the user asking: ${ASK_ABOUT_STOP}.${branch}`
      : `this ${run.role} run belongs to the lost tower state; nothing shows whether its mission was completed, reviewed, or stopped by the user.${branch}`,
  };
}

export async function keepRunOutcomes(store: TowerStore): Promise<void> {
  const registry = new RtsRegistry(store);
  if (!registry.exists() || (await store.isInitialized())) return;
  const activityLog = await store.recentLog(Number.MAX_SAFE_INTEGER);
  const stopped = userStoppedAgents(activityLog);
  const merged = mergedBranches(activityLog);
  await registry
    .update((draft) => {
      for (const run of draft.runs) {
        if (run.outcome !== undefined) continue;
        if (run.branch !== undefined && merged.has(run.branch)) run.outcome = 'merged';
        else if (stopped.has(agentKey(run.sessionId, run.agentId))) run.outcome = 'user-stopped';
      }
    })
    .catch(() => undefined);
}

export function settleLostStops(registry: RtsRegistryState, tower: string, decidedAt: string): void {
  for (const run of registry.runs) {
    if (run.tower !== tower && run.outcome === 'user-stopped') run.userDecidedAt ??= decidedAt;
  }
}

export async function readRecovery(
  store: TowerStore,
  runningAgentIds: ReadonlySet<string>,
): Promise<RecoveryPlan | undefined> {
  const registry = new RtsRegistry(store);
  if (!registry.exists()) return undefined;
  const activityLog = await store.recentLog(Number.MAX_SAFE_INTEGER);
  return planRecovery({
    state: await store.load(),
    registry: await registry.load(),
    runningAgentIds,
    userStoppedAgents: userStoppedAgents(activityLog),
  });
}

export async function pendingRecovery(
  store: TowerStore,
  runningAgentIds: ReadonlySet<string>,
): Promise<readonly RecoveryStep[]> {
  try {
    const plan = await readRecovery(store, runningAgentIds);
    return plan?.steps.filter((step) => step.action !== 'none' && step.action !== 'leave-running') ?? [];
  } catch (error) {
    return [{ action: 'ask-human', reason: `the RTS records cannot be read: ${error instanceof Error ? error.message : String(error)}` }];
  }
}

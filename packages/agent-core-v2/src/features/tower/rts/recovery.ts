import type { TowerMission, TowerRosterEntry, TowerState } from '../protocol/types';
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
  readonly userStopReason: string;
  readonly userStoppedAgents: ReadonlySet<string>;
}

export function agentKey(sessionId: string | undefined, agentId: string): string {
  return `${sessionId ?? ''}/${agentId}`;
}

function isClosed(mission: TowerMission | undefined): boolean {
  return mission?.status === 'merged' || mission?.status === 'abandoned';
}

function rosterStep(entry: TowerRosterEntry, input: RecoveryInput): RecoveryStep {
  const { state, runningAgentIds, userStopReason } = input;
  const missionId = entry.missionId ?? entry.reviewMissionId;
  const mission = state.missions.find((candidate) => candidate.id === missionId);
  const base = { agent: entry.name, agentId: entry.agentId, missionId, role: entry.role };
  if (runningAgentIds.has(entry.agentId)) {
    return { ...base, action: 'leave-running', reason: 'the agent is running; send it a message instead of starting another one' };
  }
  if (entry.diedAt !== undefined && entry.deathReason?.trim() === userStopReason) {
    return { ...base, action: 'ask-human', reason: 'the user stopped this agent, so it is never resumed, reassigned, or replaced without the user asking' };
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

export function userStoppedAgents(activityLog: readonly string[], userStopReason: string): Set<string> {
  const reason = ` reason=${userStopReason.replaceAll(/\s+/g, ' ').slice(0, 200)}`;
  const stopped = new Set<string>();
  for (const line of activityLog) {
    const agent = /^\S+ \S+ (died|revived) .*?\bagent=(\S+)/.exec(line);
    if (agent === null) continue;
    const key = agentKey(/.* session=(\S+)/.exec(line)?.[1], agent[2]!);
    if (agent[1] === 'revived') stopped.delete(key);
    else if (line.includes(reason)) stopped.add(key);
  }
  return stopped;
}

export function planRecovery(input: RecoveryInput): RecoveryPlan {
  const { state, registry } = input;
  const listed = new Set(state.roster.agents.map((entry) => agentKey(entry.sessionId, entry.agentId)));
  const runs = registry.runs.filter((run) => !listed.has(agentKey(run.sessionId, run.agentId)));
  const steps = state.roster.agents.map((entry) => rosterStep(entry, input));
  if (state.recoveredAt !== undefined) {
    const lost = runs.filter((run) => run.tower !== state.createdAt);
    return {
      scenario: 'state-lost',
      steps: [
        ...steps,
        {
          action: 'reconcile',
          reason: `the tower state was recovered at ${state.recoveredAt} without its history; compare Git branches, the activity log, and the RTS registry, then plan again — completion, reviews, and acceptance stay unrecorded until they happen again`,
        },
        ...lost.map((run) => lostRunStep(run)),
      ],
    };
  }
  const retired = runs.filter((run) => run.tower === state.createdAt && run.role !== 'reviewer');
  const steppedMissions = new Set(state.roster.agents.map((entry) => entry.missionId));
  const respawn = [...new Map(retired.map((run) => [run.missionId, run])).values()].flatMap((run): RecoveryStep[] => {
    const mission = state.missions.find((candidate) => candidate.id === run.missionId);
    if (mission === undefined || steppedMissions.has(mission.id) || isClosed(mission) || mission.status === 'completed') return [];
    const base = { agent: run.name, missionId: mission.id, role: run.role };
    if (input.userStoppedAgents.has(agentKey(run.sessionId, run.agentId))) {
      return [
        {
          ...base,
          action: 'ask-human',
          reason: 'the user stopped this worker in an earlier session, so its mission is not reassigned without the user asking',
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
  return {
    scenario: retired.length > 0 ? 'cross-session' : 'same-session',
    steps: [...steps, ...respawn],
  };
}

function lostRunStep(run: RtsRunRecord): RecoveryStep {
  return {
    action: 'ask-human',
    agent: run.name,
    missionId: run.missionId,
    role: run.role,
    reason: `this ${run.role} run belongs to the lost tower state; nothing shows whether its mission was completed, reviewed, or stopped by the user`,
  };
}

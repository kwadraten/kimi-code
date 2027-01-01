import { isTowerAgentStoppedByUser } from '../reconcileWatch';
import type { TowerRosterEntry, TowerState } from '../protocol/types';
import { ASK_ABOUT_STOP, type RecoveryStep } from './recovery';

export interface UserTurns {
  readonly lastUserPromptAt?: string | undefined;
  readonly startedAt?: string | undefined;
  readonly userStopsShownAt?: string | undefined;
}

export interface ContinuityInput extends UserTurns {
  readonly state: TowerState;
}

export interface AssignmentTarget {
  readonly kind: TowerRosterEntry['kind'];
  readonly missionId?: string | undefined;
  readonly worktree?: string | undefined;
}

function sharesWork(entry: TowerRosterEntry, target: AssignmentTarget): boolean {
  return (
    entry.kind === 'worker' &&
    ((entry.missionId !== undefined && entry.missionId === target.missionId) ||
      (entry.worktree !== undefined && entry.worktree === target.worktree))
  );
}

function awaitsUser(entry: TowerRosterEntry, input: ContinuityInput): boolean {
  if (entry.diedAt === undefined || !isTowerAgentStoppedByUser(entry)) return false;
  const earlier = input.startedAt !== undefined && entry.diedAt < input.startedAt;
  return !wroteSince(input, earlier ? input.userStopsShownAt : entry.diedAt);
}

function wroteSince(turns: UserTurns, since: string | undefined): boolean {
  return since !== undefined && turns.lastUserPromptAt !== undefined && turns.lastUserPromptAt >= since;
}

export function earlierStop(target: AssignmentTarget, steps: readonly RecoveryStep[]): RecoveryStep | undefined {
  return steps.find(
    (step) =>
      step.userStopped !== undefined &&
      step.agentId === undefined &&
      (step.role === 'reviewer') === (target.kind === 'reviewer') &&
      (step.userStopped === 'lost-tower' || step.missionId === target.missionId),
  );
}

export function earlierStopProblem(step: RecoveryStep, turns: UserTurns): string | undefined {
  if (wroteSince(turns, turns.userStopsShownAt)) return undefined;
  return `the user stopped ${step.role ?? 'agent'} "${step.agent ?? ''}" before this session, and has not written since you learned of it — ${ASK_ABOUT_STOP}`;
}

export function resumeProblem(
  entry: TowerRosterEntry,
  input: ContinuityInput & { readonly runningAgentIds: () => ReadonlySet<string> },
): string | undefined {
  if (entry.role === undefined) return undefined;
  if (entry.kind === 'reviewer') {
    return `RTS reviewer "${entry.name}" is one-shot and is never resumed — spawn a fresh reviewer with a new name if the mission still needs a review`;
  }
  if (awaitsUser(entry, input)) {
    return `the user stopped "${entry.name}" and has not written since — leave it stopped: ${ASK_ABOUT_STOP}`;
  }
  const running = input.runningAgentIds();
  const rival = input.state.roster.agents.find(
    (other) =>
      other.agentId !== entry.agentId &&
      other.diedAt === undefined &&
      running.has(other.agentId) &&
      sharesWork(other, entry),
  );
  if (rival === undefined) return undefined;
  return `worker "${rival.name}" (agent_id: ${rival.agentId}) is running on the mission and worktree of "${entry.name}" — two live workers would race in one worktree; send "${rival.name}" a message instead`;
}

export function assignmentProblem(target: AssignmentTarget, input: ContinuityInput): string | undefined {
  const stopped = input.state.roster.agents.findLast(
    (entry) =>
      entry.role !== undefined &&
      (target.kind === 'worker'
        ? sharesWork(entry, target)
        : entry.kind === 'reviewer' &&
          entry.reviewMissionId !== undefined &&
          entry.reviewMissionId === target.missionId),
  );
  if (stopped === undefined || !awaitsUser(stopped, input)) return undefined;
  return `the user stopped ${stopped.kind} "${stopped.name}" on mission ${target.missionId ?? ''} and has not written since — do not replace it: ${ASK_ABOUT_STOP}`;
}

export function concurrentAssignmentProblem(
  target: AssignmentTarget & { readonly role?: string | undefined },
  before: TowerState,
  current: TowerState,
): string | undefined {
  if (target.kind !== 'worker') return undefined;
  const known = new Set(before.roster.agents.map((entry) => entry.agentId));
  const rival = current.roster.agents.find(
    (entry) =>
      !known.has(entry.agentId) &&
      entry.diedAt === undefined &&
      sharesWork(entry, target) &&
      (target.role !== undefined || entry.role !== undefined),
  );
  if (rival === undefined) return undefined;
  return `mission ${target.missionId ?? ''} was given to worker "${rival.name}" (agent_id: ${rival.agentId}) while this spawn was being prepared — no second worker was started`;
}

import { isTowerAgentStoppedByUser } from '../reconcileWatch';
import type { TowerRosterEntry, TowerState } from '../protocol/types';

export interface ContinuityInput {
  readonly state: TowerState;
  readonly lastUserPromptAt?: string | undefined;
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
  return input.lastUserPromptAt === undefined || input.lastUserPromptAt <= entry.diedAt;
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
    return `the user stopped "${entry.name}" and has not written since — leave it stopped and ask the user what to do`;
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
  return `the user stopped ${stopped.kind} "${stopped.name}" on mission ${target.missionId ?? ''} and has not written since — do not replace it; ask the user what to do`;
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

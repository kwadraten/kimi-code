import type { TowerAgentKind, TowerRosterEntry } from '../protocol/types';
import { TOWER_WORKER_EXECUTION_TOOL_NAMES } from '../tower';

export const RTS_WORKER_ROLES = ['architecture', 'strategy', 'counter', 'transition', 'validation'] as const;
export const RTS_ROLES = [...RTS_WORKER_ROLES, 'reviewer'] as const;
export type RtsWorkerRole = (typeof RTS_WORKER_ROLES)[number];
export type RtsRole = (typeof RTS_ROLES)[number];

export const RTS_EVENT_TYPES = [
  'rts.method-ready.v1',
  'rts.counter-found.v1',
  'rts.transition-found.v1',
  'rts.architecture-gap.v1',
  'rts.replay-analysis.v1',
  'rts.discipline-report.v1',
  'rts.genome-proposed.v1',
  'rts.evaluation-requested.v1',
  'rts.evaluation-completed.v1',
  'rts.validation-failed.v1',
  'rts.validation-resolution.v1',
  'rts.release-promoted.v1',
] as const;
export type RtsEventType = (typeof RTS_EVENT_TYPES)[number];

export interface RtsRoleDefinition {
  readonly title: string;
  readonly deliverables: readonly RtsEventType[];
  readonly events: readonly RtsEventType[];
  readonly analysesMatches: boolean;
  readonly disallowedTools: readonly string[];
}

const SHARED_EVENTS: readonly RtsEventType[] = [
  'rts.architecture-gap.v1',
  'rts.replay-analysis.v1',
  'rts.discipline-report.v1',
  'rts.evaluation-requested.v1',
  'rts.validation-resolution.v1',
];
const SCHEDULING_TOOLS = ['CronCreate', 'CronDelete', 'CronList'] as const;

export const RTS_ROLE_DEFINITIONS: Readonly<Record<RtsRole, RtsRoleDefinition>> = {
  architecture: {
    title: 'architecture worker',
    deliverables: [],
    events: SHARED_EVENTS,
    analysesMatches: false,
    disallowedTools: SCHEDULING_TOOLS,
  },
  strategy: {
    title: 'strategy worker',
    deliverables: ['rts.method-ready.v1'],
    events: [...SHARED_EVENTS, 'rts.method-ready.v1'],
    analysesMatches: true,
    disallowedTools: SCHEDULING_TOOLS,
  },
  counter: {
    title: 'counter-strategy worker',
    deliverables: ['rts.counter-found.v1'],
    events: [...SHARED_EVENTS, 'rts.counter-found.v1', 'rts.method-ready.v1'],
    analysesMatches: true,
    disallowedTools: SCHEDULING_TOOLS,
  },
  transition: {
    title: 'transition worker',
    deliverables: ['rts.transition-found.v1'],
    events: [...SHARED_EVENTS, 'rts.transition-found.v1'],
    analysesMatches: true,
    disallowedTools: SCHEDULING_TOOLS,
  },
  validation: {
    title: 'validation worker',
    deliverables: ['rts.evaluation-requested.v1'],
    events: [...SHARED_EVENTS, 'rts.validation-failed.v1'],
    analysesMatches: true,
    disallowedTools: SCHEDULING_TOOLS,
  },
  reviewer: {
    title: 'reviewer',
    deliverables: [],
    events: ['rts.architecture-gap.v1', 'rts.validation-failed.v1'],
    analysesMatches: false,
    disallowedTools: [...SCHEDULING_TOOLS, 'Edit', 'Write'],
  },
};

export const RTS_TOWER_EVENTS: readonly RtsEventType[] = [
  'rts.architecture-gap.v1',
  'rts.evaluation-requested.v1',
  'rts.validation-failed.v1',
];

export function isRtsRole(value: string | undefined): value is RtsRole {
  return value !== undefined && (RTS_ROLES as readonly string[]).includes(value);
}

export function rosterRole(entry: Pick<TowerRosterEntry, 'role'> | undefined): RtsRole | undefined {
  return isRtsRole(entry?.role) ? entry.role : undefined;
}

export interface RoleToolPolicy {
  readonly activeToolNames: readonly string[] | undefined;
  readonly disallowedTools: readonly string[];
}

export function narrowRoleToolPolicy(
  policy: RoleToolPolicy,
  removals: readonly string[],
): RoleToolPolicy {
  const protocol = new Set(TOWER_WORKER_EXECUTION_TOOL_NAMES);
  const removed = new Set(removals.filter((name) => !protocol.has(name)));
  return {
    activeToolNames: policy.activeToolNames?.filter((name) => !removed.has(name)),
    disallowedTools: [...new Set([...policy.disallowedTools, ...removed])],
  };
}

export type RoleResolution =
  | { readonly ok: true; readonly role?: RtsRole; readonly inherited: boolean }
  | { readonly ok: false; readonly reason: string };

export function resolveSpawnRole(input: {
  readonly kind: TowerAgentKind;
  readonly requested?: string;
  readonly missionRole?: RtsRole;
}): RoleResolution {
  const { kind, requested, missionRole } = input;
  if (requested === undefined) {
    if (missionRole === undefined) return { ok: true, inherited: false };
    return { ok: true, role: kind === 'reviewer' ? 'reviewer' : missionRole, inherited: true };
  }
  if (!isRtsRole(requested)) {
    return { ok: false, reason: `unknown role "${requested}" — known roles: ${RTS_ROLES.join(', ')}` };
  }
  if ((requested === 'reviewer') !== (kind === 'reviewer')) {
    return {
      ok: false,
      reason:
        kind === 'reviewer'
          ? `a reviewer spawn only accepts role "reviewer", not "${requested}"`
          : 'role "reviewer" requires kind "reviewer"',
    };
  }
  return { ok: true, role: requested, inherited: false };
}

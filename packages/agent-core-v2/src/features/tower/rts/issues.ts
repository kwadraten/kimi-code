import { TowerProtocolError } from '../protocol/store';
import type { RtsEventPayloads } from './events';
import { isEvidenceIntact } from './contracts';
import type { RtsIssueTicket, RtsOrigin, RtsRegistryState } from './registryState';

export type IssueLevel = RtsIssueTicket['level'];
export type IssueStatus = RtsIssueTicket['status'];
export type IssueStage = 'completion' | 'promotion';
type Permission = 'allow' | 'deny' | 'allow-if-unused';

export const ISSUE_RULES: Readonly<
  Record<IssueLevel, Readonly<Record<IssueStatus, Readonly<Record<IssueStage, Permission>>>>>
> = {
  blocker: {
    open: { completion: 'deny', promotion: 'deny' },
    accepted: { completion: 'deny', promotion: 'deny' },
    resolved: { completion: 'allow', promotion: 'allow' },
    declined: { completion: 'allow-if-unused', promotion: 'allow' },
  },
  degraded: {
    open: { completion: 'allow', promotion: 'deny' },
    accepted: { completion: 'allow', promotion: 'allow' },
    resolved: { completion: 'allow', promotion: 'allow' },
    declined: { completion: 'allow', promotion: 'allow' },
  },
  improvement: {
    open: { completion: 'allow', promotion: 'allow' },
    accepted: { completion: 'allow', promotion: 'allow' },
    resolved: { completion: 'allow', promotion: 'allow' },
    declined: { completion: 'allow', promotion: 'allow' },
  },
};

export function issueBlocks(
  ticket: Pick<RtsIssueTicket, 'level' | 'status'>,
  stage: IssueStage,
  used = false,
): boolean {
  const permission = ISSUE_RULES[ticket.level][ticket.status][stage];
  return permission === 'deny' || (permission === 'allow-if-unused' && used);
}

function ticketOf(state: RtsRegistryState, id: string, kind: RtsIssueTicket['kind']): RtsIssueTicket {
  const ticket = state.issues[id];
  if (ticket === undefined) throw new TowerProtocolError(`unknown issue "${id}"`);
  if (ticket.kind !== kind) {
    throw new TowerProtocolError(
      ticket.kind === 'validation-failed'
        ? `"${id}" is a validation failure, not an architecture gap — only rts.validation-resolution.v1 with evidence can close it`
        : `"${id}" is an architecture gap, not a validation failure — answer it with rts.architecture-gap.v1`,
    );
  }
  return ticket;
}

function by(origin: RtsOrigin): { at: string; by: string; tower: string; missionId?: string } {
  return {
    at: origin.at,
    by: origin.from,
    tower: origin.tower,
    ...(origin.missionId === undefined ? {} : { missionId: origin.missionId }),
  };
}

export function updateGap(
  state: RtsRegistryState,
  gap: Extract<RtsEventPayloads['rts.architecture-gap.v1'], { action: 'update' }>,
  origin: RtsOrigin,
): void {
  const ticket = ticketOf(state, gap.gapId, 'architecture-gap');
  ticket.status = gap.status;
  ticket.updates.push({
    ...by(origin),
    status: gap.status,
    resolution: gap.resolution,
    ...(gap.interfaceVersion === undefined ? {} : { interfaceVersion: gap.interfaceVersion }),
    ...(gap.commit === undefined ? {} : { commit: gap.commit }),
  });
}

export function resolveFailure(
  state: RtsRegistryState,
  input: RtsEventPayloads['rts.validation-resolution.v1'],
  origin: RtsOrigin,
  role: string | undefined,
): void {
  const ticket = ticketOf(state, input.failureId, 'validation-failed');
  if (ticket.status === 'resolved') {
    throw new TowerProtocolError(`validation failure "${ticket.issueId}" is already resolved — report a new failure if it came back`);
  }
  if (input.action === 'fixed') {
    if (role !== ticket.responsible) {
      throw new TowerProtocolError(`only the responsible role "${ticket.responsible}" can report a fix for "${ticket.issueId}"`);
    }
    if (ticket.responsibleMission !== undefined && ticket.responsibleMission !== origin.missionId) {
      throw new TowerProtocolError(`"${ticket.issueId}" is assigned to mission ${ticket.responsibleMission}`);
    }
    ticket.status = 'accepted';
    ticket.updates.push({ ...by(origin), status: 'accepted', resolution: input.resolution, commit: input.commit });
    return;
  }
  const fix = ticket.updates.findLast((update) => update.status === 'accepted');
  if (fix?.commit === undefined) {
    throw new TowerProtocolError(`"${ticket.issueId}" has no reported fix to verify — the ${ticket.responsible} worker reports it first`);
  }
  if (role !== 'validation') {
    throw new TowerProtocolError(`only a validation worker can verify the fix for "${ticket.issueId}"`);
  }
  const { environment } = ticket;
  for (const hash of input.evidence) {
    const evidence = state.evidence[hash];
    if (evidence === undefined || !isEvidenceIntact(evidence)) {
      throw new TowerProtocolError(`evidence ${hash.slice(0, 12)} is not registered or does not match its content`);
    }
    if (evidence.key.candidateCommit !== fix.commit) {
      throw new TowerProtocolError(`evidence ${hash.slice(0, 12)} does not measure the fix commit ${fix.commit.slice(0, 7)}`);
    }
  }
  const covering = input.evidence
    .map((hash) => state.evidence[hash]!)
    .filter(
      ({ key }) =>
        environment !== undefined &&
        key.maps.includes(environment.map) &&
        key.seeds.includes(environment.seed) &&
        (ticket.cause === 'engine' || key.engineVersion === environment.engineVersion),
    );
  if (covering.length === 0) {
    throw new TowerProtocolError(
      `no cited evidence repeats the failing case (map ${environment?.map ?? '?'}, seed ${String(environment?.seed ?? '?')}, engine ${environment?.engineVersion ?? '?'})`,
    );
  }
  const passed = covering.every(
    ({ body }) =>
      body.checks.every((check) => check.passed) &&
      body.pairs.every((pair) => pair.fault !== 'candidate' && pair.candidate !== 'timeout'),
  );
  if (input.outcome === 'resolved' && !passed) {
    throw new TowerProtocolError('the cited evidence still shows a failed check, a candidate fault, or a candidate timeout');
  }
  ticket.status = input.outcome === 'resolved' ? 'resolved' : 'open';
  ticket.updates.push({
    ...by(origin),
    status: ticket.status,
    resolution: input.resolution,
    commit: fix.commit,
    evidence: [...input.evidence],
  });
}

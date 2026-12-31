import picomatch from 'picomatch';

import { BROADCAST_NAME, TOWER_NAME } from '../protocol/paths';
import { TowerProtocolError } from '../protocol/store';
import type { TowerMission, TowerRosterEntry, TowerState } from '../protocol/types';
import type { DisciplineReport, RtsEvent, RtsEventPayloads } from './events';
import { rtsHash } from './hash';
import type { RtsEventRecord, RtsOrigin, RtsRegistryState } from './registryState';
import { RTS_ROLE_DEFINITIONS, rosterRole, type RtsRole } from './roles';
import { submitEvaluation, type SubmitResult } from './runner';

export interface IntakeContext {
  readonly from: string;
  readonly role?: RtsRole;
  readonly tower: string;
  readonly missionId?: string;
  readonly now: Date;
}

export interface IntakeResult {
  readonly duplicate: boolean;
  readonly delivered: Readonly<Record<string, string>>;
  readonly submitted?: SubmitResult;
}

function recordVersioned<T>(
  table: Record<string, T>,
  key: string,
  value: T,
  same: (existing: T) => boolean,
  label: string,
): void {
  const existing = table[key];
  if (existing !== undefined && !same(existing)) {
    throw new TowerProtocolError(`${label} is already registered with different content — register it under a new version`);
  }
  table[key] ??= value;
}

export function methodKey(method: { readonly methodId: string; readonly version: string }): string {
  return `${method.methodId}@${method.version}`;
}

export function recordEvent(
  state: RtsRegistryState,
  event: RtsEvent,
  context: IntakeContext,
): IntakeResult {
  const existing = state.events[event.eventId];
  if (existing !== undefined) {
    if (existing.contentHash !== event.contentHash || existing.origin.from !== context.from) {
      throw new TowerProtocolError(
        `event id "${event.eventId}" is already used by another ${existing.type} from ${existing.origin.from} — send new content under a new eventId`,
      );
    }
    return { duplicate: true, delivered: existing.delivered };
  }
  const origin: RtsOrigin = {
    eventId: event.eventId,
    from: context.from,
    tower: context.tower,
    ...(context.missionId === undefined ? {} : { missionId: context.missionId }),
    at: context.now.toISOString(),
  };
  const submitted = applyEvent(state, event, origin);
  state.events[event.eventId] = {
    type: event.type,
    origin,
    ...(context.role === undefined ? {} : { role: context.role }),
    contentHash: event.contentHash,
    payload: event.payload,
    delivered: {},
  };
  return { duplicate: false, delivered: {}, ...(submitted === undefined ? {} : { submitted }) };
}

function applyEvent(
  state: RtsRegistryState,
  event: RtsEvent,
  origin: RtsOrigin,
): SubmitResult | undefined {
  switch (event.type) {
    case 'rts.method-ready.v1': {
      const { method } = event.payload;
      if (state.kernel !== undefined) {
        const task = state.kernel.compoundTasks.find((candidate) => candidate.id === method.task);
        if (task === undefined) {
          throw new TowerProtocolError(
            `method "${method.methodId}" decomposes "${method.task}", which is not a compound task of kernel interface ${state.kernel.interfaceVersion}`,
          );
        }
      }
      const key = methodKey(method);
      recordVersioned(
        state.methods,
        key,
        { method, origin },
        (entry) => rtsHash(entry.method) === rtsHash(method),
        `method ${key}`,
      );
      return undefined;
    }
    case 'rts.transition-found.v1': {
      const { transition } = event.payload;
      const known = new Set(Object.values(state.methods).map((entry) => entry.method.methodId));
      const missing = [transition.fromMethod, transition.toMethod].filter((id) => !known.has(id));
      if (missing.length > 0) {
        throw new TowerProtocolError(
          `transition "${transition.transitionId}" refers to unregistered method(s): ${missing.join(', ')}`,
        );
      }
      state.transitions[transition.transitionId] = { transition, origin };
      return undefined;
    }
    case 'rts.counter-found.v1': {
      const { reproduction: _reproduction, ...counter } = event.payload;
      recordVersioned(state.counters, counter.counterId, { ...counter, origin }, () => false, `counter "${counter.counterId}"`);
      return undefined;
    }
    case 'rts.architecture-gap.v1':
      applyGap(state, event.payload, origin);
      return undefined;
    case 'rts.validation-failed.v1': {
      const failure = event.payload;
      recordVersioned(
        state.issues,
        failure.failureId,
        {
          issueId: failure.failureId,
          kind: 'validation-failed',
          level: failure.level,
          status: 'open',
          summary: failure.detail,
          subject: failure.subject,
          responsible: failure.responsible,
          ...(failure.responsibleMission === undefined ? {} : { responsibleMission: failure.responsibleMission }),
          origin,
          updates: [],
        },
        () => false,
        `issue "${failure.failureId}"`,
      );
      return undefined;
    }
    case 'rts.evaluation-requested.v1':
      if (state.genomes[event.payload.key.genomeHash] === undefined) {
        throw new TowerProtocolError(
          `genome ${event.payload.key.genomeHash.slice(0, 12)} is not registered — only a genome that passed L0 can be evaluated`,
        );
      }
      return submitEvaluation(state, event.payload, origin.from, new Date(origin.at));
    case 'rts.replay-analysis.v1':
    case 'rts.discipline-report.v1':
    case 'rts.genome-proposed.v1':
    case 'rts.evaluation-completed.v1':
    case 'rts.release-promoted.v1':
      return undefined;
  }
}

function applyGap(
  state: RtsRegistryState,
  gap: RtsEventPayloads['rts.architecture-gap.v1'],
  origin: RtsOrigin,
): void {
  if (gap.action === 'report') {
    recordVersioned(
      state.issues,
      gap.gapId,
      {
        issueId: gap.gapId,
        kind: 'architecture-gap',
        level: gap.level,
        status: 'open',
        summary: gap.capability,
        responsible: 'architecture',
        origin,
        updates: [],
      },
      () => false,
      `gap "${gap.gapId}"`,
    );
    return;
  }
  const ticket = state.issues[gap.gapId];
  if (ticket === undefined) throw new TowerProtocolError(`unknown issue "${gap.gapId}"`);
  ticket.status = gap.status;
  ticket.updates.push({
    at: origin.at,
    by: origin.from,
    status: gap.status,
    resolution: gap.resolution,
    ...(gap.interfaceVersion === undefined ? {} : { interfaceVersion: gap.interfaceVersion }),
  });
}

export function routeEvent(
  event: RtsEvent,
  input: {
    readonly to: string;
    readonly from: string;
    readonly state: TowerState;
    readonly registry: RtsRegistryState;
  },
): string[] {
  const { to, from, state, registry } = input;
  if (to === BROADCAST_NAME) return [to];
  const recipients = new Set([to]);
  const live = state.roster.agents.filter((agent) => agent.diedAt === undefined);
  const withRole = (role: RtsRole, missionId?: string): TowerRosterEntry[] => {
    const all = live.filter((agent) => rosterRole(agent) === role);
    const exact = all.filter((agent) => missionId !== undefined && agent.missionId === missionId);
    return exact.length > 0 ? exact : all;
  };
  if (event.type === 'rts.architecture-gap.v1') {
    recipients.add(TOWER_NAME);
    if (event.payload.action === 'report') {
      for (const agent of withRole('architecture')) recipients.add(agent.name);
    } else {
      const reporter = registry.issues[event.payload.gapId]?.origin.from;
      if (live.some((agent) => agent.name === reporter)) recipients.add(reporter!);
    }
  } else if (event.type === 'rts.validation-failed.v1') {
    recipients.add(TOWER_NAME);
    for (const agent of withRole(event.payload.responsible, event.payload.responsibleMission)) {
      recipients.add(agent.name);
    }
  }
  recipients.delete(from);
  return [...recipients];
}

export function missionEvents(
  registry: RtsRegistryState,
  state: Pick<TowerState, 'createdAt'>,
  missionId: string,
): RtsEventRecord[] {
  return Object.values(registry.events)
    .filter((record) => record.origin.tower === state.createdAt && record.origin.missionId === missionId)
    .toSorted((a, b) => a.origin.at.localeCompare(b.origin.at));
}

export function completionProblems(input: {
  readonly role: RtsRole;
  readonly mission: TowerMission;
  readonly state: TowerState;
  readonly registry: RtsRegistryState;
  readonly branchTip: string | undefined;
}): string[] {
  const { role, mission, state, registry, branchTip } = input;
  if (role === 'reviewer' || mission.kind === 'survey') return [];
  const definition = RTS_ROLE_DEFINITIONS[role];
  const events = missionEvents(registry, state, mission.id);
  const problems: string[] = [];
  for (const type of definition.deliverables) {
    if (!events.some((record) => record.type === type)) problems.push(`no ${type} is registered for ${mission.id}`);
  }
  const issue = (id: string): boolean => registry.issues[id]?.kind === 'architecture-gap';
  if (definition.analysesMatches && !events.some((record) => record.type === 'rts.replay-analysis.v1')) {
    problems.push(`no rts.replay-analysis.v1 covering both sides is registered for ${mission.id}`);
  }
  if (role === 'validation' && events.some((record) => record.type === 'rts.evaluation-requested.v1')) {
    const jobs = Object.values(registry.jobs).filter((job) =>
      job.requesters.some((requester) => requester.name === mission.owner),
    );
    const waiting = jobs.filter((job) => job.status === 'queued' || job.status === 'leased');
    if (waiting.length > 0) {
      problems.push(`${String(waiting.length)} evaluation(s) you requested have no evidence yet — wait for rts.evaluation-completed.v1`);
    } else if (
      !jobs.some((job) => job.status === 'settled') &&
      !events.some((record) => record.type === 'rts.validation-failed.v1')
    ) {
      problems.push('none of your evaluations produced evidence — report the failure with rts.validation-failed.v1');
    }
  }
  const report = events.findLast((record) => record.type === 'rts.discipline-report.v1');
  if (report === undefined) {
    problems.push(`no rts.discipline-report.v1 is registered for ${mission.id}`);
  } else {
    const payload = report.payload as DisciplineReport;
    if (branchTip !== undefined && payload.commit !== branchTip) {
      problems.push(
        `the discipline report covers ${payload.commit.slice(0, 7)}, but the branch tip is ${branchTip.slice(0, 7)} — send a report for the current tip`,
      );
    }
    const { budgetMs, measuredMs } = payload.performance;
    if (measuredMs !== undefined && measuredMs > budgetMs && payload.dataDriven.gaps.length === 0) {
      problems.push(
        `the measured ${String(measuredMs)}ms exceeds the declared budget of ${String(budgetMs)}ms and no gap reports it`,
      );
    }
    const gaps = [...payload.dataDriven.gaps];
    if (payload.visual.applies && !payload.visual.available) gaps.push(payload.visual.gap);
    for (const gap of gaps) {
      if (!issue(gap)) problems.push(`the discipline report cites gap "${gap}", but no rts.architecture-gap.v1 reported it`);
    }
  }
  if (role === 'architecture') {
    const open = Object.values(registry.issues).filter(
      (ticket) => ticket.kind === 'architecture-gap' && ticket.level === 'blocker' && ticket.status === 'open',
    );
    if (open.length > 0) {
      problems.push(`blocker gap(s) have no answer: ${open.map((ticket) => ticket.issueId).join(', ')}`);
    }
  }
  const files = (record: RtsEventRecord): readonly string[] => {
    if (record.type === 'rts.method-ready.v1') {
      return (record.payload as RtsEventPayloads['rts.method-ready.v1']).method.code.paths;
    }
    if (record.type === 'rts.transition-found.v1') {
      return (record.payload as RtsEventPayloads['rts.transition-found.v1']).transition.code.paths;
    }
    return [];
  };
  const outside = events
    .flatMap(files)
    .filter((path) => !mission.scope.some((glob) => picomatch.isMatch(path, glob)));
  if (outside.length > 0) {
    problems.push(`registered package path(s) are outside the mission scope: ${[...new Set(outside)].join(', ')}`);
  }
  return problems;
}

export interface RtsGraphs {
  readonly causal: readonly { readonly task: string; readonly method: string; readonly subtasks: readonly string[] }[];
  readonly counters: readonly { readonly counter: string; readonly target: string }[];
  readonly transitions: readonly { readonly transition: string; readonly from: string; readonly to: string }[];
}

export function deriveGraphs(state: RtsRegistryState): RtsGraphs {
  return {
    causal: Object.values(state.methods).map(({ method }) => ({
      task: method.task,
      method: methodKey(method),
      subtasks: method.subtasks.map((node) => node.task),
    })),
    counters: Object.values(state.counters).flatMap((counter) =>
      counter.targets.map((target) => ({ counter: counter.counterId, target })),
    ),
    transitions: Object.values(state.transitions).map(({ transition }) => ({
      transition: transition.transitionId,
      from: transition.fromMethod,
      to: transition.toMethod,
    })),
  };
}

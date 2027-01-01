import picomatch from 'picomatch';

import { BROADCAST_NAME, TOWER_NAME } from '../protocol/paths';
import { TowerProtocolError } from '../protocol/store';
import type { TowerMission, TowerRosterEntry, TowerState } from '../protocol/types';
import type { DisciplineReport, RtsEvent, RtsEventPayloads } from './events';
import { rtsHash } from './hash';
import { issueBlocks, resolveFailure, updateGap } from './issues';
import type { RtsEventRecord, RtsIssueTicket, RtsOrigin, RtsRegistryState } from './registryState';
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

function recordUnique<T>(table: Record<string, T>, key: string, value: T, label: string): void {
  if (table[key] !== undefined) {
    throw new TowerProtocolError(`${label} is already registered — register new content under a new id`);
  }
  table[key] = value;
}

function recordPackage<T extends { readonly origin: RtsOrigin }>(
  table: Record<string, T>,
  key: string,
  value: T,
  content: (entry: T) => unknown,
  label: string,
): void {
  const existing = table[key];
  if (existing === undefined) {
    table[key] = value;
    return;
  }
  if (rtsHash(content(existing)) !== rtsHash(content(value))) {
    throw new TowerProtocolError(`${label} is already registered with different content — register it under a new version`);
  }
  if (existing.origin.tower !== value.origin.tower || existing.origin.missionId !== value.origin.missionId) {
    throw new TowerProtocolError(
      `${label} already belongs to ${existing.origin.from} (${existing.origin.missionId ?? 'no mission'}) — register it under a new version`,
    );
  }
}

export function methodKey(method: { readonly methodId: string; readonly version: string }): string {
  return `${method.methodId}@${method.version}`;
}

export function transitionKey(transition: { readonly transitionId: string; readonly version: string }): string {
  return `${transition.transitionId}@${transition.version}`;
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
  const submitted = applyEvent(state, event, origin, context.role);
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

function unregistered(state: RtsRegistryState, methodIds: readonly string[]): string[] {
  const known = new Set(Object.values(state.methods).map((entry) => entry.method.methodId));
  return methodIds.filter((id) => !known.has(id));
}

function applyEvent(
  state: RtsRegistryState,
  event: RtsEvent,
  origin: RtsOrigin,
  role: RtsRole | undefined,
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
      recordPackage(state.methods, key, { method, origin }, (entry) => entry.method, `method ${key}`);
      return undefined;
    }
    case 'rts.transition-found.v1': {
      const { transition } = event.payload;
      const missing = unregistered(state, [transition.fromMethod, transition.toMethod]);
      if (missing.length > 0) {
        throw new TowerProtocolError(
          `transition "${transition.transitionId}" refers to unregistered method(s): ${missing.join(', ')}`,
        );
      }
      const key = transitionKey(transition);
      recordPackage(state.transitions, key, { transition, origin }, (entry) => entry.transition, `transition ${key}`);
      return undefined;
    }
    case 'rts.counter-found.v1': {
      const { reproduction: _reproduction, ...counter } = event.payload;
      if (counter.counterMethod !== undefined && unregistered(state, [counter.counterMethod]).length > 0) {
        throw new TowerProtocolError(
          `counter "${counter.counterId}" names the unregistered counterMethod "${counter.counterMethod}" — register it with rts.method-ready.v1 first, or leave counterMethod out: the reproducible defect is a complete counter`,
        );
      }
      recordUnique(state.counters, counter.counterId, { ...counter, origin }, `counter "${counter.counterId}"`);
      return undefined;
    }
    case 'rts.architecture-gap.v1':
      applyGap(state, event.payload, origin);
      return undefined;
    case 'rts.validation-failed.v1': {
      const failure = event.payload;
      recordUnique(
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
          cause: failure.cause,
          environment: failure.environment,
          origin,
          updates: [],
        },
        `issue "${failure.failureId}"`,
      );
      return undefined;
    }
    case 'rts.validation-resolution.v1':
      resolveFailure(state, event.payload, origin, role);
      return undefined;
    case 'rts.evaluation-requested.v1':
      if (state.genomes[event.payload.key.genomeHash] === undefined) {
        throw new TowerProtocolError(
          `genome ${event.payload.key.genomeHash.slice(0, 12)} is not registered — only a genome that passed L0 can be evaluated`,
        );
      }
      return submitEvaluation(
        state,
        event.payload,
        {
          name: origin.from,
          tower: origin.tower,
          ...(origin.missionId === undefined ? {} : { missionId: origin.missionId }),
        },
        new Date(origin.at),
      );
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
  if (gap.action === 'update') {
    updateGap(state, gap, origin);
    return;
  }
  recordUnique(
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
    `gap "${gap.gapId}"`,
  );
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
  } else if (event.type === 'rts.validation-resolution.v1') {
    recipients.add(TOWER_NAME);
    const ticket = registry.issues[event.payload.failureId];
    if (event.payload.action === 'fixed') {
      const reporter = live.find((agent) => agent.name === ticket?.origin.from);
      for (const agent of reporter === undefined ? withRole('validation') : [reporter]) recipients.add(agent.name);
    } else if (ticket !== undefined) {
      for (const agent of withRole(ticket.responsible, ticket.responsibleMission)) recipients.add(agent.name);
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

export function reportedGaps(report: DisciplineReport | undefined): string[] {
  if (report === undefined) return [];
  const { visual, dataDriven } = report;
  return [...dataDriven.gaps, ...(visual.applies && !visual.available ? [visual.gap] : [])];
}

export function missionIssues(input: {
  readonly role: RtsRole;
  readonly missionId: string;
  readonly state: Pick<TowerState, 'createdAt'>;
  readonly registry: RtsRegistryState;
}): RtsIssueTicket[] {
  const { role, missionId, state, registry } = input;
  const here = (origin: { readonly tower: string; readonly missionId?: string }): boolean =>
    origin.tower === state.createdAt && origin.missionId === missionId;
  const packages = new Set([
    ...Object.values(registry.methods).filter((entry) => here(entry.origin)).map((entry) => entry.method.methodId),
    ...Object.values(registry.transitions)
      .filter((entry) => here(entry.origin))
      .map((entry) => entry.transition.transitionId),
    ...Object.values(registry.counters).filter((entry) => here(entry.origin)).map((entry) => entry.counterId),
  ]);
  return Object.values(registry.issues).filter((ticket) => {
    if (ticket.kind === 'architecture-gap') {
      return (
        here(ticket.origin) ||
        (role === 'architecture' && (ticket.status === 'open' || ticket.updates.some(here)))
      );
    }
    if (ticket.origin.tower !== state.createdAt || ticket.responsible !== role) return false;
    return ticket.responsibleMission === undefined
      ? packages.has(ticket.subject ?? '')
      : ticket.responsibleMission === missionId;
  });
}

export function issueProblems(
  input: Parameters<typeof missionIssues>[0] & { readonly citedGaps: readonly string[] },
): string[] {
  const cited = new Set(input.citedGaps);
  return missionIssues(input)
    .filter((ticket) => issueBlocks(ticket, 'completion', cited.has(ticket.issueId)))
    .map((ticket) => {
      const name = `${ticket.level} ${ticket.kind} "${ticket.issueId}" is ${ticket.status}`;
      if (ticket.status === 'declined') return `${name}, but the discipline report still relies on it — change the work so it does not need it`;
      if (ticket.status === 'open') return `${name} and has no answer`;
      return ticket.kind === 'validation-failed'
        ? `${name} — its fix has no verification evidence yet`
        : `${name} — the capability is not delivered yet`;
    });
}

export function completionProblems(input: {
  readonly role: RtsRole;
  readonly mission: TowerMission;
  readonly state: TowerState;
  readonly registry: RtsRegistryState;
  readonly branchTip: string | undefined;
}): string[] {
  const { role, mission, state, registry, branchTip } = input;
  if (role === 'reviewer') return [];
  const definition = RTS_ROLE_DEFINITIONS[role];
  const events = missionEvents(registry, state, mission.id);
  const report = events.findLast((record) => record.type === 'rts.discipline-report.v1');
  const citedGaps = reportedGaps(report?.payload as DisciplineReport | undefined);
  const problems = issueProblems({ role, missionId: mission.id, state, registry, citedGaps });
  if (mission.kind === 'survey') return problems;
  for (const type of definition.deliverables) {
    if (!events.some((record) => record.type === type)) problems.push(`no ${type} is registered for ${mission.id}`);
  }
  const issue = (id: string): boolean => registry.issues[id]?.kind === 'architecture-gap';
  if (definition.analysesMatches && !events.some((record) => record.type === 'rts.replay-analysis.v1')) {
    problems.push(`no rts.replay-analysis.v1 covering both sides is registered for ${mission.id}`);
  }
  if (role === 'validation' && events.some((record) => record.type === 'rts.evaluation-requested.v1')) {
    const jobs = Object.values(registry.jobs).filter((job) =>
      job.requesters.some(
        (requester) => requester.tower === state.createdAt && requester.missionId === mission.id,
      ),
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
    for (const gap of citedGaps) {
      if (!issue(gap)) problems.push(`the discipline report cites gap "${gap}", but no rts.architecture-gap.v1 reported it`);
    }
  }
  const { kernel } = registry;
  if (kernel !== undefined) {
    const tasks = new Set([...kernel.atomicTasks, ...kernel.compoundTasks].map((task) => task.id));
    for (const record of events) {
      if (record.type !== 'rts.method-ready.v1') continue;
      const { method } = record.payload as RtsEventPayloads['rts.method-ready.v1'];
      const unknown = [...new Set(method.subtasks.map((node) => node.task).filter((task) => !tasks.has(task)))];
      if (unknown.length > 0) {
        problems.push(
          `method "${methodKey(method)}" uses task(s) that kernel interface ${kernel.interfaceVersion} does not have: ${unknown.join(', ')} — report the missing task with rts.architecture-gap.v1 and wait for it`,
        );
      }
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

import { z } from 'zod';

import {
  ArtifactRefSchema,
  EvaluationRequestSchema,
  MethodPackageSchema,
  RTS_SCHEMA_VERSION,
  RtsCommitSchema,
  RtsHashSchema,
  RtsIdSchema,
  TransitionSchema,
} from './contracts';
import { RTS_EVENT_HELP } from './eventHelp';
import { rtsHash } from './hash';
import {
  RTS_EVENT_TYPES,
  RTS_ROLE_DEFINITIONS,
  RTS_TOWER_EVENTS,
  RTS_WORKER_ROLES,
  type RtsEventType,
  type RtsRole,
} from './roles';

const TextSchema = z.string().trim().min(1);
const BlockerLevelSchema = z.enum(['blocker', 'degraded', 'improvement']);

const MethodReadySchema = z.object({ method: MethodPackageSchema }).strict();

const CounterFoundSchema = z
  .object({
    counterId: RtsIdSchema,
    targets: z.array(RtsIdSchema).min(1),
    failure: TextSchema,
    reproduction: z
      .object({
        map: RtsIdSchema,
        seed: z.number().int(),
        opponent: RtsIdSchema,
        engineVersion: RtsIdSchema,
        steps: TextSchema,
      })
      .strict(),
    replays: z.array(ArtifactRefSchema).min(1),
    uniqueScenarios: z.array(RtsIdSchema).default([]),
    counterMethod: RtsIdSchema.optional(),
  })
  .strict();

const TransitionFoundSchema = z.object({ transition: TransitionSchema }).strict();

const ArchitectureGapSchema = z.discriminatedUnion('action', [
  z
    .object({
      action: z.literal('report'),
      gapId: RtsIdSchema,
      capability: TextSchema,
      inputs: z.array(TextSchema).min(1),
      outputs: z.array(TextSchema).min(1),
      useCase: TextSchema,
      reusePoints: z.array(TextSchema).default([]),
      replayEvidence: z.array(ArtifactRefSchema).default([]),
      performanceBudget: TextSchema,
      level: BlockerLevelSchema,
    })
    .strict(),
  z
    .object({
      action: z.literal('update'),
      gapId: RtsIdSchema,
      status: z.enum(['accepted', 'resolved', 'declined']),
      resolution: TextSchema,
      interfaceVersion: RtsIdSchema.optional(),
      commit: RtsCommitSchema.optional(),
    })
    .strict()
    .refine((value) => value.status !== 'resolved' || value.commit !== undefined, {
      path: ['commit'],
      error: 'a resolved gap must name the commit that delivers the capability',
    }),
]);

const SideSchema = z.union([
  z
    .object({
      available: z.literal(true),
      timeline: z.array(z.object({ frame: z.number().int().min(0), fact: TextSchema }).strict()).min(1),
      economy: TextSchema.optional(),
      production: TextSchema.optional(),
      scouting: TextSchema.optional(),
      army: TextSchema.optional(),
      movement: TextSchema.optional(),
    })
    .strict(),
  z.object({ available: z.literal(false), reason: TextSchema }).strict(),
]);

const ReplayAnalysisSchema = z
  .object({
    analysisId: RtsIdSchema,
    replays: z.array(ArtifactRefSchema).default([]),
    own: SideSchema,
    enemy: SideSchema,
    keyEvents: z.array(z.object({ frame: z.number().int().min(0), event: TextSchema }).strict()).default([]),
    hypotheses: z
      .array(
        z
          .object({
            enemyPlay: TextSchema,
            verdict: z.enum(['CONFIRMED', 'PLAUSIBLE', 'REFUTED']),
            support: z.array(TextSchema).min(1),
            counterEvidence: z.array(TextSchema),
            response: TextSchema,
          })
          .strict(),
      )
      .default([]),
    candidates: z.array(RtsIdSchema).default([]),
  })
  .strict()
  .superRefine((analysis, ctx) => {
    if (!analysis.own.available && !analysis.enemy.available) return;
    if (analysis.replays.length === 0) {
      ctx.addIssue({ code: 'custom', path: ['replays'], message: 'a timeline must cite its replay' });
    }
    if (analysis.enemy.available && analysis.hypotheses.length === 0) {
      ctx.addIssue({
        code: 'custom',
        path: ['hypotheses'],
        message: 'an available enemy timeline must lead to at least one enemy-play hypothesis',
      });
    }
    if (analysis.enemy.available && analysis.keyEvents.length === 0) {
      ctx.addIssue({ code: 'custom', path: ['keyEvents'], message: 'list the key frames or events' });
    }
  });

const DisciplineReportSchema = z
  .object({
    commit: RtsCommitSchema,
    dataDriven: z
      .object({
        dataSources: z.array(TextSchema).min(1),
        reusedApis: z.array(TextSchema),
        dynamicDecisions: TextSchema,
        gaps: z.array(RtsIdSchema).default([]),
      })
      .strict()
      .refine((value) => value.reusedApis.length > 0 || value.gaps.length > 0, {
        error: 'name the architecture APIs you reused, or the gap you reported because there was none',
      }),
    performance: z
      .object({
        hotPath: TextSchema,
        complexity: TextSchema,
        callFrequency: TextSchema,
        budgetMs: z.number().positive(),
        measuredMs: z.number().min(0).optional(),
        profile: ArtifactRefSchema.optional(),
        regression: TextSchema,
      })
      .strict(),
    visual: z.union([
      z.object({ applies: z.literal(false), reason: TextSchema }).strict(),
      z
        .object({
          applies: z.literal(true),
          available: z.literal(true),
          frames: z.array(ArtifactRefSchema).min(2),
          observations: z.array(TextSchema).min(1),
          assertions: z.array(TextSchema).min(1),
          corrections: z.array(TextSchema),
        })
        .strict(),
      z.object({ applies: z.literal(true), available: z.literal(false), gap: RtsIdSchema }).strict(),
    ]),
  })
  .strict();
export type DisciplineReport = z.infer<typeof DisciplineReportSchema>;

const ValidationFailedSchema = z
  .object({
    failureId: RtsIdSchema,
    subject: RtsIdSchema,
    replays: z.array(ArtifactRefSchema).min(1),
    environment: z.object({ engineVersion: RtsIdSchema, map: RtsIdSchema, seed: z.number().int() }).strict(),
    cause: z.enum(['method', 'transition', 'architecture', 'engine', 'environment', 'unknown']),
    detail: TextSchema,
    responsible: z.enum(RTS_WORKER_ROLES),
    responsibleMission: z.string().optional(),
    level: BlockerLevelSchema,
  })
  .strict();

const ValidationResolutionSchema = z.discriminatedUnion('action', [
  z
    .object({ action: z.literal('fixed'), failureId: RtsIdSchema, commit: RtsCommitSchema, resolution: TextSchema })
    .strict(),
  z
    .object({
      action: z.literal('verified'),
      failureId: RtsIdSchema,
      outcome: z.enum(['resolved', 'still-failing']),
      evidence: z.array(RtsHashSchema).min(1),
      resolution: TextSchema,
    })
    .strict(),
]);

const GenomeProposedSchema = z
  .object({
    genomeHash: RtsHashSchema,
    parents: z.array(RtsHashSchema),
    generation: z.number().int().min(0),
    evidence: z.array(RtsHashSchema),
  })
  .strict();

const EvaluationCompletedSchema = z
  .object({
    jobId: RtsHashSchema,
    evidenceHash: RtsHashSchema,
    cache: z.enum(['hit', 'miss']),
    uncertainty: z.number().nullable(),
    nextLevel: z.enum(['L0', 'L1', 'L2', 'L3', 'L4', 'hold', 'stop']),
    reason: TextSchema,
  })
  .strict();

const ReleasePromotedSchema = z
  .object({
    snapshotId: RtsHashSchema,
    missions: z.array(z.string()),
    bindingHash: RtsHashSchema,
    previous: RtsHashSchema.optional(),
  })
  .strict();

export const RTS_EVENT_PAYLOADS = {
  'rts.method-ready.v1': MethodReadySchema,
  'rts.counter-found.v1': CounterFoundSchema,
  'rts.transition-found.v1': TransitionFoundSchema,
  'rts.architecture-gap.v1': ArchitectureGapSchema,
  'rts.replay-analysis.v1': ReplayAnalysisSchema,
  'rts.discipline-report.v1': DisciplineReportSchema,
  'rts.genome-proposed.v1': GenomeProposedSchema,
  'rts.evaluation-requested.v1': EvaluationRequestSchema,
  'rts.evaluation-completed.v1': EvaluationCompletedSchema,
  'rts.validation-failed.v1': ValidationFailedSchema,
  'rts.validation-resolution.v1': ValidationResolutionSchema,
  'rts.release-promoted.v1': ReleasePromotedSchema,
} as const satisfies Record<RtsEventType, z.ZodType>;

export type RtsEventPayloads = {
  readonly [K in RtsEventType]: z.infer<(typeof RTS_EVENT_PAYLOADS)[K]>;
};

export type RtsEvent = {
  readonly [K in RtsEventType]: {
    readonly type: K;
    readonly eventId: string;
    readonly payload: RtsEventPayloads[K];
    readonly contentHash: string;
  };
}[RtsEventType];

const EnvelopeSchema = z
  .object({
    schemaVersion: z.literal(RTS_SCHEMA_VERSION),
    eventId: RtsIdSchema,
    payload: z.unknown(),
  })
  .strict();

const RTS_SUBJECT = /^rts\.[a-z0-9-]+\.v[0-9]+$/;

export function isRtsSubject(subject: string): boolean {
  return RTS_SUBJECT.test(subject.trim());
}

export type RtsParseResult =
  | { readonly ok: true; readonly event: RtsEvent }
  | { readonly ok: false; readonly reason: string };

interface FieldIssue {
  readonly path: readonly PropertyKey[];
  readonly message: string;
}

function fieldIssues(issues: readonly z.core.$ZodIssue[], parent: readonly PropertyKey[] = []): FieldIssue[] {
  return issues.flatMap((issue): FieldIssue[] => {
    const path = [...parent, ...issue.path];
    if (issue.code !== 'invalid_union') return [{ path, message: issue.message }];
    const intended = issue.errors.filter((form) => form.every((nested) => nested.code !== 'invalid_value'));
    return intended.length === 1
      ? fieldIssues(intended[0]!, path)
      : [{ path, message: `matches none of its ${String(issue.errors.length)} forms` }];
  });
}

function issueText(issues: readonly FieldIssue[]): string {
  return issues
    .slice(0, 8)
    .map((issue) => `${issue.path.map(String).join('.') || '(root)'}: ${issue.message}`)
    .join('; ');
}

function exampleText(type: RtsEventType, issues: readonly FieldIssue[]): string {
  const example = RTS_EVENT_HELP[type]?.example;
  if (example === undefined) return '';
  const fields = new Set(issues.map((issue) => String(issue.path[0])));
  const named = Object.entries(example).filter(([key]) => fields.has(key));
  const shown = named.length === 0 ? example : Object.fromEntries(named);
  return `. Valid form, with values from another match: ${JSON.stringify(shown)}`;
}

export function parseRtsEvent(subject: string, body: string): RtsParseResult {
  const type = subject.trim();
  if (!(RTS_EVENT_TYPES as readonly string[]).includes(type)) {
    return { ok: false, reason: `unknown RTS event "${type}" — known events: ${RTS_EVENT_TYPES.join(', ')}` };
  }
  let raw: unknown;
  try {
    raw = JSON.parse(body);
  } catch (error) {
    return {
      ok: false,
      reason: `${type} body is not JSON: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  const envelope = EnvelopeSchema.safeParse(raw);
  if (!envelope.success) {
    return { ok: false, reason: `${type} envelope is invalid: ${issueText(fieldIssues(envelope.error.issues))}` };
  }
  const known = type as RtsEventType;
  const payload = RTS_EVENT_PAYLOADS[known].safeParse(envelope.data.payload);
  if (!payload.success) {
    const issues = fieldIssues(payload.error.issues);
    return { ok: false, reason: `${type} payload is invalid: ${issueText(issues)}${exampleText(known, issues)}` };
  }
  return { ok: true, event: createRtsEvent(known, envelope.data.eventId, payload.data as never) };
}

export function createRtsEvent<K extends RtsEventType>(
  type: K,
  eventId: string,
  payload: RtsEventPayloads[K],
): RtsEvent {
  return { type, eventId, payload, contentHash: rtsHash({ type, payload }) } as unknown as RtsEvent;
}

export function renderRtsBody(event: Pick<RtsEvent, 'eventId' | 'payload'>): string {
  return JSON.stringify(
    { schemaVersion: RTS_SCHEMA_VERSION, eventId: event.eventId, payload: event.payload },
    null,
    2,
  );
}

export type RtsSender = { readonly kind: 'tower' } | { readonly kind: 'agent'; readonly role?: RtsRole };

export function senderProblem(event: RtsEvent, sender: RtsSender): string | undefined {
  if (sender.kind === 'agent' && sender.role === undefined) {
    return `${event.type} needs an RTS role — this agent was spawned without one, so send a normal message instead`;
  }
  const allowed =
    sender.kind === 'tower' ? RTS_TOWER_EVENTS : RTS_ROLE_DEFINITIONS[sender.role!].events;
  if (!allowed.includes(event.type)) {
    const name = sender.kind === 'tower' ? 'the tower' : `role "${sender.role!}"`;
    return `${name} cannot send ${event.type} — allowed: ${allowed.join(', ')}`;
  }
  if (event.type === 'rts.architecture-gap.v1') {
    const answers = sender.kind === 'tower' || sender.role === 'architecture';
    if (event.payload.action === 'update' && !answers) {
      return 'only the architecture worker or the tower can update an architecture gap';
    }
  }
  return undefined;
}

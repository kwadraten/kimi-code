import { z } from 'zod';

import {
  AhtnKernelSchema,
  ArtifactRefSchema,
  EvaluationRequestSchema,
  EvidenceSchema,
  FidelitySchema,
  GenomeLineageSchema,
  GenomeSchema,
  MethodLibraryVersionSchema,
  MethodPackageSchema,
  ReleaseSnapshotSchema,
  RtsHashSchema,
  RtsIdSchema,
  TransitionSchema,
  TransitionSetVersionSchema,
} from './contracts';
import { RTS_EVENT_TYPES, RTS_ROLES, RTS_WORKER_ROLES } from './roles';

const OriginSchema = z
  .object({
    eventId: RtsIdSchema,
    from: z.string(),
    tower: z.string(),
    missionId: z.string().optional(),
    at: z.string(),
  })
  .strict();
export type RtsOrigin = z.infer<typeof OriginSchema>;

const EventRecordSchema = z
  .object({
    type: z.enum(RTS_EVENT_TYPES),
    origin: OriginSchema,
    role: z.enum(RTS_ROLES).optional(),
    contentHash: RtsHashSchema,
    payload: z.unknown(),
    delivered: z.record(z.string(), z.string()),
  })
  .strict();
export type RtsEventRecord = z.infer<typeof EventRecordSchema>;

const CounterRecordSchema = z
  .object({
    counterId: RtsIdSchema,
    targets: z.array(RtsIdSchema),
    failure: z.string(),
    replays: z.array(ArtifactRefSchema),
    uniqueScenarios: z.array(RtsIdSchema),
    counterMethod: RtsIdSchema.optional(),
    origin: OriginSchema,
  })
  .strict();

const IssueTicketSchema = z
  .object({
    issueId: RtsIdSchema,
    kind: z.enum(['architecture-gap', 'validation-failed']),
    level: z.enum(['blocker', 'degraded', 'improvement']),
    status: z.enum(['open', 'accepted', 'resolved', 'declined']),
    summary: z.string(),
    subject: z.string().optional(),
    responsible: z.enum(RTS_WORKER_ROLES),
    responsibleMission: z.string().optional(),
    origin: OriginSchema,
    updates: z.array(
      z
        .object({
          at: z.string(),
          by: z.string(),
          status: z.enum(['accepted', 'resolved', 'declined']),
          resolution: z.string(),
          interfaceVersion: z.string().optional(),
        })
        .strict(),
    ),
  })
  .strict();
export type RtsIssueTicket = z.infer<typeof IssueTicketSchema>;

const GenomeRecordSchema = z
  .object({
    genome: GenomeSchema,
    lineage: z.array(GenomeLineageSchema),
    repairs: z.array(z.string()),
    proposedAt: z.string(),
  })
  .strict();
export type GenomeRecord = z.infer<typeof GenomeRecordSchema>;

const JobAttemptSchema = z
  .object({
    leaseId: z.string(),
    owner: z.string(),
    claimedAt: z.string(),
    expiresAt: z.string(),
    reservedMatches: z.number().int().min(0),
    reservedWallClockMs: z.number().min(0),
    outcome: z.enum(['settled', 'failed', 'expired']).optional(),
    endedAt: z.string().optional(),
    error: z.string().optional(),
  })
  .strict();
export type JobAttempt = z.infer<typeof JobAttemptSchema>;

const EvaluationJobSchema = z
  .object({
    jobId: RtsHashSchema,
    request: EvaluationRequestSchema,
    requesters: z.array(z.object({ name: z.string(), reason: z.string(), at: z.string() }).strict()),
    status: z.enum(['queued', 'leased', 'settled', 'failed', 'cancelled']),
    maxAttempts: z.number().int().min(1),
    attempts: z.array(JobAttemptSchema),
    evidenceHash: RtsHashSchema.optional(),
    createdAt: z.string(),
  })
  .strict();
export type EvaluationJob = z.infer<typeof EvaluationJobSchema>;

const BudgetSchema = z
  .object({
    limitMatches: z.number().int().min(0),
    limitWallClockMs: z.number().min(0),
    spentMatches: z.number().int().min(0),
    spentWallClockMs: z.number().min(0),
    ledger: z.array(
      z
        .object({
          at: z.string(),
          jobId: RtsHashSchema,
          leaseId: z.string(),
          outcome: z.enum(['settled', 'failed', 'expired']),
          matches: z.number().int().min(0),
          wallClockMs: z.number().min(0),
        })
        .strict(),
    ),
  })
  .strict();

const DecisionRecordSchema = z
  .object({
    at: z.string(),
    genomeHash: RtsHashSchema,
    level: FidelitySchema,
    decision: z.enum(['advance', 'hold', 'stop', 'skip']),
    reason: z.string(),
    evidence: z.array(RtsHashSchema),
  })
  .strict();
export type DecisionRecord = z.infer<typeof DecisionRecordSchema>;

const RunRecordSchema = z
  .object({
    sessionId: z.string(),
    agentId: z.string(),
    name: z.string(),
    role: z.enum(RTS_ROLES),
    tower: z.string(),
    missionId: z.string().optional(),
    promptProfile: z.string(),
    promptVersion: z.string(),
    promptConfigHash: RtsHashSchema,
    layersHash: RtsHashSchema,
    briefingHash: RtsHashSchema,
    model: z.string().optional(),
    thinking: z.string().optional(),
    spawnedAt: z.string(),
  })
  .strict();
export type RtsRunRecord = z.infer<typeof RunRecordSchema>;

export const RtsRegistryStateSchema = z
  .object({
    version: z.literal(1),
    revision: z.number().int().min(0),
    events: z.record(z.string(), EventRecordSchema),
    kernel: AhtnKernelSchema.optional(),
    kernelMission: z.object({ missionId: z.string(), tower: z.string() }).strict().optional(),
    methods: z.record(z.string(), z.object({ method: MethodPackageSchema, origin: OriginSchema }).strict()),
    transitions: z.record(z.string(), z.object({ transition: TransitionSchema, origin: OriginSchema }).strict()),
    counters: z.record(z.string(), CounterRecordSchema),
    libraries: z.record(z.string(), MethodLibraryVersionSchema),
    transitionSets: z.record(z.string(), TransitionSetVersionSchema),
    currentLibrary: RtsHashSchema.optional(),
    currentTransitionSet: RtsHashSchema.optional(),
    genomes: z.record(z.string(), GenomeRecordSchema),
    jobs: z.record(z.string(), EvaluationJobSchema),
    evidence: z.record(z.string(), EvidenceSchema),
    decisions: z.array(DecisionRecordSchema),
    budget: BudgetSchema,
    runner: z.object({ cacheHits: z.number(), merged: z.number(), avoidedMatches: z.number() }).strict(),
    issues: z.record(z.string(), IssueTicketSchema),
    snapshots: z.record(z.string(), ReleaseSnapshotSchema),
    currentSnapshot: RtsHashSchema.optional(),
    runs: z.array(RunRecordSchema),
  })
  .strict();
export type RtsRegistryState = z.infer<typeof RtsRegistryStateSchema>;

export function emptyRegistryState(): RtsRegistryState {
  return {
    version: 1,
    revision: 0,
    events: {},
    methods: {},
    transitions: {},
    counters: {},
    libraries: {},
    transitionSets: {},
    genomes: {},
    jobs: {},
    evidence: {},
    decisions: [],
    budget: { limitMatches: 0, limitWallClockMs: 0, spentMatches: 0, spentWallClockMs: 0, ledger: [] },
    runner: { cacheHits: 0, merged: 0, avoidedMatches: 0 },
    issues: {},
    snapshots: {},
    runs: [],
  };
}

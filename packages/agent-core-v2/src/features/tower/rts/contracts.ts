import { z } from 'zod';

import { rtsHash, sortedUnique } from './hash';

export const RTS_SCHEMA_VERSION = 1;

export const RtsIdSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/, {
  error: 'must be 1-128 characters of letters, digits, ".", "_", ":", "/", or "-", starting with a letter or digit',
});
export const RtsHashSchema = z.string().regex(/^[0-9a-f]{64}$/, { error: 'must be a sha256 hex digest' });
export const RtsCommitSchema = z.string().regex(/^[0-9a-f]{40}$/, { error: 'must be a full commit SHA' });
const TextSchema = z.string().trim().min(1);
const ScalarSchema = z.union([z.boolean(), z.number(), z.string()]);
export type RtsScalar = z.infer<typeof ScalarSchema>;

export const ArtifactRefSchema = z
  .object({ path: TextSchema, sha256: RtsHashSchema.optional(), note: z.string().optional() })
  .strict();
export type ArtifactRef = z.infer<typeof ArtifactRefSchema>;

const ValueSchema = z.union([ScalarSchema, z.object({ param: RtsIdSchema }).strict()]);
export type RtsValue = z.infer<typeof ValueSchema>;

export const ConditionSchema = z
  .object({ fact: RtsIdSchema, op: z.enum(['eq', 'ne', 'gte', 'lte']), value: ValueSchema })
  .strict();
export type RtsCondition = z.infer<typeof ConditionSchema>;

export const EffectSchema = z
  .object({ fact: RtsIdSchema, op: z.enum(['set', 'add']), value: ValueSchema })
  .strict();
export type RtsEffect = z.infer<typeof EffectSchema>;

const ResourceDemandSchema = z.object({ resource: RtsIdSchema, amount: z.number().positive() }).strict();
export type ResourceDemand = z.infer<typeof ResourceDemandSchema>;

const NetworkNodeSchema = z
  .object({ id: RtsIdSchema, task: RtsIdSchema, after: z.array(RtsIdSchema).default([]) })
  .strict();
export type NetworkNode = z.infer<typeof NetworkNodeSchema>;

const AtomicTaskSchema = z
  .object({
    id: RtsIdSchema,
    preconditions: z.array(ConditionSchema).default([]),
    effects: z.array(EffectSchema).default([]),
    resources: z.array(ResourceDemandSchema).default([]),
    ownership: z.array(RtsIdSchema).default([]),
    duration: z.number().int().min(1).optional(),
  })
  .strict();
export type AtomicTask = z.infer<typeof AtomicTaskSchema>;

const CompoundTaskSchema = z
  .object({
    id: RtsIdSchema,
    required: z.boolean().default(false),
    inputs: z.array(RtsIdSchema).default([]),
    outputs: z.array(RtsIdSchema).default([]),
  })
  .strict();
export type CompoundTask = z.infer<typeof CompoundTaskSchema>;

function duplicates(values: readonly string[]): string[] {
  return sortedUnique(values.filter((value, index) => values.indexOf(value) !== index));
}

export const AhtnKernelSchema = z
  .object({
    schemaVersion: z.literal(RTS_SCHEMA_VERSION),
    interfaceVersion: RtsIdSchema,
    rootTask: RtsIdSchema,
    observableFacts: z.array(RtsIdSchema),
    atomicTasks: z.array(AtomicTaskSchema).min(1),
    compoundTasks: z.array(CompoundTaskSchema).min(1),
    resources: z.array(z.object({ id: RtsIdSchema, capacity: z.number().positive() }).strict()).default([]),
  })
  .strict()
  .superRefine((kernel, ctx) => {
    const ids = [...kernel.atomicTasks, ...kernel.compoundTasks].map((task) => task.id);
    for (const id of duplicates(ids)) {
      ctx.addIssue({ code: 'custom', path: ['compoundTasks'], message: `task "${id}" is declared twice` });
    }
    for (const id of duplicates(kernel.resources.map((resource) => resource.id))) {
      ctx.addIssue({ code: 'custom', path: ['resources'], message: `resource "${id}" is declared twice` });
    }
    if (!kernel.compoundTasks.some((task) => task.id === kernel.rootTask)) {
      ctx.addIssue({
        code: 'custom',
        path: ['rootTask'],
        message: `root task "${kernel.rootTask}" is not a declared compound task`,
      });
    }
  });
export type AhtnKernel = z.infer<typeof AhtnKernelSchema>;

const MethodParameterSchema = z
  .object({
    id: RtsIdSchema,
    source: z.enum(['game-data', 'state', 'config']),
    ref: TextSchema,
    value: ScalarSchema,
  })
  .strict();

export const MethodPackageSchema = z
  .object({
    methodId: RtsIdSchema,
    version: RtsIdSchema,
    task: RtsIdSchema,
    interfaceVersion: RtsIdSchema,
    inputs: z.array(RtsIdSchema).default([]),
    outputs: z.array(RtsIdSchema).default([]),
    parameters: z.array(MethodParameterSchema).default([]),
    preconditions: z.array(ConditionSchema).default([]),
    continueConditions: z.array(ConditionSchema).default([]),
    effects: z.array(EffectSchema).default([]),
    subtasks: z.array(NetworkNodeSchema).min(1).max(24),
    resources: z.array(ResourceDemandSchema).default([]),
    ownership: z.array(RtsIdSchema).default([]),
    interruptPoints: z.array(RtsIdSchema).default([]),
    entryStates: z.array(z.object({ id: RtsIdSchema, completed: z.array(RtsIdSchema).min(1) }).strict()).optional(),
    exitStates: z.array(RtsIdSchema).min(1),
    requires: z.array(RtsIdSchema).default([]),
    code: z.object({ commit: RtsCommitSchema, paths: z.array(TextSchema).min(1), packageHash: RtsHashSchema }).strict(),
    tests: z.array(ArtifactRefSchema).min(1),
    results: z.array(ArtifactRefSchema).default([]),
  })
  .strict()
  .superRefine((method, ctx) => {
    const nodes = new Set(method.subtasks.map((node) => node.id));
    for (const id of duplicates(method.subtasks.map((node) => node.id))) {
      ctx.addIssue({ code: 'custom', path: ['subtasks'], message: `node "${id}" is declared twice` });
    }
    for (const node of method.subtasks) {
      for (const dep of node.after) {
        if (!nodes.has(dep)) {
          ctx.addIssue({ code: 'custom', path: ['subtasks'], message: `node "${node.id}" follows unknown node "${dep}"` });
        }
      }
    }
    for (const point of method.interruptPoints) {
      if (!nodes.has(point)) {
        ctx.addIssue({ code: 'custom', path: ['interruptPoints'], message: `interrupt point "${point}" is not a node` });
      }
    }
    for (const id of duplicates((method.entryStates ?? []).map((state) => state.id))) {
      ctx.addIssue({ code: 'custom', path: ['entryStates'], message: `entry state "${id}" is declared twice` });
    }
    for (const state of method.entryStates ?? []) {
      const refuse = (message: string): void => {
        ctx.addIssue({ code: 'custom', path: ['entryStates'], message: `entry state "${state.id}" ${message}` });
      };
      if (state.id === 'start') refuse('is reserved: every method can start from the beginning without declaring it');
      const completed = new Set(state.completed);
      const unknown = state.completed.filter((id) => !nodes.has(id));
      if (unknown.length > 0) {
        refuse(`lists ${unknown.join(', ')}, but "completed" takes ids of this method's own subtasks: ${[...nodes].join(', ')}`);
      }
      for (const node of method.subtasks) {
        const missing = node.after.filter((dep) => !completed.has(dep));
        if (completed.has(node.id) && missing.length > 0) {
          refuse(`completes "${node.id}" without ${missing.join(', ')}, which it follows`);
        }
      }
    }
    if (topologicalOrder(method.subtasks) === undefined) {
      ctx.addIssue({ code: 'custom', path: ['subtasks'], message: 'subtask ordering contains a cycle' });
    }
    const params = new Set(method.parameters.map((parameter) => parameter.id));
    const values = [
      ...method.preconditions,
      ...method.continueConditions,
      ...method.effects,
    ].map((item) => item.value);
    for (const value of values) {
      if (typeof value === 'object' && !params.has(value.param)) {
        ctx.addIssue({ code: 'custom', path: ['parameters'], message: `parameter "${value.param}" is not declared` });
      }
    }
  });
export type MethodPackage = z.infer<typeof MethodPackageSchema>;

export function topologicalOrder(nodes: readonly NetworkNode[]): NetworkNode[] | undefined {
  const pending = [...nodes].toSorted((a, b) => (a.id < b.id ? -1 : 1));
  const done = new Set<string>();
  const ordered: NetworkNode[] = [];
  while (pending.length > 0) {
    const index = pending.findIndex((node) => node.after.every((dep) => done.has(dep)));
    if (index === -1) return undefined;
    const [node] = pending.splice(index, 1);
    ordered.push(node!);
    done.add(node!.id);
  }
  return ordered;
}

export const TransitionSchema = z
  .object({
    transitionId: RtsIdSchema,
    version: RtsIdSchema,
    interfaceVersion: RtsIdSchema,
    fromMethod: RtsIdSchema,
    toMethod: RtsIdSchema,
    exitState: RtsIdSchema,
    guard: z.array(ConditionSchema).min(1),
    bridge: z.array(RtsIdSchema).default([]),
    arrivalState: RtsIdSchema,
    code: z.object({ commit: RtsCommitSchema, paths: z.array(TextSchema).min(1), packageHash: RtsHashSchema }).strict(),
    tests: z.array(ArtifactRefSchema).min(1),
  })
  .strict()
  .superRefine((transition, ctx) => {
    if (transition.guard.some((condition) => typeof condition.value === 'object')) {
      ctx.addIssue({ code: 'custom', path: ['guard'], message: 'transition guards must use literal values' });
    }
    if (transition.fromMethod === transition.toMethod) {
      ctx.addIssue({ code: 'custom', path: ['toMethod'], message: 'a transition must change the method' });
    }
  });
export type RtsTransition = z.infer<typeof TransitionSchema>;

export const MethodLibraryVersionSchema = z
  .object({
    schemaVersion: z.literal(RTS_SCHEMA_VERSION),
    kernel: AhtnKernelSchema,
    methods: z.array(MethodPackageSchema),
    libraryHash: RtsHashSchema,
  })
  .strict();
export type MethodLibraryVersion = z.infer<typeof MethodLibraryVersionSchema>;

export const TransitionSetVersionSchema = z
  .object({
    schemaVersion: z.literal(RTS_SCHEMA_VERSION),
    libraryHash: RtsHashSchema,
    transitions: z.array(TransitionSchema),
    transitionSetHash: RtsHashSchema,
  })
  .strict();
export type TransitionSetVersion = z.infer<typeof TransitionSetVersionSchema>;

export function createMethodLibrary(
  kernel: AhtnKernel,
  methods: readonly MethodPackage[],
): MethodLibraryVersion {
  const sorted = methods.toSorted((a, b) => (a.methodId < b.methodId ? -1 : 1));
  const [repeated] = duplicates(sorted.map((method) => method.methodId));
  if (repeated !== undefined) throw new TypeError(`method "${repeated}" appears twice in one library version`);
  const content = { schemaVersion: RTS_SCHEMA_VERSION, kernel, methods: sorted } as const;
  return { ...content, libraryHash: rtsHash(content) };
}

export function createTransitionSet(
  library: MethodLibraryVersion,
  transitions: readonly RtsTransition[],
): TransitionSetVersion {
  const sorted = transitions.toSorted((a, b) => (a.transitionId < b.transitionId ? -1 : 1));
  const [repeated] = duplicates(sorted.map((transition) => transition.transitionId));
  if (repeated !== undefined) throw new TypeError(`transition "${repeated}" appears twice in one transition set`);
  const content = {
    schemaVersion: RTS_SCHEMA_VERSION,
    libraryHash: library.libraryHash,
    transitions: sorted,
  } as const;
  return { ...content, transitionSetHash: rtsHash(content) };
}

export const GenomeSchema = z
  .object({
    schemaVersion: z.literal(RTS_SCHEMA_VERSION),
    libraryHash: RtsHashSchema,
    transitionSetHash: RtsHashSchema,
    methods: z.record(RtsIdSchema, z.array(RtsIdSchema)),
    transitions: z.array(RtsIdSchema),
    genomeHash: RtsHashSchema,
  })
  .strict();
export type Genome = z.infer<typeof GenomeSchema>;

export const GenomeLineageSchema = z
  .object({
    parents: z.array(RtsHashSchema),
    generation: z.number().int().min(0),
    seed: z.number().int(),
    operators: z.array(z.string()),
  })
  .strict();
export type GenomeLineage = z.infer<typeof GenomeLineageSchema>;

export function createGenome(input: {
  readonly libraryHash: string;
  readonly transitionSetHash: string;
  readonly methods: Readonly<Record<string, readonly string[]>>;
  readonly transitions: readonly string[];
}): Genome {
  const content = {
    schemaVersion: RTS_SCHEMA_VERSION,
    libraryHash: input.libraryHash,
    transitionSetHash: input.transitionSetHash,
    methods: Object.fromEntries(
      Object.entries(input.methods)
        .map(([task, methods]) => [task, sortedUnique(methods)] as const)
        .filter(([, methods]) => methods.length > 0)
        .toSorted(([a], [b]) => (a < b ? -1 : 1)),
    ),
    transitions: sortedUnique(input.transitions),
  } as const;
  return { ...content, genomeHash: rtsHash(content) };
}

export function isGenomeIntact(genome: Genome): boolean {
  return createGenome(genome).genomeHash === genome.genomeHash;
}

export const FidelitySchema = z.enum(['L0', 'L1', 'L2', 'L3', 'L4']);
export type Fidelity = z.infer<typeof FidelitySchema>;
export const EngineModeSchema = z.enum(['none', 'abstract', 'approx-fast', 'exact-fast', 'official']);
export type EngineMode = z.infer<typeof EngineModeSchema>;
export const PairingSchema = z.enum(['none', 'same-seed', 'swap-seats']);

export const EvaluationKeySchema = z
  .object({
    genomeHash: RtsHashSchema,
    libraryHash: RtsHashSchema,
    transitionSetHash: RtsHashSchema,
    baseline: RtsIdSchema,
    botBuild: RtsIdSchema,
    candidateCommit: RtsCommitSchema.optional(),
    interfaceVersion: RtsIdSchema,
    engineVersion: RtsIdSchema,
    engineMode: EngineModeSchema,
    panel: z.enum(['training', 'holdout', 'full-regression']),
    maps: z.array(RtsIdSchema),
    opponents: z.array(RtsIdSchema),
    seeds: z.array(z.number().int()),
    pairing: PairingSchema,
    fidelity: FidelitySchema,
  })
  .strict()
  .superRefine((key, ctx) => {
    const engineLevels: Record<Fidelity, readonly EngineMode[]> = {
      L0: ['none'],
      L1: ['none'],
      L2: ['abstract', 'approx-fast'],
      L3: ['exact-fast', 'official'],
      L4: ['official'],
    };
    if (!engineLevels[key.fidelity].includes(key.engineMode)) {
      ctx.addIssue({
        code: 'custom',
        path: ['engineMode'],
        message: `${key.fidelity} evidence requires engine mode ${engineLevels[key.fidelity].join(' or ')}, not "${key.engineMode}"`,
      });
    }
    const plays = key.fidelity !== 'L0' && key.fidelity !== 'L1';
    if (plays && (key.maps.length === 0 || key.opponents.length === 0 || key.seeds.length === 0)) {
      ctx.addIssue({ code: 'custom', path: ['maps'], message: `${key.fidelity} needs at least one map, opponent, and seed` });
    }
    if (plays && key.pairing === 'none') {
      ctx.addIssue({ code: 'custom', path: ['pairing'], message: `${key.fidelity} comparisons must be paired` });
    }
    if (key.fidelity !== 'L0' && key.candidateCommit === undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['candidateCommit'],
        message: `${key.fidelity} evidence must name the exact candidate commit`,
      });
    }
  });
export type EvaluationKey = z.infer<typeof EvaluationKeySchema>;

export const EvidenceBindingSchema = z
  .object({
    genomeHash: RtsHashSchema,
    libraryHash: RtsHashSchema,
    transitionSetHash: RtsHashSchema,
    interfaceVersion: RtsIdSchema,
    candidateCommit: RtsCommitSchema,
    botBuild: RtsIdSchema,
    baseline: RtsIdSchema,
    engineVersion: RtsIdSchema,
  })
  .strict();
export type EvidenceBinding = z.infer<typeof EvidenceBindingSchema>;
export type BuildBinding = Omit<EvidenceBinding, 'genomeHash'>;

export function staleFields(
  key: Partial<Record<keyof EvidenceBinding, string | undefined>>,
  expected: Partial<EvidenceBinding>,
): string[] {
  return (Object.keys(expected) as (keyof EvidenceBinding)[]).filter((field) => key[field] !== expected[field]);
}

export function normalizeEvaluationKey(key: EvaluationKey): EvaluationKey {
  return {
    ...key,
    maps: sortedUnique(key.maps),
    opponents: sortedUnique(key.opponents),
    seeds: [...new Set(key.seeds)].toSorted((a, b) => a - b),
  };
}

export function evaluationKeyHash(key: EvaluationKey): string {
  return rtsHash(normalizeEvaluationKey(key));
}

export function plannedMatches(key: EvaluationKey): number {
  if (key.fidelity === 'L0' || key.fidelity === 'L1') return 0;
  const normalized = normalizeEvaluationKey(key);
  const pairs = normalized.maps.length * normalized.opponents.length * normalized.seeds.length;
  return pairs * (key.pairing === 'swap-seats' ? 4 : 2);
}

export const EvaluationRequestSchema = z
  .object({
    key: EvaluationKeySchema,
    budget: z
      .object({ matches: z.number().int().min(0), wallClockMs: z.number().int().positive() })
      .strict(),
    priority: z.number().min(0).max(100).default(50),
    reason: TextSchema,
  })
  .strict()
  .superRefine((request, ctx) => {
    const planned = plannedMatches(request.key);
    if (request.budget.matches < planned) {
      ctx.addIssue({
        code: 'custom',
        path: ['budget', 'matches'],
        message: `the panel needs ${String(planned)} matches but the budget allows ${String(request.budget.matches)}`,
      });
    }
  });
export type EvaluationRequest = z.infer<typeof EvaluationRequestSchema>;

export const MatchOutcomeSchema = z.enum(['win', 'loss', 'draw', 'timeout', 'invalid']);
export type MatchOutcome = z.infer<typeof MatchOutcomeSchema>;

export const PairedOutcomeSchema = z
  .object({
    map: RtsIdSchema,
    opponent: RtsIdSchema,
    seed: z.number().int(),
    seat: z.enum(['normal', 'swapped']),
    condition: RtsIdSchema.default('default'),
    baseline: MatchOutcomeSchema,
    candidate: MatchOutcomeSchema,
    fault: z.enum(['candidate', 'baseline', 'opponent', 'environment']).optional(),
  })
  .strict()
  .superRefine((pair, ctx) => {
    const invalid = pair.baseline === 'invalid' || pair.candidate === 'invalid';
    if (invalid !== (pair.fault !== undefined)) {
      ctx.addIssue({
        code: 'custom',
        path: ['fault'],
        message: 'an invalid pair must name who faulted, and a valid pair must not',
      });
    }
  });
export type PairedOutcome = z.infer<typeof PairedOutcomeSchema>;

export const PerformanceSampleSchema = z
  .object({
    decisionP95Ms: z.number().min(0),
    decisionMaxMs: z.number().min(0),
    timeouts: z.number().int().min(0),
  })
  .strict();

const EvidenceCheckSchema = z
  .object({ name: TextSchema, passed: z.boolean(), detail: z.string().default('') })
  .strict();

const BehaviorSchema = z
  .object({
    compared: z.number().int().min(1),
    changed: z.number().int().min(0),
    triggered: z.record(RtsIdSchema, z.number().int().min(0)),
    samples: z
      .array(
        z
          .object({
            replay: TextSchema,
            frame: z.number().int().min(0),
            baseline: z.array(TextSchema),
            candidate: z.array(TextSchema),
          })
          .strict(),
      )
      .max(200),
  })
  .strict();

export const EvidenceBodySchema = z
  .object({
    pairs: z.array(PairedOutcomeSchema).default([]),
    checks: z.array(EvidenceCheckSchema).default([]),
    behavior: BehaviorSchema.optional(),
    engine: z.object({ version: RtsIdSchema, mode: EngineModeSchema }).strict().optional(),
    performance: PerformanceSampleSchema.optional(),
    elo: z.number().optional(),
    replays: z.array(ArtifactRefSchema).default([]),
    checkpoints: z.array(ArtifactRefSchema).default([]),
    source: ArtifactRefSchema.optional(),
    scope: TextSchema,
    matchesPlayed: z.number().int().min(0),
    wallClockMs: z.number().min(0),
  })
  .strict();
export type EvidenceBody = z.infer<typeof EvidenceBodySchema>;

export const EvidenceSchema = z
  .object({
    schemaVersion: z.literal(RTS_SCHEMA_VERSION),
    key: EvaluationKeySchema,
    keyHash: RtsHashSchema,
    body: EvidenceBodySchema,
    evidenceHash: RtsHashSchema,
  })
  .strict();
export type Evidence = z.infer<typeof EvidenceSchema>;

export function createEvidence(key: EvaluationKey, body: EvidenceBody): Evidence {
  const normalized = normalizeEvaluationKey(key);
  const content = {
    schemaVersion: RTS_SCHEMA_VERSION,
    key: normalized,
    keyHash: evaluationKeyHash(normalized),
    body,
  } as const;
  return { ...content, evidenceHash: rtsHash(content) };
}

export function isEvidenceIntact(evidence: Evidence): boolean {
  return createEvidence(evidence.key, evidence.body).evidenceHash === evidence.evidenceHash;
}

function behaviorProblems(body: EvidenceBody): string[] {
  const { behavior } = body;
  if (behavior === undefined) {
    return ['L1 evidence must carry `behavior`: recorded states replayed through the baseline and the candidate — a passed check does not show a behavior change'];
  }
  const problems: string[] = [];
  if (behavior.changed > behavior.compared) problems.push('more states changed than were compared');
  if (behavior.changed > 0 && behavior.samples.length === 0) problems.push('a behavior change must cite at least one changed state');
  if (behavior.samples.length > behavior.changed) problems.push('more changed states are cited than were counted');
  const replays = new Set(body.replays.filter((ref) => ref.sha256 !== undefined).map((ref) => ref.path));
  if (replays.size === 0) problems.push('L1 evidence must list the replays it used with sha256');
  for (const sample of behavior.samples) {
    const label = `${sample.replay} frame ${String(sample.frame)}`;
    if (!replays.has(sample.replay)) problems.push(`${label} is not in a listed replay`);
    if (rtsHash(sample.baseline) === rtsHash(sample.candidate)) problems.push(`${label} has the same commands on both sides`);
  }
  return problems;
}

export function evidenceKeyProblems(key: EvaluationKey, body: EvidenceBody): string[] {
  const problems: string[] = [];
  const unhashed = (refs: readonly ArtifactRef[]): boolean => refs.some((ref) => ref.sha256 === undefined);
  if (key.fidelity === 'L0' || key.fidelity === 'L1') {
    if (body.pairs.length > 0) problems.push(`${key.fidelity} evidence cannot carry match outcomes`);
    if (key.fidelity === 'L0') {
      if (body.checks.length === 0) problems.push('L0 evidence must list its checks');
      return problems;
    }
    return [...problems, ...behaviorProblems(body)];
  }
  if (key.fidelity !== 'L2') {
    if (body.engine?.version !== key.engineVersion || body.engine.mode !== key.engineMode) {
      problems.push(
        `the result was not produced by ${key.engineVersion} in ${key.engineMode} mode (it reports ${body.engine === undefined ? 'no engine' : `${body.engine.version} in ${body.engine.mode} mode`})`,
      );
    }
    const refs = key.fidelity === 'L3' ? body.checkpoints : body.replays;
    if (refs.length === 0 || unhashed(refs)) {
      problems.push(`${key.fidelity} evidence must list its ${key.fidelity === 'L3' ? 'engine checkpoints' : 'match replays'} with sha256`);
    }
  }
  const expected = new Set<string>();
  for (const map of key.maps) {
    for (const opponent of key.opponents) {
      for (const seed of key.seeds) {
        for (const seat of key.pairing === 'swap-seats' ? ['normal', 'swapped'] : ['normal']) {
          expected.add(`${map}\u0000${opponent}\u0000${String(seed)}\u0000${seat}`);
        }
      }
    }
  }
  const seen = new Set<string>();
  for (const pair of body.pairs) {
    const cell = `${pair.map}\u0000${pair.opponent}\u0000${String(pair.seed)}\u0000${pair.seat}`;
    const label = `${pair.map} vs ${pair.opponent} seed ${String(pair.seed)} ${pair.seat}`;
    if (!expected.has(cell)) problems.push(`${label} is not in the requested panel`);
    const unique = `${cell}\u0000${pair.condition}`;
    if (seen.has(unique)) problems.push(`${label} (${pair.condition}) is reported twice`);
    seen.add(unique);
    expected.delete(cell);
  }
  if (body.matchesPlayed < body.pairs.length) {
    problems.push(`${String(body.pairs.length)} pairs cannot come from ${String(body.matchesPlayed)} matches`);
  }
  if (body.pairs.length === 0) {
    problems.push('no paired outcome was reported');
  } else if (key.fidelity === 'L4' && expected.size > 0) {
    problems.push(`${String(expected.size)} panel cell(s) have no outcome`);
  }
  return problems;
}

export const ReleaseSnapshotSchema = z
  .object({
    schemaVersion: z.literal(RTS_SCHEMA_VERSION),
    genomeHash: RtsHashSchema,
    libraryHash: RtsHashSchema,
    transitionSetHash: RtsHashSchema,
    candidateCommit: RtsCommitSchema,
    baseCommit: RtsCommitSchema,
    botBuild: RtsIdSchema,
    interfaceVersion: RtsIdSchema,
    engineVersion: RtsIdSchema,
    evidence: z.array(RtsHashSchema),
    missions: z.array(z.string()),
    promptConfigs: z.array(RtsHashSchema),
    baseline: RtsIdSchema,
    skipped: z.array(z.object({ level: FidelitySchema, reason: z.string() }).strict()),
    runtimeTraces: z.array(RtsHashSchema),
    policy: z.record(z.string(), z.number()),
    policyHash: RtsHashSchema,
    bindingHash: RtsHashSchema,
    previous: RtsHashSchema.optional(),
    notes: z.string().default(''),
    snapshotId: RtsHashSchema,
  })
  .strict();
export type ReleaseSnapshot = z.infer<typeof ReleaseSnapshotSchema>;

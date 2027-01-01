import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readFile, realpath, stat } from 'node:fs/promises';
import { relative, resolve, sep } from 'node:path';
import { pipeline } from 'node:stream/promises';

import { z } from 'zod';

import { toInputJsonSchema } from '#/tool/input-schema';

import { branchTip, GitError, isAncestor, tryGit } from '../protocol/git';
import { rebaseWaiversOf } from '../protocol/missionGate';
import { RTS_RESULTS_DIR, TOWER_NAME } from '../protocol/paths';
import { TowerProtocolError, type TowerStore } from '../protocol/store';
import type { TowerState } from '../protocol/types';
import { pairAresRows, parseAresRows } from './aresAdapter';
import {
  AhtnKernelSchema,
  createEvidence,
  createMethodLibrary,
  createTransitionSet,
  EngineModeSchema,
  EvaluationRequestSchema,
  EvidenceBodySchema,
  FidelitySchema,
  normalizeEvaluationKey,
  PairingSchema,
  plannedMatches,
  RTS_SCHEMA_VERSION,
  RtsCommitSchema,
  RtsHashSchema,
  RtsIdSchema,
  staleFields,
  type AhtnKernel,
  type ArtifactRef,
  type BuildBinding,
  type EvidenceBody,
  type Genome,
  type MethodLibraryVersion,
  type MethodPackage,
  type RtsTransition,
  type TransitionSetVersion,
} from './contracts';
import { checkRuntimeTrace, RuntimeTraceSchema, type ConformanceRecord } from './conformance';
import {
  engineModeKey,
  EngineComparisonSchema,
  EngineQualificationPolicySchema,
  qualifyEngineMode,
} from './engineModes';
import { RTS_EVENT_HELP } from './eventHelp';
import { createRtsEvent, renderRtsBody, RTS_EVENT_PAYLOADS, type RtsEvent } from './events';
import { comparePromptTrials, createPromptExperiment, PromptExperimentPlanSchema, PromptTrialSchema } from './experiment';
import { assessFitness, evolve, searchEvidence, selectParents } from './genetic';
import { rtsHash, textHash } from './hash';
import { deriveGraphs, methodKey, recordEvent, transitionKey } from './intake';
import { l0Evidence, validateGenome } from './l0';
import BRIEFING_GUIDE from './prompts/briefing-guide.md?raw';
import { readRecovery } from './recovery';
import { recordRunUsage, RtsRegistry } from './registry';
import type { RtsRegistryState, RtsRunUsage } from './registryState';
import {
  createReleaseSnapshot,
  evaluateReleaseGate,
  ReleasePolicySchema,
  type ReleaseGateInput,
  type ReleaseMissionState,
} from './releaseGate';
import { RTS_EVENT_TYPES, RTS_ROLE_DEFINITIONS } from './roles';
import {
  claimJobs,
  expireLeases,
  failJob,
  heartbeatJob,
  remainingBudget,
  settleJob,
  submitEvaluation,
  type ClaimedJob,
} from './runner';
import RTS_API_GUIDE from './rts-api.md?raw';
import { asyncHalvingDecisions, sequentialDecision, summarizePairs } from './statistics';

export const RTS_WORKER_METHODS = ['rts.help', 'rts.status', 'rts.get'] as const;
export const RTS_MAIN_METHODS = [
  ...RTS_WORKER_METHODS,
  'rts.freeze',
  'rts.budget',
  'rts.qualify',
  'rts.conform',
  'rts.experiment',
  'rts.compare',
  'rts.evolve',
  'rts.request',
  'rts.claim',
  'rts.heartbeat',
  'rts.settle',
  'rts.fail',
  'rts.assess',
  'rts.decide',
  'rts.gate',
  'rts.promote',
  'rts.rollback',
] as const;
export type RtsMethod = (typeof RTS_MAIN_METHODS)[number];

export function isRtsMethod(method: string): method is RtsMethod {
  return (RTS_MAIN_METHODS as readonly string[]).includes(method);
}

export function isRtsMutation(method: RtsMethod): boolean {
  return !(RTS_WORKER_METHODS as readonly string[]).includes(method) && method !== 'rts.gate';
}

const MAX_RESULTS_BYTES = 32 * 1024 * 1024;
const BuildSchema = z
  .object({
    baseline: RtsIdSchema,
    botBuild: RtsIdSchema,
    candidateCommit: RtsCommitSchema,
    engineVersion: RtsIdSchema,
  })
  .strict();
const PanelSchema = z
  .object({
    ...BuildSchema.shape,
    engineMode: EngineModeSchema,
    panel: z.enum(['training', 'holdout', 'full-regression']).default('training'),
    maps: z.array(RtsIdSchema).default([]),
    opponents: z.array(RtsIdSchema).default([]),
    seeds: z.array(z.number().int()).default([]),
    pairing: PairingSchema.default('swap-seats'),
    fidelity: FidelitySchema,
  })
  .strict();
const CandidateSchema = z
  .object({
    genomeHash: RtsHashSchema,
    ...BuildSchema.shape,
    policy: ReleasePolicySchema.partial().default({}),
  })
  .strict();
const LeaseSchema = { jobId: RtsHashSchema, leaseId: z.string().min(1) };

export const RTS_METHOD_INPUTS = {
  'rts.help': z.object({ event: z.enum(RTS_EVENT_TYPES).optional() }).strict(),
  'rts.status': z.object({}).strict(),
  'rts.get': z
    .object({
      kind: z.enum(['method', 'transition', 'counter', 'library', 'transitionSet', 'genome', 'job', 'evidence', 'issue', 'snapshot', 'event', 'run', 'conformance', 'experiment']),
      id: z.string().min(1),
    })
    .strict(),
  'rts.freeze': z
    .object({
      kernel: AhtnKernelSchema.optional(),
      kernelMission: z.string().optional(),
      kernelFile: z.string().min(1).optional(),
    })
    .strict()
    .refine((value) => value.kernelFile === undefined || (value.kernel === undefined && value.kernelMission === undefined), {
      error: 'pass either kernelFile, or kernel with kernelMission',
    }),
  'rts.budget': z.object({ matches: z.number().int().min(0), wallClockMs: z.number().min(0) }).strict(),
  'rts.qualify': z
    .object({ resultsFile: z.string().min(1), policy: EngineQualificationPolicySchema.partial().default({}) })
    .strict(),
  'rts.conform': z.object({ genomeHash: RtsHashSchema, candidate: BuildSchema, traceFile: z.string().min(1) }).strict(),
  'rts.experiment': PromptExperimentPlanSchema,
  'rts.compare': z.object({ experimentId: RtsIdSchema, trials: z.array(PromptTrialSchema).min(1) }).strict(),
  'rts.evolve': z
    .object({
      seed: z.number().int(),
      size: z.number().int().min(1).max(64),
      parents: z.number().int().min(1).max(64).default(8),
      candidate: BuildSchema.optional(),
      evaluate: PanelSchema.optional(),
      wallClockMsPerJob: z.number().int().positive().default(3_600_000),
    })
    .strict(),
  'rts.request': EvaluationRequestSchema,
  'rts.claim': z
    .object({ limit: z.number().int().min(1).max(32).default(1), graceMs: z.number().int().min(0).max(3_600_000).default(600_000) })
    .strict(),
  'rts.heartbeat': z.object({ ...LeaseSchema, extendMs: z.number().int().positive() }).strict(),
  'rts.settle': z
    .object({
      ...LeaseSchema,
      resultsFile: z.string().min(1).optional(),
      ares: z.object({ baselineFile: z.string().min(1), candidateFile: z.string().min(1) }).strict().optional(),
      body: EvidenceBodySchema.partial().optional(),
    })
    .strict()
    .refine((value) => value.resultsFile === undefined || value.body === undefined, {
      error: 'pass either resultsFile or body, with optional ares files',
    }),
  'rts.fail': z
    .object({
      ...LeaseSchema,
      error: z.string().min(1),
      matchesPlayed: z.number().int().min(0),
      wallClockMs: z.number().min(0),
      retry: z.boolean().default(true),
    })
    .strict(),
  'rts.assess': z
    .object({ fidelity: z.enum(['L2', 'L3', 'L4']), candidate: BuildSchema, eta: z.number().gt(1).default(2) })
    .strict(),
  'rts.decide': z
    .object({
      genomeHash: RtsHashSchema,
      candidate: BuildSchema,
      level: FidelitySchema,
      decision: z.enum(['advance', 'hold', 'stop', 'skip']),
      reason: z.string().trim().min(1),
      evidence: z.array(RtsHashSchema).default([]),
    })
    .strict(),
  'rts.gate': CandidateSchema,
  'rts.promote': CandidateSchema.extend({ notes: z.string().default('') }),
  'rts.rollback': z.object({ reason: z.string().trim().min(1) }).strict(),
} as const satisfies Record<RtsMethod, z.ZodType>;
type Input<M extends RtsMethod> = z.infer<(typeof RTS_METHOD_INPUTS)[M]>;

export interface RtsServiceContext {
  readonly store: TowerStore;
  readonly caller: string;
  readonly runningAgentIds: ReadonlySet<string>;
  readonly notify: (to: string, subject: string, body: string) => Promise<void>;
  readonly usageOf?: (run: { readonly sessionId: string; readonly agentId: string }) => readonly RtsRunUsage[];
  readonly onUserStopsShown?: () => void;
  readonly now?: () => Date;
}

export async function callRts(method: RtsMethod, input: unknown, context: RtsServiceContext): Promise<unknown> {
  const isMain = context.caller === TOWER_NAME;
  if (!isMain && !(RTS_WORKER_METHODS as readonly string[]).includes(method)) {
    throw new TowerProtocolError(`tower.${method} is only available to the main agent`);
  }
  const parsed = RTS_METHOD_INPUTS[method].safeParse(input ?? {});
  if (!parsed.success) {
    const detail = parsed.error.issues
      .slice(0, 8)
      .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
      .join('; ');
    throw new TypeError(`invalid arguments for tower.${method}: ${detail}`);
  }
  return new RtsService(context, isMain).call(method, parsed.data as never);
}

class RtsService {
  private readonly registry: RtsRegistry;
  private readonly now: Date;

  constructor(
    private readonly context: RtsServiceContext,
    private readonly isMain: boolean,
  ) {
    this.registry = new RtsRegistry(context.store);
    this.now = context.now?.() ?? new Date();
  }

  async call(method: RtsMethod, input: never): Promise<unknown> {
    switch (method) {
      case 'rts.help':
        return this.help(input);
      case 'rts.status':
        return this.status();
      case 'rts.get':
        return this.get(input);
      case 'rts.freeze':
        return this.freeze(input);
      case 'rts.budget':
        return this.budget(input);
      case 'rts.qualify':
        return this.qualify(input);
      case 'rts.conform':
        return this.conform(input);
      case 'rts.experiment':
        return this.experiment(input);
      case 'rts.compare':
        return this.compare(input);
      case 'rts.evolve':
        return this.evolve(input);
      case 'rts.request':
        return this.request(input);
      case 'rts.claim':
        return this.claim(input);
      case 'rts.heartbeat':
        return this.heartbeat(input);
      case 'rts.settle':
        return this.settle(input);
      case 'rts.fail':
        return this.fail(input);
      case 'rts.assess':
        return this.assess(input);
      case 'rts.decide':
        return this.decide(input);
      case 'rts.gate':
        return this.gate(input);
      case 'rts.promote':
        return this.promote(input);
      case 'rts.rollback':
        return this.rollback(input);
    }
  }

  private help(input: Input<'rts.help'>): unknown {
    if (input.event !== undefined) {
      const help = RTS_EVENT_HELP[input.event];
      const body = { schemaVersion: RTS_SCHEMA_VERSION, eventId: '<unique id>', payload: '<payload>' };
      return {
        output: [
          `${input.event}: send it with tower.send, subject "${input.event}", body JSON.stringify(${JSON.stringify(body)}).`,
          ...(help === undefined
            ? []
            : [`Example payload, with values from another match:\n${JSON.stringify(help.example, null, 1)}`, ...help.rules.map((rule) => `- ${rule}`)]),
          'The field `payloadSchema` of this result has the full JSON schema.',
        ].join('\n'),
        subject: input.event,
        body,
        ...help,
        payloadSchema: toInputJsonSchema(RTS_EVENT_PAYLOADS[input.event]),
        roles: Object.entries(RTS_ROLE_DEFINITIONS)
          .filter(([, role]) => role.events.includes(input.event!))
          .map(([name]) => name),
      };
    }
    return this.isMain
      ? { output: `${RTS_API_GUIDE.trim()}\n\n# Briefing\n\n${BRIEFING_GUIDE.trim()}` }
      : { output: `Pass one of these events: ${RTS_EVENT_TYPES.join(', ')}`, events: RTS_EVENT_TYPES };
  }

  private async status(): Promise<unknown> {
    await this.context.store.load();
    const registry = await this.registry.load();
    const jobs = Object.values(registry.jobs);
    const count = (status: string): number => jobs.filter((job) => job.status === status).length;
    const common = {
      revision: registry.revision,
      interfaceVersion: registry.kernel?.interfaceVersion ?? null,
      library: registry.currentLibrary ?? null,
      transitionSet: registry.currentTransitionSet ?? null,
      methods: Object.keys(registry.methods),
      counters: Object.keys(registry.counters),
      transitions: Object.keys(registry.transitions),
      genomes: Object.keys(registry.genomes).length,
      jobs: {
        queued: count('queued'),
        leased: count('leased'),
        settled: count('settled'),
        failed: count('failed'),
      },
      evidence: Object.values(registry.evidence).map((item) => ({
        evidenceHash: item.evidenceHash,
        genomeHash: item.key.genomeHash,
        fidelity: item.key.fidelity,
        engineMode: item.key.engineMode,
        panel: item.key.panel,
        scope: item.body.scope,
      })),
      openIssues: Object.values(registry.issues)
        .filter((issue) => issue.status === 'open' || issue.status === 'accepted')
        .map(({ issueId, kind, level, status, summary, responsible, origin }) => ({
          issueId,
          kind,
          level,
          status,
          summary,
          responsible,
          from: origin.from,
          missionId: origin.missionId,
        })),
      engineModes: Object.fromEntries(
        Object.entries(registry.engineModes).map(([key, item]) => [key, { qualified: item.qualified, problems: item.problems }]),
      ),
      runtimeTraces: registry.conformance.map(({ traceHash, binding, problems, methods, transitions }) => ({
        traceHash,
        genomeHash: binding.genomeHash,
        botBuild: binding.botBuild,
        conforms: problems.length === 0,
        methods,
        transitions,
      })),
      experiments: Object.values(registry.experiments).map(({ plan, comparisons }) => ({
        experimentId: plan.experimentId,
        comparisons: comparisons.length,
        latestValid: comparisons.at(-1)?.valid ?? null,
      })),
      currentSnapshot: registry.currentSnapshot ?? null,
    };
    if (!this.isMain) return common;
    const recovery = (await readRecovery(this.context.store, this.context.runningAgentIds)) ?? { scenario: 'same-session', steps: [] };
    if (recovery.steps.some((step) => step.userStopped !== undefined)) this.context.onUserStopsShown?.();
    return {
      ...common,
      graphs: deriveGraphs(registry),
      budget: { ...registry.budget, ledger: registry.budget.ledger.length, remaining: remainingBudget(registry) },
      runner: registry.runner,
      recovery,
    };
  }

  private async get(input: Input<'rts.get'>): Promise<unknown> {
    const registry = await this.registry.load();
    const tables: Record<typeof input.kind, Readonly<Record<string, unknown>>> = {
      method: registry.methods,
      transition: registry.transitions,
      counter: registry.counters,
      library: registry.libraries,
      transitionSet: registry.transitionSets,
      genome: registry.genomes,
      job: registry.jobs,
      evidence: registry.evidence,
      issue: registry.issues,
      snapshot: registry.snapshots,
      event: registry.events,
      run: Object.fromEntries(registry.runs.map((run) => [run.name, run])),
      conformance: Object.fromEntries(registry.conformance.map((item) => [item.traceHash, item])),
      experiment: registry.experiments,
    };
    const table = tables[input.kind];
    if (table[input.id] === undefined) {
      const ids = Object.keys(table);
      const more = ids.length > 20 ? ` and ${String(ids.length - 20)} more` : '';
      throw new TowerProtocolError(
        `no ${input.kind} has the id "${input.id}" — ${ids.length === 0 ? 'none is registered' : `registered: ${ids.slice(-20).join(', ')}${more}`}`,
      );
    }
    return table[input.id];
  }

  private async freeze(input: Input<'rts.freeze'>): Promise<unknown> {
    const state = await this.context.store.load();
    if (input.kernel !== undefined && !state.missions.some((mission) => mission.id === input.kernelMission)) {
      throw new TowerProtocolError(
        'a new kernel needs kernelMission: the architecture mission that delivered it. For a kernel file already committed on the base branch, pass only kernelFile: its path from the repository root',
      );
    }
    const committed = input.kernelFile === undefined ? undefined : await this.readKernelFile(input.kernelFile, state.base);
    const incoming = committed?.kernel ?? input.kernel;
    return this.registry.update((registry) => {
      if (incoming !== undefined) {
        const published = [registry.kernel, ...Object.values(registry.libraries).map((item) => item.kernel)].find(
          (item) => item?.interfaceVersion === incoming.interfaceVersion,
        );
        if (published !== undefined && rtsHash(published) !== rtsHash(incoming)) {
          throw new TowerProtocolError(
            `kernel interface ${incoming.interfaceVersion} is already published with different content — publish a new interfaceVersion`,
          );
        }
        registry.kernel = incoming;
        registry.kernelMission =
          committed === undefined ? { missionId: input.kernelMission!, tower: state.createdAt } : undefined;
        registry.kernelFile = committed?.source;
      }
      const { kernel } = registry;
      if (kernel === undefined) {
        throw new TowerProtocolError('no kernel is registered — pass kernelFile, or kernel and kernelMission');
      }
      const latest = new Map<string, { method: MethodPackage; at: string }>();
      const skipped: string[] = [];
      for (const [key, { method, origin }] of Object.entries(registry.methods)) {
        if (method.interfaceVersion !== kernel.interfaceVersion) {
          skipped.push(`${key} targets interface ${method.interfaceVersion}`);
          continue;
        }
        const known = latest.get(method.methodId);
        if (known === undefined || known.at <= origin.at) latest.set(method.methodId, { method, at: origin.at });
      }
      const library = createMethodLibrary(kernel, [...latest.values()].map((entry) => entry.method));
      const edges = new Map<string, { transition: RtsTransition; at: string }>();
      for (const { transition: edge, origin } of Object.values(registry.transitions)) {
        if (edge.interfaceVersion !== kernel.interfaceVersion || !latest.has(edge.fromMethod) || !latest.has(edge.toMethod)) {
          skipped.push(`${transitionKey(edge)} does not fit this library`);
          continue;
        }
        const known = edges.get(edge.transitionId);
        if (known === undefined || known.at <= origin.at) edges.set(edge.transitionId, { transition: edge, at: origin.at });
      }
      const transitions = [...edges.values()].map((entry) => entry.transition);
      const transitionSet = createTransitionSet(library, transitions);
      registry.libraries[library.libraryHash] ??= library;
      registry.transitionSets[transitionSet.transitionSetHash] ??= transitionSet;
      registry.currentLibrary = library.libraryHash;
      registry.currentTransitionSet = transitionSet.transitionSetHash;
      return {
        libraryHash: library.libraryHash,
        transitionSetHash: transitionSet.transitionSetHash,
        methods: library.methods.length,
        transitions: transitions.length,
        skipped,
      };
    });
  }

  private async budget(input: Input<'rts.budget'>): Promise<unknown> {
    await this.context.store.load();
    return this.registry.update((registry) => {
      registry.budget.limitMatches = input.matches;
      registry.budget.limitWallClockMs = input.wallClockMs;
      return { remaining: remainingBudget(registry) };
    });
  }

  private async qualify(input: Input<'rts.qualify'>): Promise<unknown> {
    await this.context.store.load();
    const { path, sha256, text } = await this.readResults(input.resultsFile);
    const parsed = EngineComparisonSchema.safeParse(parseJson(path, text));
    if (!parsed.success) {
      const [issue] = parsed.error.issues;
      throw new TowerProtocolError(`${path} is not an engine comparison: ${issue?.path.join('.') || '(root)'}: ${issue?.message ?? 'invalid'}`);
    }
    const result = qualifyEngineMode(parsed.data, EngineQualificationPolicySchema.parse(input.policy), { path, sha256 });
    await this.registry.update((registry) => {
      registry.engineModes[engineModeKey(result.mode, result.engineVersion)] = result;
    });
    return result;
  }

  private async conform(input: Input<'rts.conform'>): Promise<unknown> {
    await this.context.store.load();
    const { path, sha256, text } = await this.readResults(input.traceFile);
    const parsed = RuntimeTraceSchema.safeParse(parseJson(path, text));
    if (!parsed.success) {
      const [issue] = parsed.error.issues;
      throw new TowerProtocolError(`${path} is not a runtime trace: ${issue?.path.join('.') || '(root)'}: ${issue?.message ?? 'invalid'}`);
    }
    return this.registry.update((registry) => {
      const genome = registry.genomes[input.genomeHash]?.genome;
      if (genome === undefined) throw new TowerProtocolError(`genome ${input.genomeHash.slice(0, 12)} is not registered`);
      const library = registry.libraries[genome.libraryHash]!;
      const transitionSet = registry.transitionSets[genome.transitionSetHash]!;
      const report = checkRuntimeTrace(library, transitionSet, genome, parsed.data);
      const binding = { ...buildBinding(library, transitionSet, input.candidate), genomeHash: genome.genomeHash };
      const record: ConformanceRecord = {
        at: this.now.toISOString(),
        binding,
        traceHash: sha256,
        problems: report.problems.slice(0, 50),
        effectDifferences: [...report.effectDifferences],
        methods: [...report.methods],
        transitions: [...report.transitions],
        events: report.events,
      };
      registry.conformance = [
        ...registry.conformance.filter((item) => item.traceHash !== sha256 || staleFields(item.binding, binding).length > 0),
        record,
      ];
      return { ...record, conforms: report.problems.length === 0 };
    });
  }

  private async experiment(input: Input<'rts.experiment'>): Promise<unknown> {
    await this.context.store.load();
    return this.registry.update((registry) => {
      const experiment = createPromptExperiment(input);
      const known = registry.experiments[input.experimentId];
      if (known !== undefined && known.controlsHash !== experiment.controlsHash) {
        throw new TowerProtocolError(`experiment "${input.experimentId}" already exists with other conditions — use a new id`);
      }
      registry.experiments[input.experimentId] ??= { ...experiment, comparisons: [] };
      return experiment;
    });
  }

  private async compare(input: Input<'rts.compare'>): Promise<unknown> {
    await this.context.store.load();
    return this.registry.update((registry) => {
      const experiment = registry.experiments[input.experimentId];
      if (experiment === undefined) throw new TowerProtocolError(`experiment "${input.experimentId}" is not registered`);
      for (const { run } of input.trials) {
        const usage = this.context.usageOf?.(run) ?? [];
        if (usage.length > 0) recordRunUsage(registry, run, usage);
      }
      const comparison = comparePromptTrials(experiment, input.trials, registry, this.now);
      experiment.comparisons.push(comparison);
      return comparison;
    });
  }

  private async evolve(input: Input<'rts.evolve'>): Promise<unknown> {
    const state = await this.context.store.load();
    return this.registry.update((registry) => {
      const { library, transitionSet } = currentVersions(registry);
      const population = Object.values(registry.genomes).filter(
        (record) =>
          record.genome.libraryHash === library.libraryHash &&
          record.genome.transitionSetHash === transitionSet.transitionSetHash,
      );
      const build = input.candidate ?? input.evaluate;
      if (build === undefined && population.length > 0) {
        throw new TowerProtocolError(
          'pass candidate: { baseline, botBuild, candidateCommit, engineVersion } — parents are chosen only from training evidence for that exact build',
        );
      }
      const binding = build && buildBinding(library, transitionSet, build);
      const stopped = new Set(
        registry.decisions
          .filter((item) => item.decision === 'stop' && binding !== undefined && staleFields(item.binding, binding).length === 0)
          .map((item) => item.binding.genomeHash),
      );
      const candidates = population.map((record) => record.genome).filter((genome) => !stopped.has(genome.genomeHash));
      const fitness = binding === undefined ? [] : assessFitness(candidates, Object.values(registry.evidence), binding);
      const measured = fitness.filter((item) => item.pairs > 0);
      const ranked = selectParents(measured.length > 0 ? measured : fitness, input.parents).map((item) => item.genomeHash);
      const generation =
        population.length === 0
          ? 0
          : Math.max(...population.flatMap((record) => record.lineage.map((item) => item.generation))) + 1;
      const result = evolve({
        library,
        transitionSet,
        parents: ranked.map((hash) => registry.genomes[hash]!.genome),
        known: new Set(Object.keys(registry.genomes)),
        generation,
        seed: input.seed,
        size: input.size,
      });
      const proposals = result.children.map((child) => {
        const { genome, lineage, repairs } = child;
        const report = validateGenome(library, transitionSet, genome);
        const l0 = createEvidence(
          {
            genomeHash: genome.genomeHash,
            libraryHash: library.libraryHash,
            transitionSetHash: transitionSet.transitionSetHash,
            baseline: 'none',
            botBuild: 'none',
            interfaceVersion: library.kernel.interfaceVersion,
            engineVersion: 'none',
            engineMode: 'none',
            panel: 'training',
            maps: [],
            opponents: [],
            seeds: [],
            pairing: 'none',
            fidelity: 'L0',
          },
          l0Evidence(report),
        );
        registry.genomes[genome.genomeHash] = {
          genome,
          lineage: [lineage],
          repairs: [...repairs],
          proposedAt: this.now.toISOString(),
        };
        registry.evidence[l0.evidenceHash] = l0;
        this.recordTowerEvent(
          registry,
          state,
          createRtsEvent('rts.genome-proposed.v1', `genome-${genome.genomeHash.slice(0, 32)}`, {
            genomeHash: genome.genomeHash,
            parents: lineage.parents,
            generation,
            evidence: Object.values(registry.evidence)
              .filter((item) => lineage.parents.includes(item.key.genomeHash))
              .map((item) => item.evidenceHash),
          }),
        );
        const request = input.evaluate && {
          key: {
            ...input.evaluate,
            genomeHash: genome.genomeHash,
            libraryHash: library.libraryHash,
            transitionSetHash: transitionSet.transitionSetHash,
            interfaceVersion: library.kernel.interfaceVersion,
          },
          budget: { matches: 0, wallClockMs: input.wallClockMsPerJob },
          reason: `generation ${String(generation)} has no evidence for this combination`,
        };
        const parsed =
          request &&
          EvaluationRequestSchema.safeParse({
            ...request,
            budget: { ...request.budget, matches: plannedMatches(request.key) },
          });
        if (parsed !== undefined && !parsed.success) {
          throw new TowerProtocolError(`the evaluate panel is invalid: ${parsed.error.issues[0]!.message}`);
        }
        const job =
          parsed &&
          submitEvaluation(registry, parsed.data, { name: 'genetic-actor', tower: state.createdAt }, this.now);
        return { genomeHash: genome.genomeHash, operators: lineage.operators, repairs: repairs.length, job };
      });
      return {
        generation,
        parents: ranked,
        parentsMeasured: measured.length,
        proposals,
        attempts: result.attempts,
        repaired: result.repaired,
        rejected: result.rejected.length,
        rejectedSample: result.rejected.slice(0, 5),
      };
    });
  }

  private async request(input: Input<'rts.request'>): Promise<unknown> {
    const state = await this.context.store.load();
    return this.registry.update((registry) => {
      if (registry.genomes[input.key.genomeHash] === undefined) {
        throw new TowerProtocolError(`genome ${input.key.genomeHash.slice(0, 12)} is not registered`);
      }
      return submitEvaluation(registry, input, { name: TOWER_NAME, tower: state.createdAt }, this.now);
    });
  }

  private async claim(input: Input<'rts.claim'>): Promise<unknown> {
    await this.context.store.load();
    const { claimed, files, ...rest } = await this.registry.update((registry) => {
      const claim = claimJobs(registry, { owner: this.context.caller, ...input, now: this.now });
      return {
        ...claim,
        files: claim.claimed.map((job) => ({
          ...runnerJob(registry, job),
          resultsDir: this.context.store.abs(`${RTS_RESULTS_DIR}/${job.jobId.slice(0, 12)}-${String(job.attempt)}`),
        })),
        remaining: remainingBudget(registry),
        resultsDir: RTS_RESULTS_DIR,
      };
    });
    const jobFiles = await Promise.all(files.map((file) => this.registry.saveJobFile(file.jobId, file)));
    return { claimed: claimed.map((job, index) => ({ ...job, jobFile: jobFiles[index], resultsDir: files[index]!.resultsDir })), ...rest };
  }

  private heartbeat(input: Input<'rts.heartbeat'>): Promise<unknown> {
    return this.registry.update((registry) => ({
      expiresAt: heartbeatJob(registry, { ...input, now: this.now }),
    }));
  }

  private async settle(input: Input<'rts.settle'>): Promise<unknown> {
    const state = await this.context.store.load();
    const body = await this.evidenceBody(input);
    await this.verifyArtifacts(body);
    const outcome = await this.registry.update((registry) => {
      const settled = settleJob(registry, { jobId: input.jobId, leaseId: input.leaseId, body, now: this.now });
      if (settled.overBudget !== undefined) return { rejected: settled.overBudget } as const;
      const next = recommendNext(settled.evidence.key.fidelity, body);
      const event = createRtsEvent(
        'rts.evaluation-completed.v1',
        `evaluation-${settled.job.jobId.slice(0, 24)}-${settled.evidence.evidenceHash.slice(0, 8)}`,
        {
          jobId: settled.job.jobId,
          evidenceHash: settled.evidence.evidenceHash,
          cache: 'miss',
          uncertainty: next.uncertainty,
          nextLevel: next.level,
          reason: next.reason,
        },
      );
      this.recordTowerEvent(registry, state, event);
      return {
        event,
        recorded: settled.recorded,
        requesters: settled.job.requesters.filter((requester) => requester.tower === state.createdAt),
        delivered: { ...registry.events[event.eventId]!.delivered },
      };
    });
    if ('rejected' in outcome) {
      return {
        recorded: false,
        reason: `${outcome.rejected} — the usage was charged, no evidence was recorded, and the job failed; request it again with a budget that covers the run`,
      };
    }
    const live = new Set(
      state.roster.agents
        .filter((agent) => agent.diedAt === undefined)
        .map((agent) => `${agent.name}\u0000${agent.missionId ?? agent.reviewMissionId ?? ''}`),
    );
    const notified: string[] = [];
    for (const { name, missionId } of outcome.requesters) {
      if (!live.has(`${name}\u0000${missionId ?? ''}`) || outcome.delivered[name] !== undefined) continue;
      await this.context.notify(name, outcome.event.type, renderRtsBody(outcome.event));
      await this.registry.update((registry) => {
        registry.events[outcome.event.eventId]!.delivered[name] = this.now.toISOString();
      });
      notified.push(name);
    }
    return { ...(outcome.event.payload as object), recorded: outcome.recorded, notified };
  }

  private fail(input: Input<'rts.fail'>): Promise<unknown> {
    return this.registry.update((registry) => {
      expireLeases(registry, this.now);
      const job = failJob(registry, { ...input, matches: input.matchesPlayed, now: this.now });
      return { jobId: job.jobId, status: job.status, attempts: job.attempts.length, maxAttempts: job.maxAttempts };
    });
  }

  private async assess(input: Input<'rts.assess'>): Promise<unknown> {
    await this.context.store.load();
    return this.registry.update((registry) => {
      const { library, transitionSet } = currentVersions(registry);
      const binding = buildBinding(library, transitionSet, input.candidate);
      const evidence = searchEvidence(Object.values(registry.evidence), binding).filter(
        (item) => item.key.fidelity === input.fidelity,
      );
      const measured = new Set(evidence.map((item) => item.key.genomeHash));
      const genomes = Object.values(registry.genomes)
        .map((record) => record.genome)
        .filter((genome) => measured.has(genome.genomeHash));
      const fitness = assessFitness(genomes, evidence, binding);
      const decisions = asyncHalvingDecisions(
        fitness.map((item) => {
          const pairs = evidence
            .filter((entry) => entry.key.genomeHash === item.genomeHash)
            .flatMap((entry) => entry.body.pairs);
          return {
            genomeHash: item.genomeHash,
            score: item.delta,
            uniqueScenarios: item.uniqueScenarios,
            decision: sequentialDecision(summarizePairs(pairs).seedEffects, { bound: 1 }).decision,
          };
        }),
        input.eta,
      );
      for (const decision of decisions) {
        const hashes = evidence
          .filter((entry) => entry.key.genomeHash === decision.genomeHash)
          .map((entry) => entry.evidenceHash);
        const { genomeHash, ...verdict } = decision;
        const target = { ...binding, genomeHash };
        const previous = registry.decisions.findLast(
          (item) => item.level === input.fidelity && staleFields(item.binding, target).length === 0,
        );
        if (previous?.decision === verdict.decision && previous.reason === verdict.reason) continue;
        registry.decisions.push({
          at: this.now.toISOString(),
          binding: target,
          level: input.fidelity,
          evidence: hashes,
          ...verdict,
        });
      }
      return { decisions };
    });
  }

  private async decide(input: Input<'rts.decide'>): Promise<unknown> {
    await this.context.store.load();
    return this.registry.update((registry) => {
      const genome = registry.genomes[input.genomeHash]?.genome;
      if (genome === undefined) {
        throw new TowerProtocolError(`genome ${input.genomeHash.slice(0, 12)} is not registered`);
      }
      const unknown = input.evidence.find((hash) => registry.evidence[hash] === undefined);
      if (unknown !== undefined) throw new TowerProtocolError(`evidence ${unknown.slice(0, 12)} is not registered`);
      if (input.decision === 'skip' && (input.level === 'L0' || input.level === 'L4')) {
        throw new TowerProtocolError(`${input.level} cannot be skipped`);
      }
      const { genomeHash, candidate, ...verdict } = input;
      const binding = buildBinding(
        registry.libraries[genome.libraryHash]!,
        registry.transitionSets[genome.transitionSetHash]!,
        candidate,
      );
      registry.decisions.push({ at: this.now.toISOString(), binding: { ...binding, genomeHash }, ...verdict });
      return { decisions: registry.decisions.length };
    });
  }

  private async gate(input: Input<'rts.gate'>): Promise<unknown> {
    const { gate } = await this.evaluateGate(input, await this.registry.load());
    return gate;
  }

  private async promote(input: Input<'rts.promote'>): Promise<unknown> {
    const { notes, ...candidate } = input;
    const loaded = await this.registry.load();
    const { gate, gateInput, state } = await this.evaluateGate(candidate, loaded);
    if (!gate.ready) return { promoted: false, blocks: gate.blocks };
    const current = loaded.snapshots[loaded.currentSnapshot ?? ''];
    if (current?.bindingHash === gate.bindingHash) return { promoted: true, snapshot: current };
    const missions = new Set(gateInput.missions.map((mission) => mission.missionId));
    const snapshot = await this.registry.update((registry) => {
      if (registry.revision !== loaded.revision) {
        throw new TowerProtocolError('the RTS registry changed while the release gate ran — nothing was promoted; retry');
      }
      const created = createReleaseSnapshot({
        gateInput,
        gate,
        notes,
        previous: registry.currentSnapshot,
        promptConfigs: registry.runs
          .filter((run) => run.tower === state.createdAt && run.missionId !== undefined && missions.has(run.missionId))
          .map((run) => run.promptConfigHash),
      });
      registry.snapshots[created.snapshotId] = created;
      registry.currentSnapshot = created.snapshotId;
      this.recordTowerEvent(
        registry,
        state,
        createRtsEvent('rts.release-promoted.v1', `release-${created.snapshotId.slice(0, 32)}`, {
          snapshotId: created.snapshotId,
          missions: created.missions,
          bindingHash: created.bindingHash,
          ...(created.previous === undefined ? {} : { previous: created.previous }),
        }),
      );
      return created;
    });
    await this.context.store.appendLog(TOWER_NAME, 'rts.promote', {
      snapshot: snapshot.snapshotId.slice(0, 12),
      genome: snapshot.genomeHash.slice(0, 12),
      candidate: snapshot.candidateCommit.slice(0, 12),
    });
    return { promoted: true, snapshot };
  }

  private async rollback(input: Input<'rts.rollback'>): Promise<unknown> {
    await this.context.store.load();
    const result = await this.registry.update((registry) => {
      const current = registry.currentSnapshot === undefined ? undefined : registry.snapshots[registry.currentSnapshot];
      if (current?.previous === undefined) throw new TowerProtocolError('there is no earlier snapshot to roll back to');
      registry.currentSnapshot = current.previous;
      return { from: current.snapshotId, currentSnapshot: current.previous };
    });
    await this.context.store.appendLog(TOWER_NAME, 'rts.rollback', {
      from: result.from.slice(0, 12),
      to: result.currentSnapshot.slice(0, 12),
      reason: input.reason.replaceAll(/\s+/g, ' ').slice(0, 200),
    });
    return result;
  }

  private recordTowerEvent(registry: RtsRegistryState, state: TowerState, event: RtsEvent): void {
    recordEvent(registry, event, { from: TOWER_NAME, tower: state.createdAt, now: this.now });
  }

  private async evaluateGate(
    input: Input<'rts.gate'>,
    registry: RtsRegistryState,
  ): Promise<{
    gate: ReturnType<typeof evaluateReleaseGate>;
    gateInput: ReleaseGateInput;
    state: TowerState;
  }> {
    const { store } = this.context;
    const state = await store.load();
    const genome = registry.genomes[input.genomeHash]?.genome;
    if (genome === undefined) throw new TowerProtocolError(`genome ${input.genomeHash.slice(0, 12)} is not registered`);
    const library = registry.libraries[genome.libraryHash]!;
    const transitionSet = registry.transitionSets[genome.transitionSetHash]!;
    const baseCommit = await branchTip(store.repoRoot, state.base);
    const packages = genomePackages(registry, library, transitionSet, genome);
    const missions = new Map<string, ReleaseMissionState>();
    const addMission = (origin: { missionId?: string; tower: string } | undefined, label: string): void => {
      const known = origin?.tower === state.createdAt
        ? state.missions.find((mission) => mission.id === origin.missionId)
        : undefined;
      const missionId = origin?.missionId ?? `(unrecorded, for ${label})`;
      const status = known === undefined ? 'unknown' : known.status === 'merged' ? 'merged' : 'not-merged';
      if (missions.get(missionId)?.status !== 'unknown') missions.set(missionId, { missionId, status });
    };
    const commitsOffBase: string[] = [];
    if (registry.kernelFile === undefined) {
      addMission(registry.kernelMission, 'the kernel');
    } else if (!(await this.isOnBase(registry.kernelFile.commit, baseCommit, state))) {
      commitsOffBase.push('the kernel');
    }
    for (const item of packages) {
      addMission(item.origin, item.label);
      if (!(await this.isOnBase(item.commit, baseCommit, state))) commitsOffBase.push(item.label);
    }
    const gateInput: ReleaseGateInput = {
      policy: ReleasePolicySchema.parse(input.policy),
      library,
      transitionSet,
      genome,
      candidate: {
        candidateCommit: input.candidateCommit,
        baseCommit,
        botBuild: input.botBuild,
        baseline: input.baseline,
        interfaceVersion: library.kernel.interfaceVersion,
        engineVersion: input.engineVersion,
      },
      missions: [...missions.values()],
      commitsOffBase,
      evidence: Object.values(registry.evidence),
      issues: Object.values(registry.issues),
      decisions: registry.decisions,
      conformance: registry.conformance,
    };
    return { gate: evaluateReleaseGate(gateInput), gateInput, state };
  }

  private async isOnBase(commit: string, base: string, state: TowerState): Promise<boolean> {
    const waivers = state.missions.flatMap((mission) => rebaseWaiversOf(mission));
    const seen = new Set<string>();
    for (let cursor: string | undefined = commit; cursor !== undefined && !seen.has(cursor); ) {
      seen.add(cursor);
      try {
        if (await isAncestor(this.context.store.repoRoot, cursor, base)) return true;
      } catch (error) {
        if (!(error instanceof GitError)) throw error;
      }
      const from: string = cursor;
      cursor = waivers.find((waiver) => waiver.fromCommit === from)?.toCommit;
    }
    return false;
  }

  private async evidenceBody(input: Input<'rts.settle'>): Promise<EvidenceBody> {
    let given: object = input.body ?? {};
    if (input.resultsFile !== undefined) {
      const { path, sha256, text } = await this.readResults(input.resultsFile);
      given = { ...(parseJson(path, text) as object), source: { path, sha256 } };
    }
    if (input.ares === undefined) return parseBody(given);
    if ('pairs' in given) {
      throw new TowerProtocolError('the results already have pairs; settle them without ares. Ares files are only for a league run that left no pairs');
    }
    const baseline = await this.readResults(input.ares.baselineFile);
    const candidate = await this.readResults(input.ares.candidateFile);
    try {
      const left = parseAresRows(baseline.text);
      const right = parseAresRows(candidate.text);
      const seconds = [...left, ...right].reduce((sum, row) => sum + (row.seconds ?? 0), 0);
      return parseBody({
        matchesPlayed: left.length + right.length,
        wallClockMs: Math.round(seconds * 1000),
        ...given,
        pairs: pairAresRows(left, right),
        source: {
          path: baseline.path,
          sha256: textHash(`${baseline.sha256}\n${candidate.sha256}`),
          note: `candidate rows: ${candidate.path}; the hash covers both file hashes`,
        },
      });
    } catch (error) {
      if (error instanceof TypeError || error instanceof SyntaxError) throw new TowerProtocolError(error.message);
      throw error;
    }
  }

  private async verifyArtifacts(body: EvidenceBody): Promise<void> {
    const refs: readonly ArtifactRef[] = [...body.replays, ...body.checkpoints];
    for (const ref of refs) {
      if (ref.sha256 === undefined) continue;
      const actual = await fileHash(await this.resultFile(ref.path));
      if (actual !== ref.sha256) {
        throw new TowerProtocolError(`artifact "${ref.path}" does not match its sha256 — nothing was recorded and the lease is still open`);
      }
    }
  }

  private async readKernelFile(
    path: string,
    base: string,
  ): Promise<{ kernel: AhtnKernel; source: { path: string; commit: string } }> {
    const { repoRoot } = this.context.store;
    const commit = await branchTip(repoRoot, base);
    const text = await tryGit(repoRoot, ['show', `${commit}:${path}`], { trimEnd: false });
    if (text === null) {
      throw new TowerProtocolError(`kernel file "${path}" is not committed on ${base} — use its path from the repository root`);
    }
    const parsed = AhtnKernelSchema.safeParse(parseJson(path, text));
    if (!parsed.success) {
      const [issue] = parsed.error.issues;
      throw new TowerProtocolError(`kernel file "${path}" is not a valid kernel: ${issue!.path.join('.') || '(root)'}: ${issue!.message}`);
    }
    return { kernel: parsed.data, source: { path, commit } };
  }

  private async readResults(name: string): Promise<{ path: string; sha256: string; text: string }> {
    const file = await this.resultFile(name);
    const info = await stat(file);
    if (info.size > MAX_RESULTS_BYTES) throw new TowerProtocolError(`result file "${name}" is larger than 32 MiB`);
    const text = await readFile(file, 'utf8');
    const inside = relative(await realpath(this.context.store.abs(RTS_RESULTS_DIR)), file);
    return { path: `${RTS_RESULTS_DIR}/${inside.replaceAll(sep, '/')}`, sha256: textHash(text), text };
  }

  private async resultFile(name: string): Promise<string> {
    const root = this.context.store.abs(RTS_RESULTS_DIR);
    let file: string;
    let base: string;
    try {
      base = await realpath(root);
      file = await realpath(resolve(root, name));
    } catch {
      throw new TowerProtocolError(`result file "${name}" does not exist in ${root}; name it relative to that folder, and copy the whole run there if it was written elsewhere`);
    }
    const inside = relative(base, file);
    if (inside.length === 0 || inside.startsWith(`..${sep}`) || inside === '..' || !file.startsWith(base + sep)) {
      throw new TowerProtocolError(`result file "${name}" is outside ${root}; name it relative to that folder, and copy the whole run there if it was written elsewhere`);
    }
    if (!(await stat(file)).isFile()) throw new TowerProtocolError(`result file "${name}" is not a regular file`);
    return file;
  }
}

function runnerJob(registry: RtsRegistryState, job: ClaimedJob) {
  const { key, budget } = job.request;
  const genome = registry.genomes[key.genomeHash]?.genome;
  const selected = new Set(Object.values(genome?.methods ?? {}).flat());
  const methods = registry.libraries[key.libraryHash]?.methods ?? [];
  const transitions = registry.transitionSets[key.transitionSetHash]?.transitions ?? [];
  return {
    schemaVersion: RTS_SCHEMA_VERSION,
    jobId: job.jobId,
    reservation: { matches: plannedMatches(key), wallClockMs: budget.wallClockMs },
    key: normalizeEvaluationKey(key),
    genome: genome ?? null,
    methods: methods.filter((method) => selected.has(method.methodId)),
    transitions: transitions.filter((transition) => genome?.transitions.includes(transition.transitionId)),
  };
}

async function fileHash(file: string): Promise<string> {
  const hash = createHash('sha256');
  await pipeline(createReadStream(file), hash);
  return hash.digest('hex');
}

function parseJson(path: string, text: string): unknown {
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new TowerProtocolError(`${path} is not JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function buildBinding(
  library: MethodLibraryVersion,
  transitionSet: TransitionSetVersion,
  build: z.infer<typeof BuildSchema>,
): BuildBinding {
  return {
    libraryHash: library.libraryHash,
    transitionSetHash: transitionSet.transitionSetHash,
    interfaceVersion: library.kernel.interfaceVersion,
    candidateCommit: build.candidateCommit,
    botBuild: build.botBuild,
    baseline: build.baseline,
    engineVersion: build.engineVersion,
  };
}

function parseBody(value: unknown): EvidenceBody {
  const parsed = EvidenceBodySchema.safeParse(value);
  if (parsed.success) return parsed.data;
  const [issue] = parsed.error.issues;
  throw new TowerProtocolError(
    `the evaluation result is invalid: ${issue?.path.join('.') || '(root)'}: ${issue?.message ?? 'unknown'}`,
  );
}

function currentVersions(registry: RtsRegistryState): {
  library: MethodLibraryVersion;
  transitionSet: TransitionSetVersion;
} {
  const library = registry.libraries[registry.currentLibrary ?? ''];
  const transitionSet = registry.transitionSets[registry.currentTransitionSet ?? ''];
  if (library === undefined || transitionSet === undefined) {
    throw new TowerProtocolError('no method library is frozen — run tower.rts.freeze first');
  }
  return { library, transitionSet };
}

function genomePackages(
  registry: RtsRegistryState,
  library: MethodLibraryVersion,
  transitionSet: TransitionSetVersion,
  genome: Genome,
): { label: string; commit: string; origin: { missionId?: string; tower: string } | undefined }[] {
  const selected = new Set(Object.values(genome.methods).flat());
  const enabled = new Set(genome.transitions);
  return [
    ...library.methods
      .filter((method) => selected.has(method.methodId))
      .map((method) => ({
        label: `method ${method.methodId}`,
        commit: method.code.commit,
        origin: registry.methods[methodKey(method)]?.origin,
      })),
    ...transitionSet.transitions
      .filter((edge) => enabled.has(edge.transitionId))
      .map((edge) => ({
        label: `transition ${edge.transitionId}`,
        commit: edge.code.commit,
        origin: registry.transitions[transitionKey(edge)]?.origin,
      })),
  ];
}

export function recommendNext(
  fidelity: z.infer<typeof FidelitySchema>,
  body: EvidenceBody,
): { readonly level: 'L0' | 'L1' | 'L2' | 'L3' | 'L4' | 'hold' | 'stop'; readonly uncertainty: number | null; readonly reason: string } {
  const failed = body.checks.filter((check) => !check.passed);
  if (failed.length > 0) {
    return { level: 'stop', uncertainty: null, reason: `failed checks: ${failed.map((check) => check.name).join(', ')}` };
  }
  if (fidelity === 'L0') return { level: 'L1', uncertainty: null, reason: 'the structure is legal' };
  if (fidelity === 'L1') {
    return (body.behavior?.changed ?? 0) > 0
      ? { level: 'L2', uncertainty: null, reason: 'the behavior changed; strength is still unknown' }
      : { level: 'stop', uncertainty: null, reason: 'no replayed state produced different commands' };
  }
  const summary = summarizePairs(body.pairs);
  if (summary.candidateFaults > 0) {
    return { level: 'stop', uncertainty: null, reason: `the candidate faulted in ${String(summary.candidateFaults)} pair(s)` };
  }
  const verdict = sequentialDecision(summary.seedEffects, { bound: 1 });
  const uncertainty = Math.min(1, verdict.radius);
  if (verdict.decision === 'accept') {
    return fidelity === 'L4'
      ? { level: 'L4', uncertainty, reason: 'the improvement holds; run the remaining official panels and the release gate' }
      : { level: fidelity === 'L2' ? 'L3' : 'L4', uncertainty, reason: 'the paired sequential test accepted the improvement' };
  }
  if (verdict.decision === 'continue') {
    return { level: 'hold', uncertainty, reason: 'inconclusive — add seeds before judging this candidate' };
  }
  return { level: 'hold', uncertainty, reason: 'no improvement shown — check for a unique capability with tower.rts.assess before stopping it' };
}

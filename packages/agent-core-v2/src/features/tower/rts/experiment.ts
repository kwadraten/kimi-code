import { z } from 'zod';

import { isEvidenceIntact, RtsHashSchema, RtsIdSchema, type Evidence, type EvaluationKey } from './contracts';
import { canonicalJson, rtsHash, sortedUnique } from './hash';
import {
  CORE_DISCIPLINES_VERSION,
  promptConfigHash,
  resolvePromptConfig,
  RTS_PROMPT_PROFILES,
  RTS_PROMPT_VERSIONS,
} from './prompts/index';
import type { RtsRegistryState, RtsRunRecord } from './registryState';
import { RTS_ROLES } from './roles';
import { sequentialDecision, summarizePairs } from './statistics';

export const PROMPT_BUDGET_KINDS = ['matches', 'tokens'] as const;
export type PromptBudgetKind = (typeof PROMPT_BUDGET_KINDS)[number];

export const PromptExperimentPlanSchema = z
  .object({
    experimentId: RtsIdSchema,
    role: z.enum(RTS_ROLES),
    model: z.string().min(1),
    effort: z.string().min(1),
    tools: z.array(z.string()).optional(),
    interfaceVersion: RtsIdSchema.nullable(),
    tasks: z.array(z.string().min(1)).min(1),
    fixedMatches: z.number().int().positive(),
    fixedTokens: z.number().int().positive(),
  })
  .strict();
export type PromptExperimentPlan = z.infer<typeof PromptExperimentPlanSchema>;

const PromptExperimentArmSchema = z
  .object({
    arm: z.enum(['A', 'B']),
    budget: z.object({ kind: z.enum(PROMPT_BUDGET_KINDS), amount: z.number().int().positive() }).strict(),
    prompt: z
      .object({ role: z.enum(RTS_ROLES), profile: z.enum(RTS_PROMPT_PROFILES), version: z.enum(RTS_PROMPT_VERSIONS) })
      .strict(),
    promptConfigHash: RtsHashSchema,
  })
  .strict();
export type PromptExperimentArm = z.infer<typeof PromptExperimentArmSchema>;

export const PromptTrialSchema = z
  .object({
    arm: z.enum(['A', 'B']),
    budget: z.enum(PROMPT_BUDGET_KINDS),
    task: z.string().min(1),
    repeat: z.number().int().min(0),
    run: z.object({ sessionId: z.string().min(1), agentId: z.string().min(1) }).strict(),
    evidence: z.array(RtsHashSchema).min(1),
  })
  .strict();
export type PromptTrial = z.infer<typeof PromptTrialSchema>;

const PromptEffectSchema = z
  .object({
    budget: z.enum(PROMPT_BUDGET_KINDS),
    pairs: z.number().int().min(0),
    tasks: z.array(z.string()),
    meanDifference: z.number().nullable(),
    interval: z.tuple([z.number(), z.number()]).nullable(),
    verdict: z.enum(['B-better', 'A-better', 'inconclusive']),
    matches: z.object({ A: z.number(), B: z.number() }).strict(),
    tokens: z.object({ A: z.number(), B: z.number() }).strict(),
  })
  .strict();
export type PromptEffect = z.infer<typeof PromptEffectSchema>;

const PromptComparisonSchema = z
  .object({
    at: z.string(),
    trials: z.array(PromptTrialSchema),
    valid: z.boolean(),
    problems: z.array(z.string()),
    effects: z.array(PromptEffectSchema),
  })
  .strict();
export type PromptComparison = z.infer<typeof PromptComparisonSchema>;

const PromptExperimentSchema = z
  .object({
    plan: PromptExperimentPlanSchema,
    controlsHash: RtsHashSchema,
    disciplinesVersion: z.string(),
    arms: z.array(PromptExperimentArmSchema),
  })
  .strict();
export type PromptExperiment = z.infer<typeof PromptExperimentSchema>;

export const PromptExperimentRecordSchema = PromptExperimentSchema.extend({ comparisons: z.array(PromptComparisonSchema) });

export function createPromptExperiment(plan: PromptExperimentPlan): PromptExperiment {
  const arm = (name: 'A' | 'B', profile: string, kind: PromptBudgetKind): PromptExperimentArm => {
    const resolved = resolvePromptConfig({ role: plan.role, profile });
    if (!resolved.ok) throw new TypeError(resolved.reason);
    return {
      arm: name,
      budget: { kind, amount: kind === 'matches' ? plan.fixedMatches : plan.fixedTokens },
      prompt: resolved.config,
      promptConfigHash: promptConfigHash(resolved.config),
    };
  };
  const arms = PROMPT_BUDGET_KINDS.flatMap((kind) => [
    arm('A', 'tower-core', kind),
    arm('B', 'claude-inspired-v1', kind),
  ]);
  return {
    plan,
    controlsHash: rtsHash({ plan, disciplines: CORE_DISCIPLINES_VERSION, arms: arms.map((item) => item.promptConfigHash) }),
    disciplinesVersion: CORE_DISCIPLINES_VERSION,
    arms,
  };
}

interface MeasuredTrial {
  readonly trial: PromptTrial;
  readonly panel: string;
  readonly delta: number | null;
  readonly matches: number;
  readonly tokens: number;
}

function panelOf(key: EvaluationKey): string {
  const { maps, opponents, seeds, pairing, fidelity, panel, engineVersion, engineMode, baseline } = key;
  return canonicalJson({ maps, opponents, seeds, pairing, fidelity, panel, engineVersion, engineMode, baseline });
}

function runProblems(experiment: PromptExperiment, trial: PromptTrial, run: RtsRunRecord): string[] {
  const { plan } = experiment;
  const arm = experiment.arms.find((item) => item.arm === trial.arm)!;
  const expected = [
    ['prompt configuration', run.promptConfigHash, arm.promptConfigHash],
    ['role', run.role, plan.role],
    ['model', run.model, plan.model],
    ['effort', run.thinking, plan.effort],
    ['interface version', run.interfaceVersion, plan.interfaceVersion],
  ] as const;
  const problems = expected
    .filter(([, actual, wanted]) => actual !== wanted)
    .map(([field, actual, wanted]) => `used ${field} ${String(actual).slice(0, 40)} instead of ${String(wanted).slice(0, 40)}`);
  if (plan.tools !== undefined && canonicalJson(sortedUnique(plan.tools)) !== canonicalJson(run.tools)) {
    problems.push('had other tools than the plan');
  }
  const others = (run.usage ?? []).filter((item) => item.model !== plan.model && item.tokens > 0).map((item) => item.model);
  if (others.length > 0) problems.push(`also used model ${others.join(', ')}`);
  if ((run.usage ?? []).length === 0) problems.push('has no recorded token use, so it did not finish its mission or never called a model');
  return problems;
}

export function comparePromptTrials(
  experiment: PromptExperiment,
  trials: readonly PromptTrial[],
  registry: Pick<RtsRegistryState, 'runs' | 'jobs' | 'evidence' | 'budget'>,
  now: Date,
): PromptComparison {
  const { plan } = experiment;
  const problems: string[] = [];
  const measured: MeasuredTrial[] = [];
  const seen = new Set<string>();
  const usedRuns: RtsRunRecord[] = [];
  for (const trial of trials) {
    const label = `${trial.arm}/${trial.budget}/${trial.task}#${String(trial.repeat)}`;
    const report = (problem: string): void => void problems.push(`${label} ${problem}`);
    const run = registry.runs.find((item) => item.sessionId === trial.run.sessionId && item.agentId === trial.run.agentId);
    if (run === undefined) {
      report('names a run that Tower never spawned');
      continue;
    }
    const runKey = canonicalJson(trial.run);
    if (seen.has(runKey)) report('reuses the run of another trial');
    seen.add(runKey);
    usedRuns.push(run);
    if (!plan.tasks.includes(trial.task)) report('is not a task of the plan');
    for (const problem of runProblems(experiment, trial, run)) report(problem);

    const jobs = Object.values(registry.jobs).filter((job) =>
      job.requesters.some(
        (item) => item.name === run.name && item.tower === run.tower && item.missionId === run.missionId,
      ),
    );
    const requested = new Set(jobs.map((job) => job.jobId));
    const matches = registry.budget.ledger
      .filter((entry) => requested.has(entry.jobId))
      .reduce((sum, entry) => sum + entry.matches, 0);
    const tokens = (run.usage ?? []).reduce((sum, item) => sum + item.tokens, 0);
    if (trial.budget === 'matches' && matches > plan.fixedMatches) {
      report(`played ${String(matches)} matches, over the fixed ${String(plan.fixedMatches)}`);
    }
    if (trial.budget === 'tokens' && tokens > plan.fixedTokens) {
      report(`used ${String(tokens)} tokens, over the fixed ${String(plan.fixedTokens)}`);
    }
    const evidence: Evidence[] = [];
    for (const hash of trial.evidence) {
      const item = registry.evidence[hash];
      if (item === undefined || !isEvidenceIntact(item)) report(`cites evidence ${hash.slice(0, 12)}, which is missing or changed`);
      else if (!jobs.some((job) => job.evidenceHash === hash)) report(`cites evidence ${hash.slice(0, 12)}, which its run never requested`);
      else evidence.push(item);
    }
    const summary = summarizePairs(evidence.flatMap((item) => item.body.pairs));
    if (summary.delta === null) report('has no valid match pair');
    measured.push({
      trial,
      panel: sortedUnique(evidence.map((item) => panelOf(item.key))).join('\n'),
      delta: summary.delta,
      matches,
      tokens,
    });
  }
  for (const [field, values] of [
    ['provider model', usedRuns.map((run) => run.providerModel ?? '')],
    ['tools', usedRuns.map((run) => canonicalJson(run.tools))],
  ] as const) {
    if (new Set(values).size > 1) problems.push(`the runs differ in ${field}`);
  }

  const effects = PROMPT_BUDGET_KINDS.map((budget) => {
    const own = measured.filter((item) => item.trial.budget === budget);
    const groups = new Map<string, MeasuredTrial[]>();
    for (const item of own) {
      const key = canonicalJson([item.trial.task, item.trial.repeat]);
      groups.set(key, [...(groups.get(key) ?? []), item]);
    }
    const differences: number[] = [];
    for (const group of groups.values()) {
      const { task, repeat } = group[0]!.trial;
      const label = `${budget}/${task}#${String(repeat)}`;
      const [a, b] = (['A', 'B'] as const).map((arm) => group.filter((item) => item.trial.arm === arm));
      if (a!.length !== 1 || b!.length !== 1) {
        problems.push(`${label} needs exactly one trial of each arm`);
        continue;
      }
      if (a![0]!.panel !== b![0]!.panel) {
        problems.push(`${label} compares results from different panels`);
        continue;
      }
      if (a![0]!.delta !== null && b![0]!.delta !== null) differences.push(b![0]!.delta - a![0]!.delta);
    }
    const total = (arm: 'A' | 'B', field: 'matches' | 'tokens'): number =>
      own.filter((item) => item.trial.arm === arm).reduce((sum, item) => sum + item[field], 0);
    const mean = differences.length === 0 ? null : differences.reduce((sum, value) => sum + value, 0) / differences.length;
    const [low, high] = sequentialDecision(differences, { bound: 2 }).interval;
    const missing = plan.tasks.filter((task) => !own.some((item) => item.trial.task === task));
    if (missing.length > 0) problems.push(`the ${budget} budget has no trial of ${missing.join(', ')}`);
    return {
      budget,
      pairs: differences.length,
      tasks: sortedUnique(own.map((item) => item.trial.task)),
      meanDifference: mean,
      interval: differences.length === 0 ? null : ([low, high] as [number, number]),
      verdict: differences.length === 0 || (low <= 0 && high >= 0) ? 'inconclusive' : low > 0 ? 'B-better' : 'A-better',
      matches: { A: total('A', 'matches'), B: total('B', 'matches') },
      tokens: { A: total('A', 'tokens'), B: total('B', 'tokens') },
    } satisfies PromptEffect;
  });
  return { at: now.toISOString(), trials: [...trials], valid: problems.length === 0, problems, effects };
}

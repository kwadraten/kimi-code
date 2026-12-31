import { z } from 'zod';

import { ArtifactRefSchema, RTS_SCHEMA_VERSION, RtsHashSchema, RtsIdSchema } from './contracts';
import { rtsHash } from './hash';

export const EngineComparisonSchema = z.discriminatedUnion('mode', [
  z
    .object({
      mode: z.literal('exact-fast'),
      engineVersion: RtsIdSchema,
      referenceVersion: RtsIdSchema,
      runs: z
        .array(
          z
            .object({
              map: RtsIdSchema,
              seed: z.number().int(),
              referenceHashes: z.array(z.string().min(1)).min(1),
              fastHashes: z.array(z.string().min(1)),
            })
            .strict(),
        )
        .min(1),
    })
    .strict(),
  z
    .object({
      mode: z.literal('approx-fast'),
      engineVersion: RtsIdSchema,
      referenceVersion: RtsIdSchema,
      candidates: z
        .array(
          z
            .object({ genomeHash: RtsHashSchema, referenceDelta: z.number().min(-1).max(1), fastDelta: z.number().min(-1).max(1) })
            .strict(),
        )
        .min(1),
    })
    .strict(),
]);
export type EngineComparison = z.infer<typeof EngineComparisonSchema>;

export const EngineQualificationPolicySchema = z
  .object({
    minExactRuns: z.number().int().min(1).default(8),
    minExactFrames: z.number().int().min(1).default(10_000),
    minCandidates: z.number().int().min(4).default(16),
    minRankCorrelation: z.number().min(-1).max(1).default(0.7),
    maxFalseElimination: z.number().min(0).max(1).default(0.1),
    keepFraction: z.number().gt(0).lt(1).default(0.5),
  })
  .strict();
export type EngineQualificationPolicy = z.infer<typeof EngineQualificationPolicySchema>;

export const EngineQualificationSchema = z
  .object({
    schemaVersion: z.literal(RTS_SCHEMA_VERSION),
    mode: z.enum(['exact-fast', 'approx-fast']),
    engineVersion: RtsIdSchema,
    referenceVersion: RtsIdSchema,
    qualified: z.boolean(),
    problems: z.array(z.string()),
    metrics: z.record(z.string(), z.number()),
    policy: z.record(z.string(), z.number()),
    source: ArtifactRefSchema,
    qualificationHash: RtsHashSchema,
  })
  .strict();
export type EngineQualification = z.infer<typeof EngineQualificationSchema>;

function ranks(values: readonly number[]): number[] {
  const order = values.map((value, index) => ({ value, index })).toSorted((a, b) => a.value - b.value);
  const result = Array.from<number>({ length: values.length }).fill(0);
  for (let start = 0; start < order.length; ) {
    let end = start;
    while (end + 1 < order.length && order[end + 1]!.value === order[start]!.value) end += 1;
    for (let index = start; index <= end; index += 1) result[order[index]!.index] = (start + end) / 2;
    start = end + 1;
  }
  return result;
}

export function rankCorrelation(left: readonly number[], right: readonly number[]): number {
  if (left.length !== right.length || left.length < 2) throw new RangeError('rank correlation needs two equal series of at least 2 values');
  const a = ranks(left);
  const b = ranks(right);
  const mean = (left.length - 1) / 2;
  let covariance = 0;
  let varianceA = 0;
  let varianceB = 0;
  for (const [index, value] of a.entries()) {
    covariance += (value - mean) * (b[index]! - mean);
    varianceA += (value - mean) ** 2;
    varianceB += (b[index]! - mean) ** 2;
  }
  return varianceA === 0 || varianceB === 0 ? 0 : covariance / Math.sqrt(varianceA * varianceB);
}

export function falseEliminationRate(
  candidates: readonly { readonly referenceDelta: number; readonly fastDelta: number }[],
  keepFraction: number,
): number {
  const keep = Math.max(1, Math.ceil(candidates.length * keepFraction));
  const cutoff = (key: 'referenceDelta' | 'fastDelta'): number =>
    candidates.map((item) => item[key]).toSorted((a, b) => b - a)[keep - 1]!;
  const best = candidates.filter((item) => item.referenceDelta >= cutoff('referenceDelta'));
  const fastCutoff = cutoff('fastDelta');
  return best.filter((item) => item.fastDelta < fastCutoff).length / best.length;
}

export function qualifyEngineMode(
  comparison: EngineComparison,
  policy: EngineQualificationPolicy,
  source: z.infer<typeof ArtifactRefSchema>,
): EngineQualification {
  const problems: string[] = [];
  const metrics: Record<string, number> = {};
  if (comparison.mode === 'exact-fast') {
    const frames = comparison.runs.reduce((sum, run) => sum + run.referenceHashes.length, 0);
    metrics['runs'] = new Set(comparison.runs.map((run) => `${run.map}\u0000${String(run.seed)}`)).size;
    metrics['frames'] = frames;
    metrics['mismatchedRuns'] = 0;
    for (const run of comparison.runs) {
      const frame = run.referenceHashes.findIndex((hash, index) => run.fastHashes[index] !== hash);
      if (frame === -1 && run.fastHashes.length === run.referenceHashes.length) continue;
      metrics['mismatchedRuns'] += 1;
      problems.push(
        `${run.map} seed ${String(run.seed)} diverges at frame ${String(frame === -1 ? run.referenceHashes.length : frame)}`,
      );
    }
    if (metrics['runs'] < policy.minExactRuns) problems.push(`${String(metrics['runs'])} runs compared, ${String(policy.minExactRuns)} needed`);
    if (frames < policy.minExactFrames) problems.push(`${String(frames)} frames compared, ${String(policy.minExactFrames)} needed`);
  } else {
    const { candidates } = comparison;
    const count = new Set(candidates.map((item) => item.genomeHash)).size;
    metrics['candidates'] = count;
    if (count !== candidates.length) problems.push('a candidate is listed twice');
    if (count < policy.minCandidates) {
      problems.push(`${String(count)} candidates compared, ${String(policy.minCandidates)} needed`);
    } else {
      const correlation = rankCorrelation(
        candidates.map((item) => item.referenceDelta),
        candidates.map((item) => item.fastDelta),
      );
      const eliminated = falseEliminationRate(candidates, policy.keepFraction);
      metrics['rankCorrelation'] = correlation;
      metrics['falseElimination'] = eliminated;
      if (correlation < policy.minRankCorrelation) {
        problems.push(`rank correlation ${correlation.toFixed(3)} is below ${String(policy.minRankCorrelation)}`);
      }
      if (eliminated > policy.maxFalseElimination) {
        problems.push(`false elimination ${eliminated.toFixed(3)} is above ${String(policy.maxFalseElimination)}`);
      }
    }
  }
  const content = {
    schemaVersion: RTS_SCHEMA_VERSION as typeof RTS_SCHEMA_VERSION,
    mode: comparison.mode,
    engineVersion: comparison.engineVersion,
    referenceVersion: comparison.referenceVersion,
    qualified: problems.length === 0,
    problems: problems.slice(0, 20),
    metrics,
    policy: { ...policy },
    source,
  };
  return { ...content, qualificationHash: rtsHash(content) };
}

export function engineModeKey(mode: string, engineVersion: string): string {
  return `${mode}@${engineVersion}`;
}

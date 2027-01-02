import type { PairedOutcome } from './contracts';

export interface PairedSummary {
  readonly pairs: number;
  readonly allCells: number;
  readonly validCells: number;
  readonly excludedCells: number;
  readonly invalidCellRate: number;
  readonly candidateFaults: number;
  readonly opponentFaults: number;
  readonly gained: number;
  readonly lost: number;
  readonly delta: number | null;
  readonly seedClusters: number;
  readonly seedEffects: readonly number[];
  readonly hoeffding95: readonly [number, number] | null;
}

function pairDelta(pair: PairedOutcome): number {
  return Number(pair.candidate === 'win') - Number(pair.baseline === 'win');
}

function cellKey(pair: PairedOutcome): string {
  return [pair.map, pair.opponent, String(pair.seed), pair.condition].join('\u0000');
}

export function summarizePairs(pairs: readonly PairedOutcome[]): PairedSummary {
  const invalidCells = new Set(pairs.filter((pair) => pair.fault !== undefined).map(cellKey));
  const allCells = new Set(pairs.map(cellKey)).size;
  const valid = pairs.filter((pair) => !invalidCells.has(cellKey(pair)));
  const clusters = new Map<number, number[]>();
  for (const pair of valid) {
    const cluster = clusters.get(pair.seed) ?? [];
    cluster.push(pairDelta(pair));
    clusters.set(pair.seed, cluster);
  }
  const seedEffects = [...clusters.entries()]
    .toSorted(([a], [b]) => a - b)
    .map(([, values]) => values.reduce((sum, value) => sum + value, 0) / values.length);
  const gained = valid.filter((pair) => pairDelta(pair) === 1).length;
  const lost = valid.filter((pair) => pairDelta(pair) === -1).length;
  const delta = valid.length === 0 ? null : (gained - lost) / valid.length;
  const sizes = new Set([...clusters.values()].map((values) => values.length));
  const balanced = invalidCells.size === 0 && sizes.size === 1;
  const margin = Math.sqrt((2 * Math.log(40)) / Math.max(1, clusters.size));
  return {
    pairs: valid.length,
    allCells,
    validCells: allCells - invalidCells.size,
    excludedCells: invalidCells.size,
    invalidCellRate: allCells === 0 ? 0 : invalidCells.size / allCells,
    candidateFaults: pairs.filter((pair) => pair.fault === 'candidate').length,
    opponentFaults: pairs.filter((pair) => pair.fault === 'opponent').length,
    gained,
    lost,
    delta,
    seedClusters: clusters.size,
    seedEffects,
    hoeffding95:
      delta !== null && balanced ? [Math.max(-1, delta - margin), Math.min(1, delta + margin)] : null,
  };
}

export interface SequentialOptions {
  readonly alpha?: number;
  readonly minSamples?: number;
  readonly maxSamples?: number;
  readonly margin?: number;
  readonly bound?: number;
}

export interface SequentialDecision {
  readonly decision: 'continue' | 'accept' | 'reject';
  readonly samples: number;
  readonly mean: number;
  readonly radius: number;
  readonly interval: readonly [number, number];
}

export function sequentialDecision(
  differences: readonly number[],
  options: SequentialOptions = {},
): SequentialDecision {
  const { alpha = 0.05, minSamples = 8, maxSamples = 64, margin = 0, bound = 2 } = options;
  if (!(alpha > 0 && alpha < 1)) throw new RangeError('alpha must be in (0, 1)');
  if (minSamples < 1 || maxSamples < minSamples) throw new RangeError('require 1 <= minSamples <= maxSamples');
  if (differences.some((value) => !Number.isFinite(value) || Math.abs(value) > bound)) {
    throw new RangeError(`paired differences must be finite and within [-${String(bound)}, ${String(bound)}]`);
  }
  const samples = differences.length;
  if (samples === 0) {
    return { decision: 'continue', samples, mean: 0, radius: bound, interval: [-bound, bound] };
  }
  const mean = differences.reduce((sum, value) => sum + value, 0) / samples;
  const variance =
    samples > 1
      ? differences.reduce((sum, value) => sum + (value - mean) ** 2, 0) / (samples - 1)
      : 0;
  const logTerm = Math.log((2 * (Math.log2(samples) + 1) ** 2) / alpha);
  const radius = Math.sqrt((2 * variance * logTerm) / samples) + (3 * bound * logTerm) / samples;
  const interval = [mean - radius, mean + radius] as const;
  let decision: SequentialDecision['decision'] = 'continue';
  if (samples >= minSamples) {
    if (interval[0] > margin) decision = 'accept';
    else if (interval[1] < -margin || samples >= maxSamples) decision = 'reject';
  }
  return { decision, samples, mean, radius, interval };
}

export interface HalvingRound {
  readonly round: number;
  readonly candidates: number;
  readonly budget: number;
  readonly keep: number;
}

export function halvingSchedule(
  candidates: number,
  minBudget: number,
  maxBudget: number,
  eta = 2,
): HalvingRound[] {
  if (!Number.isInteger(candidates) || candidates < 1) throw new RangeError('candidates must be >= 1');
  if (!Number.isInteger(minBudget) || minBudget < 1) throw new RangeError('minBudget must be >= 1');
  if (!Number.isInteger(maxBudget) || maxBudget < minBudget) throw new RangeError('maxBudget must be >= minBudget');
  if (!(eta > 1)) throw new RangeError('eta must be > 1');
  const rounds: HalvingRound[] = [];
  let remaining = candidates;
  let budget = minBudget;
  for (;;) {
    const spend = Math.min(maxBudget, Math.round(budget));
    const keep = remaining === 1 ? 1 : Math.max(1, Math.ceil(remaining / eta));
    rounds.push({ round: rounds.length, candidates: remaining, budget: spend, keep });
    if (remaining === 1 || spend >= maxBudget) return rounds;
    remaining = keep;
    budget = Math.min(maxBudget, budget * eta);
  }
}

export interface RungResult {
  readonly genomeHash: string;
  readonly score: number;
  readonly decision: SequentialDecision['decision'];
  readonly uniqueScenarios: readonly string[];
}

export interface RungDecision {
  readonly genomeHash: string;
  readonly decision: 'advance' | 'hold' | 'stop';
  readonly reason: string;
}

export function asyncHalvingDecisions(results: readonly RungResult[], eta = 2): RungDecision[] {
  if (!(eta > 1)) throw new RangeError('eta must be > 1');
  const ranked = results.toSorted(
    (a, b) => b.score - a.score || (a.genomeHash < b.genomeHash ? -1 : 1),
  );
  const slots = Math.floor(ranked.length / eta);
  return ranked.map((result, rank): RungDecision => {
    const { genomeHash } = result;
    if (result.decision === 'accept') {
      return { genomeHash, decision: 'advance', reason: 'the paired sequential test accepted the improvement' };
    }
    if (rank < slots && result.decision !== 'reject') {
      return { genomeHash, decision: 'advance', reason: `ranked ${String(rank + 1)} of ${String(ranked.length)} at this rung` };
    }
    if (result.uniqueScenarios.length > 0) {
      return {
        genomeHash,
        decision: 'hold',
        reason: `keeps a unique capability: ${result.uniqueScenarios.join(', ')}`,
      };
    }
    if (result.decision === 'continue') {
      return { genomeHash, decision: 'hold', reason: 'the evidence is still inconclusive, so the candidate is not dropped' };
    }
    return { genomeHash, decision: 'stop', reason: 'the paired sequential test rejected the improvement' };
  });
}

import { describe, expect, it } from 'vitest';

import {
  AhtnKernelSchema,
  createEvidence,
  createMethodLibrary,
  createTransitionSet,
  MethodPackageSchema,
  plannedMatches,
  TransitionSchema,
  type Evidence,
  type Genome,
} from '#/features/tower/rts/contracts';
import { assessFitness, evolve, seededRandom, selectParents } from '#/features/tower/rts/genetic';
import { textHash } from '#/features/tower/rts/hash';
import { validateGenome } from '#/features/tower/rts/l0';

import { binding, COMMIT, evaluationKey, playPanel } from './fixtures';

const TASKS = ['economy', 'scouting', 'attack', 'defence', 'expansion'];
const CHOICES = 5;
const OPPONENTS = ['rusher', 'turtle', 'air'];
const code = (id: string) => ({ commit: COMMIT, paths: [`src/${id}.rs`], packageHash: textHash(id) });

const kernel = AhtnKernelSchema.parse({
  schemaVersion: 1,
  interfaceVersion: 'k0.1',
  rootTask: 'win',
  observableFacts: ['seen'],
  atomicTasks: [{ id: 'act' }],
  compoundTasks: [{ id: 'win', required: true }, ...TASKS.map((id) => ({ id, required: true }))],
});
const base = { version: '1', interfaceVersion: 'k0.1', tests: [{ path: 'tests/x.rs' }] };
const library = createMethodLibrary(kernel, [
  MethodPackageSchema.parse({
    ...base, methodId: 'standard', task: 'win', exitStates: ['done'], code: code('standard'),
    subtasks: TASKS.map((id) => ({ id, task: id })),
  }),
  ...TASKS.flatMap((task) =>
    Array.from({ length: CHOICES }, (_, index) =>
      MethodPackageSchema.parse({
        ...base, methodId: `${task}-${String(index)}`, task, exitStates: ['done', 'left'], interruptPoints: ['n'],
        code: code(`${task}-${String(index)}`), subtasks: [{ id: 'n', task: 'act' }],
      }),
    ),
  ),
]);
const transitionSet = createTransitionSet(
  library,
  TASKS.map((task) =>
    TransitionSchema.parse({
      ...base, transitionId: `${task}-switch`, fromMethod: `${task}-0`, toMethod: `${task}-1`, exitState: 'left', arrivalState: 'start',
      guard: [{ fact: 'seen', op: 'eq', value: true }], code: code(`${task}-switch`),
    }),
  ),
);

function strength(landscape: number, genome: Genome, opponent: string): number {
  const value = (...parts: (string | number)[]): number => seededRandom('landscape', landscape, opponent, ...parts)();
  const parts = TASKS.map((task) => {
    const chosen = genome.methods[task]!;
    return chosen.reduce((sum, id) => sum + value(id), 0) / chosen.length;
  });
  const pairs = TASKS.slice(1).map((task, index) => value(genome.methods[TASKS[index]!]!.join('+'), genome.methods[task]!.join('+')));
  const mean = (values: readonly number[]): number => values.reduce((sum, item) => sum + item, 0) / values.length;
  return Math.min(1, Math.max(0, 3 * (0.7 * mean(parts) + 0.3 * mean(pairs)) - 1));
}

const overall = (landscape: number, genome: Genome): number =>
  OPPONENTS.reduce((sum, opponent) => sum + strength(landscape, genome, opponent), 0) / OPPONENTS.length;

function measure(landscape: number, genome: Genome): Evidence {
  const key = evaluationKey(genome, { opponents: OPPONENTS, seeds: Array.from({ length: 12 }, (_, seed) => seed), pairing: 'same-seed' });
  return createEvidence(key, {
    pairs: playPanel(key, ({ opponent, seed }) => ({
      baseline: seed % 2 === 0 ? 'win' : 'loss',
      candidate: seededRandom('match', landscape, genome.genomeHash, opponent, seed)() < strength(landscape, genome, opponent) ? 'win' : 'loss',
    })),
    checks: [], replays: [], checkpoints: [], scope: 'synthetic landscape, no engine', matchesPlayed: plannedMatches(key), wallClockMs: 1,
  });
}

function search(landscape: number, seed: number, generations: number, size: number, guided: boolean) {
  const genomes = new Map<string, Genome>();
  const evidence: Evidence[] = [];
  const best: number[] = [];
  const lineage: string[] = [];
  for (let generation = 0; generation < generations; generation += 1) {
    const ranked = selectParents(assessFitness([...genomes.values()], evidence, binding({ libraryHash: library.libraryHash, transitionSetHash: transitionSet.transitionSetHash })), 6);
    const parents = guided ? ranked.map((item) => genomes.get(item.genomeHash)!) : [];
    const result = evolve({ library, transitionSet, parents, known: new Set(genomes.keys()), generation, seed, size });
    for (const child of result.children) {
      expect(validateGenome(library, transitionSet, child.genome).valid).toBe(true);
      expect(child.lineage.parents.every((parent) => genomes.has(parent))).toBe(true);
      lineage.push(`${child.genome.genomeHash}<${child.lineage.parents.join()}:${child.lineage.operators.join()}`);
    }
    for (const { genome } of result.children) {
      genomes.set(genome.genomeHash, genome);
      evidence.push(measure(landscape, genome));
    }
    best.push(Math.max(...[...genomes.values()].map((genome) => overall(landscape, genome))));
  }
  return { best, lineage, evaluated: genomes.size };
}

describe('genetic search over several seeds and generations on a synthetic landscape', () => {
  const RUNS = Array.from({ length: 8 }, (_, index) => index + 1);
  const guided = RUNS.map((run) => search(run, run, 8, 8, true));

  it('repeats a whole run exactly for the same seed', () => {
    expect(search(3, 3, 8, 8, true)).toEqual(guided[2]);
    expect(search(3, 4, 8, 8, true).lineage).not.toEqual(guided[2]!.lineage);
  });

  it('finds stronger combinations than the same number of unguided ones', () => {
    const unguided = RUNS.map((run) => search(run, run, 8, 8, false));
    const last = (runs: typeof guided) => runs.map((run) => run.best.at(-1)!);
    const gains = last(guided).map((value, index) => value - last(unguided)[index]!);
    expect(guided.map((run) => run.evaluated)).toEqual(unguided.map((run) => run.evaluated));
    expect(gains.filter((gain) => gain > 0).length).toBeGreaterThanOrEqual(6);
    expect(gains.reduce((sum, gain) => sum + gain, 0) / gains.length).toBeGreaterThan(0.02);
    expect(guided.every((run) => run.best.at(-1)! > run.best[0]!)).toBe(true);
  });
});

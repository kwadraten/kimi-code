import { describe, expect, it } from 'vitest';

import {
  createEvidence,
  createGenome,
  createMethodLibrary,
  createTransitionSet,
  MethodPackageSchema,
  type Genome,
} from '#/features/tower/rts/contracts';
import { assessFitness, crossover, evolve, mutate, seededRandom, selectParents, type Fitness } from '#/features/tower/rts/genetic';
import { runKernel, verifyReplay } from '#/features/tower/rts/kernel';
import { repairGenome, validateGenome } from '#/features/tower/rts/l0';

import {
  binding,
  evaluationKey,
  FAST_OPEN,
  KERNEL,
  library as fixtureLibrary,
  method,
  playPanel,
  ROOT,
  RUSH,
  RUSH_TO_SIEGE,
  SAFE_OPEN,
  SIEGE,
} from './fixtures';

const { library, transitionSet } = fixtureLibrary();

function genome(methods: Record<string, string[]>, transitions: string[] = []): Genome {
  return createGenome({
    libraryHash: library.libraryHash,
    transitionSetHash: transitionSet.transitionSetHash,
    methods,
    transitions,
  });
}

const FULL = genome(
  { win: ['standard-win'], open: ['fast-open'], fight: ['rush', 'siege'] },
  ['rush-to-siege'],
);

function codes(value: Genome, versions = { library, transitionSet }) {
  return validateGenome(versions.library, versions.transitionSet, value).issues.map((issue) => issue.code);
}

function withMethods(...extra: ReturnType<typeof method>[]) {
  const created = createMethodLibrary(KERNEL, [ROOT, FAST_OPEN, SAFE_OPEN, RUSH, SIEGE, ...extra]);
  const edges = createTransitionSet(created, [RUSH_TO_SIEGE]);
  return {
    versions: { library: created, transitionSet: edges },
    genome: (methods: Record<string, string[]>, transitions: string[] = []) =>
      createGenome({
        libraryHash: created.libraryHash,
        transitionSetHash: edges.transitionSetHash,
        methods,
        transitions,
      }),
  };
}

describe('contracts', () => {
  it('hashes the combination only, whatever the order it was written in', () => {
    expect(genome({ fight: ['siege', 'rush'], open: ['fast-open'], win: ['standard-win'] }, ['rush-to-siege']).genomeHash).toBe(
      FULL.genomeHash,
    );
  });

  it('refuses a method whose parameters or order are not declared', () => {
    const raw = { ...RUSH, parameters: [] };
    expect(MethodPackageSchema.safeParse(raw).success).toBe(false);
    const cyclic = {
      ...SIEGE,
      subtasks: [
        { id: 'a', task: 'attack', after: ['b'] },
        { id: 'b', task: 'attack', after: ['a'] },
      ],
    };
    expect(MethodPackageSchema.safeParse(cyclic).success).toBe(false);
  });
});

describe('L0', () => {
  it('accepts a legal combination', () => {
    expect(validateGenome(library, transitionSet, FULL)).toEqual({ valid: true, issues: [] });
  });

  it('detects a tampered genome and one from another library', () => {
    expect(codes({ ...FULL, transitions: [] })).toContain('hash-mismatch');
    const other = withMethods(method({ id: 'extra', task: 'fight', subtasks: [{ id: 'a', task: 'attack' }] }));
    expect(codes(FULL, other.versions)).toContain('library-mismatch');
  });

  it('requires a decomposition for every required task and a legal end for every transition', () => {
    expect(codes(genome({ win: ['standard-win'], open: ['fast-open'] }))).toEqual(['missing-decomposition']);
    expect(codes(genome({ win: ['standard-win'], open: ['fast-open'], fight: ['rush'] }, ['rush-to-siege']))).toEqual([
      'illegal-transition',
    ]);
    expect(codes(genome({ win: ['standard-win'], open: ['fast-open'], fight: ['rush', 'nope'] }))).toEqual(['unknown-method']);
  });

  it('finds dead loops, resource and ownership conflicts, missing dependencies, and unreadable facts', () => {
    const setup = withMethods(
      method({ id: 'loop', task: 'fight', subtasks: [{ id: 'again', task: 'fight' }] }),
      method({
        id: 'greedy-open',
        task: 'open',
        subtasks: [
          { id: 'a', task: 'harvest' },
          { id: 'b', task: 'harvest' },
          { id: 'c', task: 'scout' },
        ],
      }),
      method({
        id: 'split-army',
        task: 'fight',
        subtasks: [
          { id: 'left', task: 'attack' },
          { id: 'right', task: 'attack' },
        ],
      }),
      method({ id: 'needs-rush', task: 'fight', subtasks: [{ id: 'a', task: 'attack' }], requires: ['rush'] }),
      method({
        id: 'psychic',
        task: 'fight',
        subtasks: [{ id: 'a', task: 'attack' }],
        preconditions: [{ fact: 'enemy-plan', op: 'eq', value: 'rush' }],
      }),
    );
    const check = (open: string, fight: string) =>
      codes(setup.genome({ win: ['standard-win'], open: [open], fight: [fight] }), setup.versions);

    expect(check('fast-open', 'loop')).toContain('dead-loop');
    expect(check('greedy-open', 'siege')).toContain('resource-conflict');
    expect(check('fast-open', 'split-army')).toEqual(['ownership-conflict']);
    expect(check('fast-open', 'needs-rush')).toEqual(['missing-dependency']);
    expect(check('fast-open', 'psychic')).toEqual(['unsatisfiable-condition']);
  });

  it('repairs what it can, keeps every required task decomposed, and rejects the rest', () => {
    const repaired = repairGenome(library, transitionSet, {
      methods: { win: ['standard-win'], fight: ['rush'], ghost: ['x'] },
      transitions: ['rush-to-siege', 'unknown'],
    });
    expect(repaired.ok).toBe(true);
    if (!repaired.ok) return;
    expect(validateGenome(library, transitionSet, repaired.genome).valid).toBe(true);
    expect(repaired.genome.methods['open']).toHaveLength(1);
    expect(repaired.genome.transitions).toEqual([]);
    expect(repaired.repairs.length).toBeGreaterThan(0);

    const bare = createMethodLibrary(KERNEL, [ROOT, FAST_OPEN]);
    const rejected = repairGenome(bare, createTransitionSet(bare, []), { methods: { win: ['standard-win'] }, transitions: [] });
    expect(rejected).toMatchObject({ ok: false });
  });
});

describe('K0 reference kernel', () => {
  const initialState = { economy: 0, 'enemy-seen': false, pressure: 0 };

  it('decomposes, takes the enabled transition, and replays to the same hash', () => {
    const replay = runKernel({ library, transitionSet, genome: FULL, initialState });

    expect(replay.outcome).toBe('completed');
    expect(replay.trace.map((event) => (event.kind === 'atomic' ? event.task : event.kind))).toEqual([
      'method', 'method', 'harvest', 'scout', 'method', 'attack', 'regroup', 'transition', 'method', 'attack',
    ]);
    expect(replay.finalState).toEqual({ economy: 2, 'enemy-seen': true, pressure: 1 });
    expect(verifyReplay(replay, { library, transitionSet, genome: FULL })).toEqual({ ok: true });
    expect(verifyReplay({ ...replay, initialState: { ...initialState, economy: 9 } }, { library, transitionSet, genome: FULL }).ok).toBe(false);
  });

  it('continues the original method when the transition is off', () => {
    const plain = genome({ win: ['standard-win'], open: ['fast-open'], fight: ['rush', 'siege'] });
    const replay = runKernel({ library, transitionSet, genome: plain, initialState });
    expect(replay.trace.some((event) => event.kind === 'transition')).toBe(false);
    expect(replay.finalState['pressure']).toBe(2);
  });

  it('reads thresholds from parameters and stops at its limits', () => {
    const poor = runKernel({
      library,
      transitionSet,
      genome: genome({ win: ['standard-win'], open: ['fast-open'], fight: ['rush'] }),
      initialState: { ...initialState, economy: -1 },
    });
    expect(poor.outcome).toBe('no-applicable-method');
    expect(runKernel({ library, transitionSet, genome: FULL, initialState, maxSteps: 2 }).outcome).toBe('step-limit');
  });

  it('never runs an illegal genome', () => {
    expect(() => runKernel({ library, transitionSet, genome: genome({ win: ['standard-win'] }), initialState })).toThrow(/not legal/);
  });
});

describe('genetic actor', () => {
  const base = { library, transitionSet, known: new Set<string>(), generation: 0, size: 5 };

  it('gives the same generation for the same seed, and only legal genomes', () => {
    const first = evolve({ ...base, parents: [], seed: 7 });
    const second = evolve({ ...base, parents: [], seed: 7 });
    expect(second).toEqual(first);
    expect(first.children).toHaveLength(5);
    for (const child of first.children) expect(validateGenome(library, transitionSet, child.genome).valid).toBe(true);

    const seeds = [7, 8, 9].map((seed) =>
      evolve({ ...base, parents: [], seed }).children.map((child) => child.genome.genomeHash).join(),
    );
    expect(new Set(seeds).size).toBeGreaterThan(1);
  });

  it('records parents and operators, skips known genomes, and leaves parents unchanged', () => {
    const parents = evolve({ ...base, parents: [], seed: 1 }).children.map((child) => child.genome);
    const before = structuredClone(parents);
    const known = new Set(parents.map((parent) => parent.genomeHash));
    const next = evolve({ ...base, parents, known, seed: 1, generation: 1, size: 3 });

    expect(parents).toEqual(before);
    expect(next.children.length).toBeGreaterThan(0);
    for (const { genome: child, lineage } of next.children) {
      expect(known.has(child.genomeHash)).toBe(false);
      expect(lineage.generation).toBe(1);
      expect(lineage.parents.every((hash) => known.has(hash))).toBe(true);
      expect(lineage.operators.length).toBeGreaterThan(0);
    }
  });

  it('mutates one gene at a time and crosses complete subnetworks', () => {
    for (let index = 0; index < 40; index += 1) {
      const { operator, draft } = mutate(library, transitionSet, FULL, seededRandom('mutation', index));
      expect(operator).toMatch(/^(enable|disable|replace|add-transition|remove-transition):/);
      expect(Object.values(draft.methods).every((ids) => ids.length > 0)).toBe(true);
    }
    const right = genome({ win: ['standard-win'], open: ['safe-open'], fight: ['siege'] });
    const crossed = Array.from({ length: 20 }, (_, index) => crossover(library, FULL, right, seededRandom('cross', index)));
    expect(new Set(crossed.map((item) => item.operator))).toEqual(new Set(['crossover:open(1)', 'crossover:fight(1)']));
    for (const { operator, draft } of crossed) {
      const task = operator.startsWith('crossover:open') ? 'open' : 'fight';
      expect(draft.methods[task]).toEqual(right.methods[task]);
    }
  });

  it('keeps a weak genome that alone wins a scenario', () => {
    const weak = genome({ win: ['standard-win'], open: ['safe-open'], fight: ['siege'] });
    const strong = FULL;
    const key = (value: Genome) => evaluationKey(value, { opponents: ['o1', 'o2', 'o3'], seeds: [1, 2, 3] });
    const evidence = [strong, weak].map((value) =>
      createEvidence(key(value), {
        pairs: playPanel(key(value), ({ opponent }) => {
          const wins = value === strong ? opponent !== 'o3' : opponent === 'o3';
          return { baseline: wins ? 'loss' : 'win', candidate: wins ? 'win' : 'loss' };
        }),
        checks: [],
        replays: [],
        checkpoints: [],
        scope: 'test',
        matchesPlayed: 36,
        wallClockMs: 1,
      }),
    );
    const fitness = assessFitness([strong, weak], evidence, binding(FULL));
    expect(fitness.map((item) => item.uniqueScenarios)).toEqual([['o1@m1', 'o2@m1'], ['o3@m1']]);
    expect(selectParents(fitness, 1).map((item) => item.genomeHash)).toContain(weak.genomeHash);
  });

  it('ranks by dominance and never by node count', () => {
    const fit = (genomeHash: string, delta: number, overheadMs: number): Fitness => ({
      genomeHash, pairs: 4, delta, overheadMs, worstOpponent: delta, uncertainty: 0.5, uniqueScenarios: [],
    });
    expect(selectParents([fit('c', 0.1, 9), fit('a', 0.3, 5), fit('b', 0.2, 1)], 2).map((item) => item.genomeHash)).toEqual(['a', 'b']);
  });
});

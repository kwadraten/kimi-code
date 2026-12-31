import {
  isEvidenceIntact,
  staleFields,
  type BuildBinding,
  type Evidence,
  type Genome,
  type GenomeLineage,
  type MethodLibraryVersion,
  type TransitionSetVersion,
} from './contracts';
import { sortedUnique, textHash } from './hash';
import { repairGenome } from './l0';
import { sequentialDecision, summarizePairs } from './statistics';

export type Random = () => number;

export function seededRandom(...parts: readonly (string | number)[]): Random {
  let state = Number.parseInt(textHash(parts.join('\u0000')).slice(0, 8), 16);
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296;
  };
}

function pick<T>(items: readonly T[], random: Random): T | undefined {
  return items[Math.floor(random() * items.length)];
}

type Draft = Pick<Genome, 'methods' | 'transitions'>;

function pickRanked<T>(ranked: readonly T[], random: Random): T {
  return ranked[Math.floor(random() ** 2 * ranked.length)]!;
}

export interface Mutation {
  readonly operator: string;
  readonly draft: Draft;
}

export function mutate(
  library: MethodLibraryVersion,
  transitionSet: TransitionSetVersion,
  parent: Draft,
  random: Random,
): Mutation {
  const selected = new Set(Object.values(parent.methods).flat());
  const unselected = library.methods.filter((method) => !selected.has(method.methodId));
  const removable = Object.entries(parent.methods).flatMap(([task, ids]) =>
    ids.length > 1 ? ids.map((id) => ({ task, id })) : [],
  );
  const replaceable = Object.entries(parent.methods).flatMap(([task, ids]) =>
    ids.flatMap((id) =>
      unselected.filter((method) => method.task === task).map((method) => ({ task, id, next: method.methodId })),
    ),
  );
  const active = new Set(parent.transitions);
  const addable = transitionSet.transitions.filter(
    (edge) => !active.has(edge.transitionId) && selected.has(edge.fromMethod) && selected.has(edge.toMethod),
  );
  const options: (() => Mutation)[] = [];
  const withMethods = (operator: string, task: string, ids: readonly string[]): Mutation => ({
    operator,
    draft: { methods: { ...parent.methods, [task]: sortedUnique(ids) }, transitions: [...parent.transitions] },
  });
  if (unselected.length > 0) {
    options.push(() => {
      const method = pick(unselected, random)!;
      return withMethods(`enable:${method.methodId}`, method.task, [
        ...(parent.methods[method.task] ?? []),
        method.methodId,
      ]);
    });
  }
  if (removable.length > 0) {
    options.push(() => {
      const { task, id } = pick(removable, random)!;
      return withMethods(`disable:${id}`, task, parent.methods[task]!.filter((item) => item !== id));
    });
  }
  if (replaceable.length > 0) {
    options.push(() => {
      const { task, id, next } = pick(replaceable, random)!;
      return withMethods(`replace:${id}->${next}`, task, [
        ...parent.methods[task]!.filter((item) => item !== id),
        next,
      ]);
    });
  }
  if (addable.length > 0) {
    options.push(() => {
      const edge = pick(addable, random)!;
      return {
        operator: `add-transition:${edge.transitionId}`,
        draft: { methods: parent.methods, transitions: sortedUnique([...parent.transitions, edge.transitionId]) },
      };
    });
  }
  if (parent.transitions.length > 0) {
    options.push(() => {
      const id = pick(parent.transitions, random)!;
      return {
        operator: `remove-transition:${id}`,
        draft: { methods: parent.methods, transitions: parent.transitions.filter((item) => item !== id) },
      };
    });
  }
  return pick(options, random)?.() ?? { operator: 'none', draft: parent };
}

function subnetwork(library: MethodLibraryVersion, draft: Draft, root: string): Set<string> {
  const methods = new Map(library.methods.map((method) => [method.methodId, method]));
  const compound = new Set(library.kernel.compoundTasks.map((task) => task.id));
  const tasks = new Set<string>();
  const pending = [root];
  while (pending.length > 0) {
    const task = pending.pop()!;
    if (tasks.has(task) || !compound.has(task)) continue;
    tasks.add(task);
    for (const id of draft.methods[task] ?? []) {
      for (const node of methods.get(id)?.subtasks ?? []) pending.push(node.task);
    }
  }
  return tasks;
}

export function crossover(
  library: MethodLibraryVersion,
  left: Draft,
  right: Draft,
  random: Random,
): Mutation {
  const candidates = sortedUnique(Object.keys(right.methods)).filter(
    (task) => task !== library.kernel.rootTask && (left.methods[task] ?? []).length > 0,
  );
  const task = pick(candidates, random);
  if (task === undefined) return { operator: 'none', draft: left };
  const donated = subnetwork(library, right, task);
  const methods: Record<string, readonly string[]> = { ...left.methods };
  for (const id of donated) {
    if (right.methods[id] !== undefined) methods[id] = right.methods[id];
  }
  const moved = new Set([...donated].flatMap((id) => right.methods[id] ?? []));
  const donatedEdges = right.transitions.filter((id) => !left.transitions.includes(id));
  return {
    operator: `crossover:${task}(${String(moved.size)})`,
    draft: {
      methods: Object.fromEntries(Object.entries(methods).map(([id, ids]) => [id, [...ids]])),
      transitions: sortedUnique([...left.transitions, ...donatedEdges]),
    },
  };
}

export interface Fitness {
  readonly genomeHash: string;
  readonly pairs: number;
  readonly delta: number;
  readonly worstOpponent: number;
  readonly uncertainty: number;
  readonly elo?: number;
  readonly overheadMs?: number;
  readonly uniqueScenarios: readonly string[];
}

export function searchEvidence(evidence: readonly Evidence[], build: BuildBinding): Evidence[] {
  return evidence.filter(
    (item) =>
      item.key.panel === 'training' &&
      item.body.pairs.length > 0 &&
      staleFields(item.key, build).length === 0 &&
      isEvidenceIntact(item),
  );
}

export function assessFitness(
  genomes: readonly Genome[],
  registered: readonly Evidence[],
  build: BuildBinding,
): Fitness[] {
  const evidence = searchEvidence(registered, build);
  const cells = new Map<string, Map<string, number>>();
  const rows = genomes.map((genome) => {
    const own = evidence
      .filter((item) => item.key.genomeHash === genome.genomeHash)
      .toSorted((a, b) => b.key.fidelity.localeCompare(a.key.fidelity));
    const level = own[0]?.key.fidelity;
    const best = own.filter((item) => item.key.fidelity === level);
    const pairs = best.flatMap((item) => item.body.pairs);
    const summary = summarizePairs(pairs);
    const opponents = sortedUnique(pairs.map((pair) => pair.opponent));
    const opponentDeltas = opponents.map(
      (opponent) => summarizePairs(pairs.filter((pair) => pair.opponent === opponent)).delta ?? -1,
    );
    const scenarios = new Map<string, number>();
    for (const cell of sortedUnique(pairs.map((pair) => `${pair.opponent}@${pair.map}`))) {
      const delta = summarizePairs(pairs.filter((pair) => `${pair.opponent}@${pair.map}` === cell)).delta;
      if (delta !== null) scenarios.set(cell, delta);
    }
    cells.set(genome.genomeHash, scenarios);
    const overheads = best.flatMap((item) =>
      item.body.performance === undefined ? [] : [item.body.performance.decisionP95Ms],
    );
    const elos = best.flatMap((item) => (item.body.elo === undefined ? [] : [item.body.elo]));
    return {
      genomeHash: genome.genomeHash,
      pairs: summary.pairs,
      delta: summary.delta ?? 0,
      worstOpponent: opponentDeltas.length === 0 ? 0 : Math.min(...opponentDeltas),
      uncertainty: Math.min(1, sequentialDecision(summary.seedEffects, { bound: 1 }).radius),
      ...(elos.length === 0 ? {} : { elo: elos.reduce((sum, value) => sum + value, 0) / elos.length }),
      ...(overheads.length === 0 ? {} : { overheadMs: Math.max(...overheads) }),
    };
  });
  const measured = rows.filter((row) => cells.get(row.genomeHash)!.size > 0);
  return rows.map((row) => {
    const peers = measured.filter((other) => other !== row).map((other) => cells.get(other.genomeHash)!);
    return {
      ...row,
      uniqueScenarios: [...cells.get(row.genomeHash)!]
        .filter(([cell, delta]) => delta > 0 && peers.length > 0 && peers.every((peer) => (peer.get(cell) ?? 1) <= 0))
        .map(([cell]) => cell),
    };
  });
}

function dominates(a: Fitness, b: Fitness): boolean {
  const gains = [
    a.delta - b.delta,
    a.worstOpponent - b.worstOpponent,
    b.uncertainty - a.uncertainty,
    a.uniqueScenarios.length - b.uniqueScenarios.length,
    ...(a.elo === undefined || b.elo === undefined ? [] : [a.elo - b.elo]),
    ...(a.overheadMs === undefined || b.overheadMs === undefined ? [] : [b.overheadMs - a.overheadMs]),
  ];
  return gains.every((gain) => gain >= 0) && gains.some((gain) => gain > 0);
}

export function selectParents(population: readonly Fitness[], size: number): Fitness[] {
  let remaining = [...population].toSorted((a, b) => (a.genomeHash < b.genomeHash ? -1 : 1));
  const ranked: Fitness[] = [];
  while (remaining.length > 0) {
    const undominated = remaining.filter((item) => !remaining.some((other) => dominates(other, item)));
    const front = undominated.length === 0 ? remaining : undominated;
    ranked.push(
      ...front.toSorted(
        (a, b) =>
          b.delta - a.delta || b.worstOpponent - a.worstOpponent || (a.genomeHash < b.genomeHash ? -1 : 1),
      ),
    );
    remaining = remaining.filter((item) => !front.includes(item));
  }
  const unique = ranked.filter((item) => item.uniqueScenarios.length > 0);
  const others = ranked.filter((item) => item.uniqueScenarios.length === 0);
  const kept = new Set([...unique, ...others].slice(0, Math.max(size, unique.length)));
  return ranked.filter((item) => kept.has(item));
}

export interface Offspring {
  readonly genome: Genome;
  readonly lineage: GenomeLineage;
  readonly repairs: readonly string[];
}

export interface GenerationResult {
  readonly generation: number;
  readonly children: readonly Offspring[];
  readonly attempts: number;
  readonly rejected: readonly string[];
  readonly repaired: number;
}

export interface EvolveInput {
  readonly library: MethodLibraryVersion;
  readonly transitionSet: TransitionSetVersion;
  readonly parents: readonly Genome[];
  readonly known: ReadonlySet<string>;
  readonly generation: number;
  readonly seed: number;
  readonly size: number;
}

function founder(input: EvolveInput, index: number, random: Random): Mutation {
  const { library, transitionSet } = input;
  const byTask = new Map<string, string[]>();
  for (const method of library.methods) {
    byTask.set(method.task, [...(byTask.get(method.task) ?? []), method.methodId]);
  }
  if (index === 0) {
    return {
      operator: 'founder:all',
      draft: {
        methods: Object.fromEntries(byTask),
        transitions: transitionSet.transitions.map((edge) => edge.transitionId),
      },
    };
  }
  const methods = Object.fromEntries(
    [...byTask].map(([task, ids]) => {
      const kept = ids.filter(() => random() < 0.5);
      return [task, kept.length > 0 ? kept : [pick(ids, random)!]] as const;
    }),
  );
  return {
    operator: 'founder:random',
    draft: {
      methods,
      transitions: transitionSet.transitions.map((edge) => edge.transitionId).filter(() => random() < 0.5),
    },
  };
}

export function evolve(input: EvolveInput): GenerationResult {
  const { library, transitionSet, generation, seed, size } = input;
  const { parents } = input;
  const taken = new Set(input.known);
  const children: Offspring[] = [];
  const rejected: string[] = [];
  let repaired = 0;
  let attempts = 0;
  const limit = size * 20;
  while (children.length < size && attempts < limit) {
    const random = seededRandom(seed, generation, attempts, library.libraryHash, transitionSet.transitionSetHash);
    const operators: string[] = [];
    const lineage: Genome[] = [];
    let draft: Draft;
    if (parents.length === 0) {
      const first = founder(input, attempts, random);
      operators.push(first.operator);
      draft = first.draft;
    } else {
      const left = pickRanked(parents, random);
      lineage.push(left);
      draft = left;
      const right = pick(parents.filter((parent) => parent !== left), random);
      if (right !== undefined && random() < 0.6) {
        const crossed = crossover(library, draft, right, random);
        if (crossed.operator !== 'none') {
          lineage.push(right);
          operators.push(crossed.operator);
          draft = crossed.draft;
        }
      }
      const mutated = mutate(library, transitionSet, draft, random);
      operators.push(mutated.operator);
      draft = mutated.draft;
    }
    attempts += 1;
    const result = repairGenome(library, transitionSet, draft);
    if (!result.ok) {
      rejected.push(`${operators.join('+')}: ${result.issues[0]?.message ?? 'not repairable'}`);
      continue;
    }
    if (result.repairs.length > 0) repaired += 1;
    if (taken.has(result.genome.genomeHash)) continue;
    taken.add(result.genome.genomeHash);
    children.push({
      genome: result.genome,
      repairs: result.repairs,
      lineage: { parents: lineage.map((parent) => parent.genomeHash), generation, seed, operators },
    });
  }
  return { generation, children, attempts, rejected, repaired };
}

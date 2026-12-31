import {
  AhtnKernelSchema,
  createMethodLibrary,
  createTransitionSet,
  MethodPackageSchema,
  TransitionSchema,
  type BuildBinding,
  type EvaluationKey,
  type Genome,
  type MethodLibraryVersion,
  type PairedOutcome,
  type TransitionSetVersion,
} from '#/features/tower/rts/contracts';
import type { ConformanceRecord } from '#/features/tower/rts/conformance';
import { textHash } from '#/features/tower/rts/hash';

export const COMMIT = 'a'.repeat(40);

export const KERNEL = AhtnKernelSchema.parse({
  schemaVersion: 1,
  interfaceVersion: 'k0.1',
  rootTask: 'win',
  observableFacts: ['economy', 'enemy-seen', 'pressure'],
  atomicTasks: [
    { id: 'harvest', effects: [{ fact: 'economy', op: 'add', value: 2 }], resources: [{ resource: 'attention', amount: 1 }] },
    { id: 'scout', effects: [{ fact: 'enemy-seen', op: 'set', value: true }], resources: [{ resource: 'attention', amount: 1 }] },
    { id: 'attack', effects: [{ fact: 'pressure', op: 'add', value: 1 }], ownership: ['main-army'] },
    { id: 'regroup', effects: [{ fact: 'pressure', op: 'set', value: 0 }], ownership: ['main-army'] },
  ],
  compoundTasks: [
    { id: 'win', required: true },
    { id: 'open', required: true, inputs: ['start'], outputs: ['economy'] },
    { id: 'fight', required: true, inputs: ['economy'], outputs: ['pressure'] },
  ],
  resources: [{ id: 'attention', capacity: 2 }],
});

export function method(input: {
  readonly id: string;
  readonly task: string;
  readonly subtasks: readonly { readonly id: string; readonly task: string; readonly after?: readonly string[] }[];
  readonly [key: string]: unknown;
}) {
  const { id, ...rest } = input;
  const contract = KERNEL.compoundTasks.find((task) => task.id === input.task);
  return MethodPackageSchema.parse({
    methodId: id,
    version: '1',
    interfaceVersion: 'k0.1',
    inputs: contract?.inputs,
    outputs: contract?.outputs,
    exitStates: ['done'],
    code: { commit: COMMIT, paths: [`src/methods/${id}.rs`], packageHash: textHash(id) },
    tests: [{ path: `tests/${id}.rs` }],
    ...rest,
  });
}

export const ROOT = method({
  id: 'standard-win',
  task: 'win',
  subtasks: [
    { id: 'open', task: 'open' },
    { id: 'fight', task: 'fight', after: ['open'] },
  ],
});
export const FAST_OPEN = method({
  id: 'fast-open',
  task: 'open',
  subtasks: [
    { id: 'harvest', task: 'harvest' },
    { id: 'scout', task: 'scout' },
  ],
});
export const SAFE_OPEN = method({
  id: 'safe-open',
  task: 'open',
  subtasks: [
    { id: 'harvest-1', task: 'harvest' },
    { id: 'harvest-2', task: 'harvest', after: ['harvest-1'] },
  ],
});
export const RUSH = method({
  id: 'rush',
  task: 'fight',
  parameters: [{ id: 'min-economy', source: 'config', ref: 'tactics.rush.minEconomy', value: 2 }],
  preconditions: [{ fact: 'economy', op: 'gte', value: { param: 'min-economy' } }],
  subtasks: [
    { id: 'first', task: 'attack' },
    { id: 'second', task: 'attack', after: ['first'] },
  ],
  interruptPoints: ['first'],
  exitStates: ['done', 'interrupted'],
});
export const SIEGE = method({
  id: 'siege',
  task: 'fight',
  subtasks: [{ id: 'push', task: 'attack' }],
});

export const RUSH_TO_SIEGE = TransitionSchema.parse({
  transitionId: 'rush-to-siege',
  version: '1',
  interfaceVersion: 'k0.1',
  fromMethod: 'rush',
  toMethod: 'siege',
  exitState: 'interrupted',
  guard: [{ fact: 'enemy-seen', op: 'eq', value: true }],
  bridge: ['regroup'],
  arrivalState: 'start',
  code: { commit: COMMIT, paths: ['src/transitions/rush-to-siege.rs'], packageHash: textHash('edge') },
  tests: [{ path: 'tests/edge.rs' }],
});

export function library(): { library: MethodLibraryVersion; transitionSet: TransitionSetVersion } {
  const created = createMethodLibrary(KERNEL, [ROOT, FAST_OPEN, SAFE_OPEN, RUSH, SIEGE]);
  return { library: created, transitionSet: createTransitionSet(created, [RUSH_TO_SIEGE]) };
}

export const ENGINE = 'vera-0.5.0';
export const REPLAY = { path: 'replays/match.json', sha256: textHash('replay') };

export function binding(genome: Pick<Genome, 'libraryHash' | 'transitionSetHash'>, override: Partial<BuildBinding> = {}): BuildBinding {
  return {
    libraryHash: genome.libraryHash,
    transitionSetHash: genome.transitionSetHash,
    interfaceVersion: 'k0.1',
    candidateCommit: COMMIT,
    botBuild: 'build-1',
    baseline: 'k0',
    engineVersion: ENGINE,
    ...override,
  };
}

export function conformance(genome: Genome, override: Partial<ConformanceRecord> = {}): ConformanceRecord {
  return {
    at: '',
    binding: { ...binding(genome), genomeHash: genome.genomeHash },
    traceHash: textHash('trace'),
    problems: [],
    effectDifferences: [],
    methods: Object.values(genome.methods).flat(),
    transitions: [...genome.transitions],
    events: 1,
    ...override,
  };
}

export function evaluationKey(genome: Pick<Genome, 'genomeHash' | 'libraryHash' | 'transitionSetHash'>, override: Partial<EvaluationKey> = {}): EvaluationKey {
  return {
    genomeHash: genome.genomeHash,
    libraryHash: genome.libraryHash,
    transitionSetHash: genome.transitionSetHash,
    baseline: 'k0',
    botBuild: 'build-1',
    candidateCommit: COMMIT,
    interfaceVersion: 'k0.1',
    engineVersion: ENGINE,
    engineMode: 'abstract',
    panel: 'training',
    maps: ['m1'],
    opponents: ['o1'],
    seeds: [1, 2],
    pairing: 'swap-seats',
    fidelity: 'L2',
    ...override,
  };
}

export function playPanel(
  key: Pick<EvaluationKey, 'maps' | 'opponents' | 'seeds' | 'pairing'>,
  play: (cell: { map: string; opponent: string; seed: number }) => Pick<PairedOutcome, 'baseline' | 'candidate' | 'fault'>,
): PairedOutcome[] {
  return key.maps.flatMap((map) =>
    key.opponents.flatMap((opponent) =>
      key.seeds.flatMap((seed) =>
        (key.pairing === 'swap-seats' ? (['normal', 'swapped'] as const) : (['normal'] as const)).map((seat) => ({
          map,
          opponent,
          seed,
          seat,
          condition: 'default',
          ...play({ map, opponent, seed }),
        })),
      ),
    ),
  );
}

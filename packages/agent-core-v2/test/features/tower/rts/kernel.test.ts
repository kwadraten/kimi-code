import { describe, expect, it } from 'vitest';

import { checkRuntimeTrace, type RuntimeTrace, type TraceRule } from '#/features/tower/rts/conformance';
import {
  AhtnKernelSchema,
  createGenome,
  createMethodLibrary,
  createTransitionSet,
  MethodPackageSchema,
  TransitionSchema,
  type AhtnKernel,
  type Genome,
} from '#/features/tower/rts/contracts';
import type { TraceEvent, WorldFacts } from '#/features/tower/rts/execution';
import { seededRandom } from '#/features/tower/rts/genetic';
import { textHash } from '#/features/tower/rts/hash';
import { runKernel, verifyReplay, type KernelReplay } from '#/features/tower/rts/kernel';
import { repairGenome, validateGenome } from '#/features/tower/rts/l0';

import { COMMIT, library as fixtureLibrary } from './fixtures';

type Input<T extends (...args: never[]) => unknown> = Record<string, unknown> & Partial<Parameters<T>[0]>;

function world(input: {
  readonly atomics: readonly Record<string, unknown>[];
  readonly methods: readonly Record<string, unknown>[];
  readonly edges?: readonly Record<string, unknown>[];
  readonly resources?: readonly { readonly id: string; readonly capacity: number }[];
  readonly facts?: readonly string[];
}) {
  const code = (id: string) => ({ commit: COMMIT, paths: [`src/${id}.rs`], packageHash: textHash(id) });
  const tasks = [...new Set(input.methods.map((method) => method['task'] as string))];
  const kernel: AhtnKernel = AhtnKernelSchema.parse({
    schemaVersion: 1,
    interfaceVersion: 'k0.1',
    rootTask: 'root-task',
    observableFacts: input.facts ?? [],
    atomicTasks: input.atomics,
    compoundTasks: tasks.map((id) => ({ id })),
    resources: input.resources ?? [],
  });
  const library = createMethodLibrary(
    kernel,
    input.methods.map((item) =>
      MethodPackageSchema.parse({
        version: '1',
        interfaceVersion: 'k0.1',
        exitStates: ['done', 'left'],
        code: code(item['methodId'] as string),
        tests: [{ path: 'tests/m.rs' }],
        ...item,
      }),
    ),
  );
  const transitionSet = createTransitionSet(
    library,
    (input.edges ?? []).map((item) =>
      TransitionSchema.parse({
        version: '1',
        interfaceVersion: 'k0.1',
        exitState: 'left',
        arrivalState: 'start',
        code: code(item['transitionId'] as string),
        tests: [{ path: 'tests/e.rs' }],
        ...item,
      }),
    ),
  );
  const genome = (methods?: Record<string, string[]>, transitions?: string[]): Genome =>
    createGenome({
      libraryHash: library.libraryHash,
      transitionSetHash: transitionSet.transitionSetHash,
      methods:
        methods ??
        Object.fromEntries(
          tasks.map((task) => [task, library.methods.filter((method) => method.task === task).map((method) => method.methodId)]),
        ),
      transitions: transitions ?? transitionSet.transitions.map((edge) => edge.transitionId),
    });
  return { library, transitionSet, genome };
}

type World = Pick<ReturnType<typeof world>, 'library' | 'transitionSet'>;

function play(source: ReturnType<typeof world>, input: Omit<Input<typeof runKernel>, 'library' | 'transitionSet'> = {}): KernelReplay {
  const { library, transitionSet } = source;
  return runKernel({ initialState: {}, genome: source.genome(), ...input, library, transitionSet });
}

function label(event: TraceEvent): string {
  if (event.kind === 'enter') return event.entry === undefined ? event.method : `${event.method} in ${event.entry}`;
  if (event.kind === 'exit') return `${event.method} ${event.reason} as ${event.state}`;
  if (event.kind === 'drop') return event.transition;
  if (event.kind === 'facts') return JSON.stringify(event.changed);
  return event.task;
}

function lines(trace: readonly TraceEvent[], ...kinds: TraceEvent['kind'][]): string[] {
  return trace.filter((event) => kinds.includes(event.kind)).map((event) => `${String(event.tick)} ${event.kind} ${label(event)}`);
}

function check(source: World, genome: Genome, replay: Pick<KernelReplay, 'initialState' | 'trace'>, outcome: RuntimeTrace['outcome'] = 'completed') {
  return checkRuntimeTrace(source.library, source.transitionSet, genome, {
    initialState: replay.initialState,
    outcome,
    trace: [...replay.trace],
  });
}

const node = (id: string, task = id, ...after: string[]) => ({ id, task, after });

describe('K0 execution', () => {
  const fixture = fixtureLibrary();
  const initialState = { economy: 0, 'enemy-seen': false, pressure: 0 };
  const genome = (fight: string[], transitions: string[] = []): Genome =>
    createGenome({
      libraryHash: fixture.library.libraryHash,
      transitionSetHash: fixture.transitionSet.transitionSetHash,
      methods: { win: ['standard-win'], open: ['fast-open'], fight },
      transitions,
    });

  it('decomposes, crosses the enabled transition, and replays to the same hash', () => {
    const full = genome(['rush', 'siege'], ['rush-to-siege']);
    const replay = runKernel({ ...fixture, genome: full, initialState });

    expect(replay.outcome).toBe('completed');
    expect(lines(replay.trace, 'enter', 'start', 'exit')).toEqual([
      '0 enter standard-win',
      '0 enter fast-open',
      '0 start harvest',
      '0 start scout',
      '1 exit fast-open completed as done',
      '1 enter rush',
      '1 start attack',
      '2 exit rush transition as interrupted',
      '2 start regroup',
      '3 enter siege in start',
      '3 start attack',
      '4 exit siege completed as done',
      '4 exit standard-win completed as done',
    ]);
    expect(replay.finalState).toEqual({ economy: 2, 'enemy-seen': true, pressure: 1 });
    const source = { ...fixture, genome: full };
    expect(verifyReplay(replay, source)).toEqual({ ok: true });
    expect(verifyReplay({ ...replay, initialState: { ...initialState, economy: 9 } }, source).ok).toBe(false);
  });

  it('stays in the method when the transition is off', () => {
    const replay = runKernel({ ...fixture, genome: genome(['rush', 'siege']), initialState });
    expect(lines(replay.trace, 'enter')).not.toContain('3 enter siege in start');
    expect(replay.finalState['pressure']).toBe(2);
  });

  it('reads thresholds from parameters and stops at its limits', () => {
    const poor = runKernel({ ...fixture, genome: genome(['rush']), initialState: { ...initialState, economy: -1 } });
    expect(poor.outcome).toBe('no-applicable-method');
    expect(runKernel({ ...fixture, genome: genome(['rush']), initialState, maxSteps: 2 }).outcome).toBe('step-limit');
  });

  it('never runs an illegal genome', () => {
    const illegal = createGenome({
      libraryHash: fixture.library.libraryHash,
      transitionSetHash: fixture.transitionSet.transitionSetHash,
      methods: { win: ['standard-win'] },
      transitions: [],
    });
    expect(() => runKernel({ ...fixture, genome: illegal, initialState })).toThrow(/not legal/);
  });

  it('runs unordered nodes together and ordered nodes one after another', () => {
    const replay = play(
      world({
        atomics: [{ id: 'a', duration: 3 }, { id: 'b' }, { id: 'c' }],
        methods: [{ methodId: 'm', task: 'root-task', subtasks: [node('a'), node('b'), node('c', 'c', 'b')] }],
      }),
    );
    expect(lines(replay.trace, 'start', 'finish')).toEqual([
      '0 start a', '0 start b', '1 finish b', '1 start c', '2 finish c', '3 finish a',
    ]);
  });

  it('gives capacity back when a task finishes, and refuses a plan that needs too much at once', () => {
    const source = world({
      resources: [{ id: 'factory', capacity: 2 }],
      atomics: [
        { id: 'tank', duration: 2, resources: [{ resource: 'factory', amount: 1 }] },
        { id: 'bigger', resources: [{ resource: 'factory', amount: 2 }] },
      ],
      methods: [{ methodId: 'm', task: 'root-task', subtasks: [node('x', 'tank'), node('y', 'bigger', 'x')] }],
    });
    expect(lines(play(source).trace, 'start')).toEqual(['0 start tank', '2 start bigger']);
    const greedy = world({
      resources: [{ id: 'factory', capacity: 2 }],
      atomics: [{ id: 'bigger', resources: [{ resource: 'factory', amount: 2 }] }],
      methods: [{ methodId: 'm', task: 'root-task', subtasks: [node('x', 'bigger'), node('y', 'bigger')] }],
    });
    expect(() => play(greedy)).toThrow(/at once/);
  });

  it('never overcommits when recursion holds more at each level, and reports that nothing can go on', () => {
    const nested = (held: number, needed: number) =>
      play(
        world({
          resources: [{ id: 'base', capacity: 3 }],
          atomics: [{ id: 'dig', resources: [{ resource: 'base', amount: needed }] }],
          methods: [
            { methodId: 'deeper', task: 'root-task', resources: [{ resource: 'base', amount: held }], subtasks: [node('dig'), node('next', 'root-task', 'dig')] },
            { methodId: 'end', task: 'root-task', preconditions: [{ fact: 'deep', op: 'eq', value: true }], subtasks: [node('dig')] },
          ],
          facts: ['deep'],
        }),
        { initialState: { deep: false } },
      );
    const atEntry = nested(2, 1);
    expect(atEntry.outcome).toBe('deadlock');
    expect(lines(atEntry.trace, 'enter')).toEqual(['0 enter deeper']);
    const atStart = nested(1, 2);
    expect(atStart.outcome).toBe('deadlock');
    expect(lines(atStart.trace, 'enter', 'start')).toEqual(['0 enter deeper', '0 start dig', '1 enter deeper']);
  });

  it('lets a method lend what it owns to its own tasks, and takes it back when it leaves', () => {
    const source = world({
      atomics: [{ id: 'march', ownership: ['army'], duration: 2 }, { id: 'raid', ownership: ['army'] }],
      methods: [
        { methodId: 'plan', task: 'root-task', subtasks: [node('push'), node('raid', 'raid', 'push')] },
        { methodId: 'push-army', task: 'push', ownership: ['army'], subtasks: [node('march')] },
      ],
    });
    const replay = play(source);
    expect(replay.outcome).toBe('completed');
    expect(lines(replay.trace, 'start')).toEqual(['0 start march', '2 start raid']);
  });

  it('cancels running work and tries the next method when a continue condition fails', () => {
    const source = world({
      facts: ['threat'],
      resources: [{ id: 'factory', capacity: 1 }],
      atomics: [
        { id: 'expand', duration: 5, resources: [{ resource: 'factory', amount: 1 }], effects: [{ fact: 'bases', op: 'add', value: 1 }] },
        { id: 'defend', resources: [{ resource: 'factory', amount: 1 }] },
      ],
      methods: [
        { methodId: 'a-greedy', task: 'root-task', continueConditions: [{ fact: 'threat', op: 'eq', value: false }], subtasks: [node('expand')] },
        { methodId: 'b-safe', task: 'root-task', subtasks: [node('defend')] },
      ],
    });
    const replay = play(source, { initialState: { threat: false, bases: 1 }, observations: [{ tick: 2, facts: { threat: true } }] });
    expect(lines(replay.trace, 'cancel', 'exit', 'enter')).toEqual([
      '0 enter a-greedy',
      '2 cancel expand',
      '2 exit a-greedy continue-failed as aborted',
      '2 enter b-safe',
      '3 exit b-safe completed as done',
    ]);
    expect(replay.finalState).toEqual({ threat: true, bases: 1 });
  });

  it('leaves only at an interrupt point, after the other running nodes finish', () => {
    const source = world({
      facts: ['seen'],
      atomics: [{ id: 'long', duration: 4 }, { id: 'probe' }, { id: 'follow' }, { id: 'regroup' }, { id: 'hold' }],
      methods: [
        {
          methodId: 'a-press',
          task: 'root-task',
          interruptPoints: ['probe'],
          subtasks: [node('long'), node('probe'), node('follow', 'follow', 'probe')],
        },
        { methodId: 'b-hold', task: 'root-task', subtasks: [node('hold')] },
      ],
      edges: [
        { transitionId: 'press-to-hold', fromMethod: 'a-press', toMethod: 'b-hold', guard: [{ fact: 'seen', op: 'eq', value: true }], bridge: ['regroup'] },
      ],
    });
    expect(lines(play(source, { initialState: { seen: true } }).trace, 'start', 'exit')).toEqual([
      '0 start long',
      '0 start probe',
      '4 exit a-press transition as left',
      '4 start regroup',
      '5 start hold',
      '6 exit b-hold completed as done',
    ]);
    const late = play(source, { initialState: { seen: false }, observations: [{ tick: 3, facts: { seen: true } }] });
    expect(lines(late.trace, 'exit')).toEqual(['4 exit a-press completed as done']);
  });

  it('arrives in the declared entry state and skips what that state already covers', () => {
    const atomics = [{ id: 'scout' }, { id: 'gather' }, { id: 'strike' }];
    const methods = [
      { methodId: 'a-raid', task: 'root-task', interruptPoints: ['scout'], subtasks: [node('scout'), node('strike', 'strike', 'scout')] },
      {
        methodId: 'b-siege',
        task: 'root-task',
        entryStates: [{ id: 'army-ready', completed: ['gather'] }],
        subtasks: [node('gather'), node('strike', 'strike', 'gather')],
      },
    ];
    const edge = { transitionId: 'raid-to-siege', fromMethod: 'a-raid', toMethod: 'b-siege', guard: [{ fact: 'seen', op: 'eq', value: true }] };
    const arrive = (arrivalState: string) => world({ facts: ['seen'], atomics, methods, edges: [{ ...edge, arrivalState }] });

    const midway = play(arrive('army-ready'), { initialState: { seen: true } });
    expect(lines(midway.trace, 'enter', 'start')).toEqual(['0 enter a-raid', '0 start scout', '1 enter b-siege in army-ready', '1 start strike']);
    expect(lines(play(arrive('start'), { initialState: { seen: true } }).trace, 'start')).toEqual(['0 start scout', '1 start gather', '2 start strike']);

    const unknown = arrive('anywhere');
    expect(validateGenome(unknown.library, unknown.transitionSet, unknown.genome()).issues).toMatchObject([
      { code: 'illegal-transition', message: expect.stringContaining('entry state') as string },
    ]);
  });

  it('counts what a bridge needs when it judges the plan around it', () => {
    const plan = (bridgeNeeds: number, owns: string[] = []) => {
      const source = world({
        facts: ['seen'],
        resources: [{ id: 'factory', capacity: 2 }],
        atomics: [
          { id: 'probe' },
          { id: 'produce', duration: 9, resources: [{ resource: 'factory', amount: 1 }], ownership: owns },
          { id: 'retool', resources: [{ resource: 'factory', amount: bridgeNeeds }], ownership: owns },
        ],
        methods: [
          { methodId: 'plan', task: 'root-task', subtasks: [node('produce'), node('fight')] },
          { methodId: 'a-probe', task: 'fight', interruptPoints: ['probe'], subtasks: [node('probe')] },
          { methodId: 'b-hold', task: 'fight', subtasks: [node('probe')] },
        ],
        edges: [{ transitionId: 'probe-to-hold', fromMethod: 'a-probe', toMethod: 'b-hold', guard: [{ fact: 'seen', op: 'eq', value: true }], bridge: ['retool'] }],
      });
      return validateGenome(source.library, source.transitionSet, source.genome()).issues.map((issue) => issue.code);
    };
    expect(plan(1)).toEqual([]);
    expect(plan(2)).toEqual(['resource-conflict']);
    expect(plan(1, ['army'])).toEqual(['ownership-conflict']);
    expect(plan(3)).toEqual(['resource-conflict', 'illegal-transition']);
  });

  it('drops a transition whose bridge or arrival cannot go on, and falls back to another method', () => {
    const build = (bridgeNeeds: string, targetNeeds: string) =>
      world({
        facts: ['seen', 'road', 'gold'],
        atomics: [{ id: 'probe' }, { id: 'march', preconditions: [{ fact: bridgeNeeds, op: 'eq', value: true }] }, { id: 'hold' }],
        methods: [
          { methodId: 'a-probe', task: 'root-task', interruptPoints: ['probe'], subtasks: [node('probe')] },
          { methodId: 'b-target', task: 'root-task', preconditions: [{ fact: targetNeeds, op: 'eq', value: true }], subtasks: [node('probe')] },
          { methodId: 'c-hold', task: 'root-task', subtasks: [node('hold')] },
        ],
        edges: [{ transitionId: 'probe-to-target', fromMethod: 'a-probe', toMethod: 'b-target', guard: [{ fact: 'seen', op: 'eq', value: true }], bridge: ['march'] }],
      });
    const initial = { seen: true, road: false, gold: false };
    expect(lines(play(build('road', 'seen'), { initialState: initial }).trace, 'drop', 'enter')).toEqual([
      '0 enter a-probe', '1 drop probe-to-target', '1 enter b-target',
    ]);
    expect(lines(play(build('seen', 'gold'), { initialState: initial }).trace, 'drop', 'enter')).toEqual([
      '0 enter a-probe', '2 drop probe-to-target', '2 enter c-hold',
    ]);
  });
});

function randomWorld(seed: number) {
  const random = seededRandom('kernel', seed);
  const roll = (count: number): number => Math.floor(random() * count);
  const some = <T>(items: readonly T[], chance: number): T[] => items.filter(() => random() < chance);
  const facts = ['f0', 'f1', 'f2'];
  const condition = () => ({ fact: facts[roll(3)]!, op: random() < 0.5 ? 'gte' : 'lte', value: roll(5) });
  const effect = () => ({ fact: facts[roll(3)]!, op: random() < 0.6 ? 'add' : 'set', value: roll(4) });
  const demand = () => some([{ resource: 'r0', amount: 1 + roll(2) }, { resource: 'r1', amount: 1 }], 0.35);
  const owns = () => some(['army', 'fleet'], 0.25);
  const atomics = Array.from({ length: 6 }, (_, index) => ({
    id: `a${String(index)}`,
    duration: 1 + roll(3),
    preconditions: random() < 0.2 ? [condition()] : [],
    effects: random() < 0.7 ? [effect()] : [],
    resources: demand(),
    ownership: owns(),
  }));
  const tasks = ['root-task', 't1', 't2', 't3'];
  const methods = tasks.flatMap((task, level) =>
    Array.from({ length: 2 + roll(2) }, (_, index) => {
      const nodes = Array.from({ length: 1 + roll(4) }, (_item, position) => ({
        id: `n${String(position)}`,
        task: level < 3 && random() < 0.4 ? tasks[level + 1 + roll(3 - level)]! : `a${String(roll(6))}`,
        after: some(Array.from({ length: position }, (_dep, dep) => `n${String(dep)}`), 0.5),
      }));
      const [first] = nodes.filter((item) => item.after.length === 0);
      return {
        methodId: `${task}-m${String(index)}`,
        task,
        preconditions: random() < 0.25 ? [condition()] : [],
        continueConditions: random() < 0.25 ? [condition()] : [],
        effects: random() < 0.3 ? [effect()] : [],
        resources: random() < 0.3 ? demand() : [],
        ownership: random() < 0.3 ? owns() : [],
        interruptPoints: some(nodes.map((item) => item.id), 0.5),
        entryStates: [{ id: 'midway', completed: [first!.id] }],
        subtasks: nodes,
      };
    }),
  );
  const edges = tasks.flatMap((task) => {
    const [from, to] = methods.filter((method) => method.task === task);
    return from!.interruptPoints.length === 0
      ? []
      : [{
          transitionId: `${task}-edge`,
          fromMethod: from!.methodId,
          toMethod: to!.methodId,
          guard: [condition()],
          bridge: random() < 0.5 ? [`a${String(roll(6))}`] : [],
          arrivalState: random() < 0.5 ? 'midway' : 'start',
        }];
  });
  const source = world({ facts, atomics, methods, edges, resources: [{ id: 'r0', capacity: 3 }, { id: 'r1', capacity: 2 }] });
  const repaired = repairGenome(source.library, source.transitionSet, source.genome());
  const observations = Array.from({ length: roll(4) }, () => ({ tick: 1 + roll(10), facts: { [facts[roll(3)]!]: roll(5) } }));
  return { ...source, legal: repaired.ok ? repaired.genome : undefined, observations };
}

function peaks(source: World, trace: readonly TraceEvent[]) {
  const demand = new Map<string, { resources: readonly { resource: string; amount: number }[]; ownership: readonly string[] }>();
  for (const task of source.library.kernel.atomicTasks) demand.set(task.id, task);
  for (const method of source.library.methods) demand.set(method.methodId, method);
  const held = new Map<string, NonNullable<ReturnType<typeof demand.get>>>();
  const peak = new Map<string, number>();
  let shared = 0;
  for (const event of trace) {
    if (event.kind === 'finish' || event.kind === 'cancel' || event.kind === 'exit') held.delete(event.path);
    if (event.kind !== 'start' && event.kind !== 'enter') continue;
    held.set(event.path, demand.get(event.kind === 'start' ? event.task : event.method)!);
    const total = new Map<string, number>();
    const owners = new Map<string, string>();
    for (const [path, item] of held) {
      for (const { resource, amount } of item.resources) total.set(resource, (total.get(resource) ?? 0) + amount);
      for (const claim of item.ownership) {
        const other = owners.get(claim);
        if (other !== undefined && !path.startsWith(`${other}>`) && !other.startsWith(`${path}>`)) shared += 1;
        owners.set(claim, path);
      }
    }
    for (const [resource, amount] of total) peak.set(resource, Math.max(peak.get(resource) ?? 0, amount));
  }
  return { peak, shared };
}

describe('K0 on generated worlds', () => {
  const worlds = Array.from({ length: 400 }, (_, seed) => randomWorld(seed)).filter((item) => item.legal !== undefined);
  const replays = worlds.map((item) => {
    const input = { ...item, genome: item.legal!, initialState: { f0: 1, f1: 2, f2: 3 } };
    return { item, input, replay: runKernel(input) };
  });

  it('keeps every legal genome within capacity and ownership, without a deadlock', () => {
    expect(replays.length).toBeGreaterThan(150);
    for (const { item, replay } of replays) {
      const { peak, shared } = peaks(item, replay.trace);
      expect(replay.outcome).not.toBe('deadlock');
      expect(peak.get('r0') ?? 0).toBeLessThanOrEqual(3);
      expect(peak.get('r1') ?? 0).toBeLessThanOrEqual(2);
      expect(shared).toBe(0);
    }
    const reasons = new Set(replays.flatMap(({ replay }) => replay.trace.flatMap((event) => (event.kind === 'exit' ? [event.reason] : [event.kind]))));
    expect([...reasons]).toEqual(expect.arrayContaining(['completed', 'transition', 'continue-failed', 'subtask-failed', 'abandoned', 'cancel', 'drop']));
  });

  it('repeats every replay and passes its own trace check', () => {
    for (const { item, input, replay } of replays) {
      expect(verifyReplay(replay, input)).toEqual({ ok: true });
      const report = check(item, item.legal!, replay, replay.outcome === 'completed' ? 'completed' : 'match-ended');
      expect(report.problems).toEqual([]);
      expect(item.observations.length === 0 ? report.effectDifferences : []).toEqual([]);
    }
  });
});

describe('runtime trace check', () => {
  const source = world({
    facts: ['seen', 'threat'],
    resources: [{ id: 'factory', capacity: 1 }],
    atomics: [
      { id: 'probe', effects: [{ fact: 'intel', op: 'add', value: 1 }] },
      { id: 'build', resources: [{ resource: 'factory', amount: 1 }] },
      { id: 'march', ownership: ['army'] },
      { id: 'regroup' },
    ],
    methods: [
      {
        methodId: 'a-press',
        task: 'root-task',
        interruptPoints: ['probe'],
        continueConditions: [{ fact: 'threat', op: 'eq', value: false }],
        subtasks: [node('probe'), node('build', 'build', 'probe')],
      },
      {
        methodId: 'b-hold',
        task: 'root-task',
        preconditions: [{ fact: 'intel', op: 'gte', value: 1 }],
        subtasks: [node('march'), node('build', 'build', 'march')],
      },
    ],
    edges: [{ transitionId: 'press-to-hold', fromMethod: 'a-press', toMethod: 'b-hold', guard: [{ fact: 'seen', op: 'eq', value: true }], bridge: ['regroup'] }],
  });
  const genome = source.genome();
  const initial: WorldFacts = { seen: true, threat: false, intel: 0 };
  const good = play(source, { initialState: initial });

  const edit = (change: (trace: TraceEvent[]) => TraceEvent[], initialState = initial) =>
    check(source, genome, { initialState, trace: change([...good.trace]) });
  const rules = (report: ReturnType<typeof check>): TraceRule[] => [...new Set(report.problems.map((problem) => problem.rule))];
  const at = (kind: TraceEvent['kind'], position = 0): number =>
    good.trace.map((event, index) => (event.kind === kind ? index : -1)).filter((index) => index !== -1).at(position)!;
  const without = (index: number) => (trace: TraceEvent[]) => trace.filter((_, position) => position !== index);
  const patch = (index: number, change: Record<string, unknown>) => (trace: TraceEvent[]) =>
    trace.map((event, position) => (position === index ? ({ ...event, ...change } as TraceEvent) : event));

  it('accepts the reference trace and lists what it covered', () => {
    expect(check(source, genome, good)).toMatchObject({ problems: [], effectDifferences: [], methods: ['a-press', 'b-hold'], transitions: ['press-to-hold'] });
  });

  it.each<[string, TraceRule, ReturnType<typeof check>]>([
    ['time that runs backwards', 'time', edit(patch(at('exit', -1), { tick: 0 }))],
    ['work on a path that does not exist', 'structure', edit(patch(at('start', 0), { path: 'root>nothing' }))],
    ['a trace that claims completion too early', 'structure', edit((trace) => trace.slice(0, at('exit', -1)))],
    ['a node that begins before the one it follows', 'order', edit((trace) => [
      ...trace.slice(0, at('start')),
      { kind: 'start', tick: 0, path: 'root>build', task: 'build' },
      { kind: 'finish', tick: 0, path: 'root>build', task: 'build' },
      ...trace.slice(at('start')),
    ])],
    ['a later method while an earlier one applies', 'method-order', edit((trace) => [{ ...trace[0]!, method: 'b-hold' } as TraceEvent], { ...initial, intel: 1 })],
    ['a method whose preconditions do not hold', 'precondition', edit((trace) => [{ ...trace[0]!, method: 'b-hold' } as TraceEvent])],
    ['work that goes on after a continue condition failed', 'continue-condition', edit((trace) => trace, { ...initial, threat: true })],
    ['a skipped bridge step', 'bridge', edit((trace) => trace.filter((event) => !('task' in event) || event.task !== 'regroup'))],
    ['another arrival state', 'arrival-state', edit(patch(at('enter', 1), { entry: 'midway' }))],
    ['another exit state', 'exit-state', edit(patch(at('exit', 0), { state: 'done' }))],
    ['a method that ignores its open transition', 'interrupt', edit((trace) => [
      ...trace.slice(0, at('exit')),
      { kind: 'start', tick: 1, path: 'root>build', task: 'build' },
    ])],
    ['a method that leaves away from an interrupt point', 'interrupt', edit((trace) => [
      trace[0]!,
      { ...good.trace[at('exit')]!, tick: 0 },
    ])],
    ['a transition that was dropped although it could go on', 'bridge', edit((trace) => [
      ...trace.slice(0, at('exit') + 1),
      { kind: 'drop', tick: 1, path: 'root', transition: 'press-to-hold' },
    ])],
  ])('reports %s', (_name, rule, report) => {
    expect(rules(report)).toContain(rule);
  });

  it('reports a method outside the genome', () => {
    const only = source.genome({ 'root-task': ['a-press'] }, []);
    const report = check(source, only, { initialState: { ...initial, intel: 1 }, trace: [{ ...good.trace[0]!, method: 'b-hold' } as TraceEvent] });
    expect(rules(report)).toContain('selection');
  });

  it('reports work that exceeds the capacity or takes what another branch owns', () => {
    const parallel = world({
      resources: [{ id: 'factory', capacity: 3 }],
      atomics: [
        { id: 'wide', resources: [{ resource: 'factory', amount: 2 }], ownership: ['army'] },
      ],
      methods: [{ methodId: 'm', task: 'root-task', subtasks: [node('x', 'wide'), node('y', 'wide', 'x')] }],
    });
    const trace: TraceEvent[] = [
      { kind: 'enter', tick: 0, path: 'root', task: 'root-task', method: 'm' },
      { kind: 'start', tick: 0, path: 'root>x', task: 'wide' },
      { kind: 'start', tick: 0, path: 'root>y', task: 'wide' },
    ];
    expect(rules(check(parallel, parallel.genome(), { initialState: {}, trace }, 'match-ended'))).toEqual(['order', 'resource']);
    const roomy = world({
      atomics: [{ id: 'wide', ownership: ['army'] }],
      methods: [{ methodId: 'm', task: 'root-task', subtasks: [node('x', 'wide'), node('y', 'wide', 'x')] }],
    });
    expect(rules(check(roomy, roomy.genome(), { initialState: {}, trace }, 'match-ended'))).toEqual(['order', 'ownership']);
  });

  it('counts effects that turned out differently from the model without calling them illegal', () => {
    const report = edit(without(at('facts')), { ...initial, intel: 1 });
    expect(report.problems).toEqual([]);
    expect(report.effectDifferences).toEqual([{ source: 'probe', fact: 'intel', count: 1, declared: 2, observed: 1 }]);
  });
});

import {
  topologicalOrder,
  type AhtnKernel,
  type Genome,
  type MethodLibraryVersion,
  type MethodPackage,
  type RtsCondition,
  type RtsEffect,
  type RtsScalar,
  type RtsTransition,
  type RtsValue,
  type TransitionSetVersion,
} from './contracts';
import { canonicalJson, rtsHash } from './hash';
import { validateGenome } from './l0';

export type WorldFacts = Readonly<Record<string, RtsScalar>>;

export type KernelTraceEvent =
  | { readonly kind: 'method'; readonly task: string; readonly method: string; readonly depth: number }
  | { readonly kind: 'atomic'; readonly task: string; readonly stateHash: string }
  | { readonly kind: 'transition'; readonly transition: string; readonly from: string; readonly to: string }
  | { readonly kind: 'exogenous'; readonly step: number; readonly stateHash: string };

export interface KernelInput {
  readonly library: MethodLibraryVersion;
  readonly transitionSet: TransitionSetVersion;
  readonly genome: Genome;
  readonly initialState: WorldFacts;
  readonly observations?: readonly { readonly afterStep: number; readonly facts: WorldFacts }[];
  readonly maxSteps?: number;
  readonly maxDepth?: number;
}

export interface KernelReplay {
  readonly libraryHash: string;
  readonly transitionSetHash: string;
  readonly genomeHash: string;
  readonly initialState: WorldFacts;
  readonly observations: readonly { readonly afterStep: number; readonly facts: WorldFacts }[];
  readonly limits: { readonly maxSteps: number; readonly maxDepth: number };
  readonly outcome: 'completed' | 'no-applicable-method' | 'step-limit' | 'depth-limit';
  readonly trace: readonly KernelTraceEvent[];
  readonly finalState: WorldFacts;
  readonly replayHash: string;
}

class Halt extends Error {
  constructor(readonly outcome: KernelReplay['outcome']) {
    super(outcome);
  }
}

type Parameters = ReadonlyMap<string, RtsScalar>;

function resolveValue(value: RtsValue, parameters: Parameters): RtsScalar {
  if (typeof value !== 'object') return value;
  const resolved = parameters.get(value.param);
  if (resolved === undefined) throw new TypeError(`parameter "${value.param}" is not declared`);
  return resolved;
}

function holds(condition: RtsCondition, facts: WorldFacts, parameters: Parameters): boolean {
  const actual = facts[condition.fact];
  const expected = resolveValue(condition.value, parameters);
  if (condition.op === 'eq') return actual === expected;
  if (condition.op === 'ne') return actual !== expected;
  if (typeof actual !== 'number' || typeof expected !== 'number') return false;
  return condition.op === 'gte' ? actual >= expected : actual <= expected;
}

function apply(effects: readonly RtsEffect[], facts: WorldFacts, parameters: Parameters): WorldFacts {
  const next: Record<string, RtsScalar> = { ...facts };
  for (const effect of effects) {
    const value = resolveValue(effect.value, parameters);
    if (effect.op === 'set') {
      next[effect.fact] = value;
      continue;
    }
    const current = next[effect.fact] ?? 0;
    if (typeof current !== 'number' || typeof value !== 'number') {
      throw new TypeError(`effect on "${effect.fact}" adds a value that is not a number`);
    }
    next[effect.fact] = current + value;
  }
  return next;
}

function withFacts(facts: WorldFacts, observed: WorldFacts): WorldFacts {
  return { ...facts, ...observed };
}

const NO_PARAMETERS: Parameters = new Map();

export function runKernel(input: KernelInput): KernelReplay {
  const { library, transitionSet, genome, initialState } = input;
  const limits = { maxSteps: input.maxSteps ?? 1_000, maxDepth: input.maxDepth ?? 32 };
  const observations = [...(input.observations ?? [])].toSorted((a, b) => a.afterStep - b.afterStep);
  const report = validateGenome(library, transitionSet, genome);
  if (!report.valid) {
    throw new TypeError(`the genome is not legal, so the kernel did not run: ${report.issues[0]!.message}`);
  }
  const methods = new Map(library.methods.map((method) => [method.methodId, method]));
  const atomics = new Map(library.kernel.atomicTasks.map((task) => [task.id, task]));
  const enabled = new Set(genome.transitions);
  const edges = transitionSet.transitions.filter((edge) => enabled.has(edge.transitionId));
  const trace: KernelTraceEvent[] = [];
  let facts: WorldFacts = initialState;
  let steps = 0;
  let observed = 0;

  const observe = (): void => {
    while (observations[observed] !== undefined && observations[observed]!.afterStep <= steps) {
      facts = withFacts(facts, observations[observed]!.facts);
      trace.push({ kind: 'exogenous', step: steps, stateHash: rtsHash(facts) });
      observed += 1;
    }
  };

  const runAtomic = (task: AhtnKernel['atomicTasks'][number]): boolean => {
    if (!task.preconditions.every((condition) => holds(condition, facts, NO_PARAMETERS))) return false;
    if (steps >= limits.maxSteps) throw new Halt('step-limit');
    steps += 1;
    facts = apply(task.effects, facts, NO_PARAMETERS);
    trace.push({ kind: 'atomic', task: task.id, stateHash: rtsHash(facts) });
    observe();
    return true;
  };

  const leave = (method: MethodPackage): RtsTransition | undefined =>
    edges.find(
      (edge) =>
        edge.fromMethod === method.methodId &&
        edge.guard.every((condition) => holds(condition, facts, NO_PARAMETERS)),
    );

  const runMethod = (method: MethodPackage, depth: number): boolean => {
    const parameters: Parameters = new Map(method.parameters.map((item) => [item.id, item.value]));
    trace.push({ kind: 'method', task: method.task, method: method.methodId, depth });
    const interruptible = new Set(method.interruptPoints);
    for (const node of topologicalOrder(method.subtasks)!) {
      if (!method.continueConditions.every((condition) => holds(condition, facts, parameters))) return false;
      if (!runTask(node.task, depth + 1)) return false;
      if (!interruptible.has(node.id)) continue;
      const edge = leave(method);
      if (edge === undefined) continue;
      if (!edge.bridge.every((task) => runAtomic(atomics.get(task)!))) return false;
      trace.push({ kind: 'transition', transition: edge.transitionId, from: edge.fromMethod, to: edge.toMethod });
      return runMethod(methods.get(edge.toMethod)!, depth);
    }
    facts = apply(method.effects, facts, parameters);
    return true;
  };

  const runTask = (task: string, depth: number): boolean => {
    if (depth > limits.maxDepth) throw new Halt('depth-limit');
    const atomic = atomics.get(task);
    if (atomic !== undefined) return runAtomic(atomic);
    for (const id of genome.methods[task] ?? []) {
      const method = methods.get(id)!;
      const parameters: Parameters = new Map(method.parameters.map((item) => [item.id, item.value]));
      if (!method.preconditions.every((condition) => holds(condition, facts, parameters))) continue;
      if (runMethod(method, depth)) return true;
    }
    return false;
  };

  let outcome: KernelReplay['outcome'];
  try {
    observe();
    outcome = runTask(library.kernel.rootTask, 0) ? 'completed' : 'no-applicable-method';
  } catch (error) {
    if (!(error instanceof Halt)) throw error;
    outcome = error.outcome;
  }
  const content = {
    libraryHash: library.libraryHash,
    transitionSetHash: transitionSet.transitionSetHash,
    genomeHash: genome.genomeHash,
    initialState,
    observations,
    limits,
    outcome,
    trace,
    finalState: facts,
  };
  return { ...content, replayHash: rtsHash(content) };
}

export function verifyReplay(
  replay: KernelReplay,
  source: Pick<KernelInput, 'library' | 'transitionSet' | 'genome'>,
): { readonly ok: boolean; readonly reason?: string } {
  if (
    source.library.libraryHash !== replay.libraryHash ||
    source.transitionSet.transitionSetHash !== replay.transitionSetHash ||
    source.genome.genomeHash !== replay.genomeHash
  ) {
    return { ok: false, reason: 'the replay was recorded with another library, transition set, or genome' };
  }
  const again = runKernel({
    ...source,
    initialState: replay.initialState,
    observations: replay.observations,
    ...replay.limits,
  });
  if (again.replayHash !== replay.replayHash) {
    const index = replay.trace.findIndex(
      (event, position) => canonicalJson(event) !== canonicalJson(again.trace[position] ?? null),
    );
    return {
      ok: false,
      reason: index === -1 ? 'the replay ends differently' : `the replay diverges at event ${String(index)}`,
    };
  }
  return { ok: true };
}

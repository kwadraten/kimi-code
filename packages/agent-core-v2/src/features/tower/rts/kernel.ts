import type { Genome, MethodLibraryVersion, MethodPackage, TransitionSetVersion } from './contracts';
import {
  ABORTED,
  applyEffects,
  bridgePath,
  childPath,
  Execution,
  ROOT_PATH,
  type AtomicTask,
  type Crossing,
  type ExitReason,
  type Frame,
  type RunningTask,
  type Slot,
  type TraceEvent,
  type WorldFacts,
} from './execution';
import { canonicalJson, rtsHash } from './hash';
import { validateGenome } from './l0';

export interface Observation {
  readonly tick: number;
  readonly facts: WorldFacts;
}

export interface KernelInput {
  readonly library: MethodLibraryVersion;
  readonly transitionSet: TransitionSetVersion;
  readonly genome: Genome;
  readonly initialState: WorldFacts;
  readonly observations?: readonly Observation[];
  readonly maxSteps?: number;
  readonly maxDepth?: number;
}

export interface KernelReplay {
  readonly libraryHash: string;
  readonly transitionSetHash: string;
  readonly genomeHash: string;
  readonly initialState: WorldFacts;
  readonly observations: readonly Observation[];
  readonly limits: { readonly maxSteps: number; readonly maxDepth: number };
  readonly outcome: 'completed' | 'no-applicable-method' | 'step-limit' | 'depth-limit' | 'deadlock';
  readonly trace: readonly TraceEvent[];
  readonly finalState: WorldFacts;
  readonly replayHash: string;
}

class Halt extends Error {
  constructor(readonly outcome: KernelReplay['outcome']) {
    super(outcome);
  }
}

class Kernel {
  readonly run: Execution;
  readonly trace: TraceEvent[] = [];
  private readonly atomicIds: ReadonlySet<string>;
  private readonly slots = new Map<string, Slot>();
  private readonly finishAt = new Map<string, number>();
  private tick = 0;
  private steps = 0;

  constructor(
    input: KernelInput,
    private readonly limits: KernelReplay['limits'],
    private readonly observations: readonly Observation[],
  ) {
    const { library, transitionSet, genome, initialState } = input;
    this.run = new Execution(library, transitionSet, genome, initialState);
    this.atomicIds = new Set(library.kernel.atomicTasks.map((task) => task.id));
    this.open({ path: ROOT_PATH, task: library.kernel.rootTask, depth: 0, parent: undefined, node: undefined });
  }

  play(): void {
    let observed = 0;
    const observe = (): void => {
      while (this.observations[observed] !== undefined && this.observations[observed]!.tick <= this.tick) {
        this.change({ ...this.run.facts, ...this.observations[observed]!.facts });
        observed += 1;
      }
    };
    observe();
    while (true) {
      while (this.advance());
      if (this.idle()) return;
      if (this.run.running.size === 0) throw new Halt('deadlock');
      this.tick = Math.min(...this.finishAt.values(), this.observations[observed]?.tick ?? Infinity);
      const due = [...this.finishAt].filter(([, at]) => at === this.tick).map(([path]) => path);
      const finished = due.toSorted().map((path) => this.finish(path));
      observe();
      for (const { parent, node } of finished) this.run.complete(parent, node);
    }
  }

  private idle(): boolean {
    return this.run.frames.size === 0 && this.slots.size === 0 && this.run.crossings.size === 0;
  }

  private advance(): boolean {
    const frames = [...this.run.frames.values()].toSorted((a, b) => a.depth - b.depth);
    const broken = frames.find((frame) => !this.run.mayContinue(frame.method));
    if (broken !== undefined) {
      this.abandon(broken, 'continue-failed');
      return true;
    }
    return (
      [...this.run.crossings.keys()].some((path) => this.cross(path)) ||
      frames.some((frame) => this.settle(frame)) ||
      [...this.slots.values()].some((slot) => this.decompose(slot)) ||
      frames.some((frame) => !frame.interrupted && this.run.ready(frame).some((node) => this.begin(frame, node)))
    );
  }

  private settle(frame: Frame): boolean {
    if (frame.interrupted && frame.active.size === 0) {
      const edge = this.run.openEdge(frame.method);
      if (edge === undefined) {
        frame.interrupted = false;
        return true;
      }
      this.leave(frame, 'transition', edge.exitState, edge.transitionId);
      const { path, task, depth, parent, node } = frame;
      this.run.crossings.set(path, { path, task, depth, parent, node, edge, step: 0 });
      return true;
    }
    if (!this.run.finished(frame)) return false;
    this.leave(frame, 'completed', frame.method.exitStates[0]!);
    this.change(applyEffects(frame.method.effects, this.run.facts, frame.method));
    this.run.complete(frame.parent, frame.node);
    return true;
  }

  private cross(path: string): boolean {
    const crossing = this.run.crossings.get(path)!;
    const step = bridgePath(path, crossing.step);
    if (this.run.running.has(step)) return false;
    const { edge } = crossing;
    const task = edge.bridge[crossing.step];
    if (task !== undefined) return this.launch(step, this.run.atomics.get(task)!) ?? this.drop(crossing);
    const method = this.run.methods.get(edge.toMethod)!;
    if (!this.run.methodReady(method)) return this.drop(crossing);
    if (this.run.blocker(path, method) !== undefined) return false;
    this.enter(crossing, method, edge.transitionId, edge.arrivalState);
    return true;
  }

  private drop(crossing: Crossing): boolean {
    this.run.crossings.delete(crossing.path);
    this.trace.push({ kind: 'drop', tick: this.tick, path: crossing.path, transition: crossing.edge.transitionId });
    this.open(crossing);
    return true;
  }

  private open(slot: Slot): void {
    if (slot.depth > this.limits.maxDepth) throw new Halt('depth-limit');
    const { path, task, depth, parent, node } = slot;
    this.slots.set(path, { path, task, depth, parent, node });
  }

  private decompose(slot: Slot): boolean {
    const method = this.run.choose(slot);
    if (method === undefined) {
      this.slots.delete(slot.path);
      this.fail(slot.parent);
      return true;
    }
    if (this.run.blocker(slot.path, method) !== undefined) return false;
    this.enter(slot, method);
    return true;
  }

  private begin(frame: Frame, node: { readonly id: string; readonly task: string }): boolean {
    const path = childPath(frame.path, node.id);
    if (!this.atomicIds.has(node.task)) {
      frame.active.add(node.id);
      this.open({ path, task: node.task, depth: frame.depth + 1, parent: frame, node: node.id });
      return true;
    }
    const started = this.launch(path, this.run.atomics.get(node.task)!, frame, node.id);
    if (started !== undefined) return started;
    this.fail(frame);
    return true;
  }

  private launch(path: string, task: AtomicTask, parent?: Frame, node?: string): boolean | undefined {
    if (!this.run.taskReady(task)) return undefined;
    if (this.run.blocker(path, task) !== undefined) return false;
    if (this.steps >= this.limits.maxSteps) throw new Halt('step-limit');
    this.steps += 1;
    this.run.start(path, task, parent, node);
    this.finishAt.set(path, this.tick + (task.duration ?? 1));
    this.trace.push({ kind: 'start', tick: this.tick, path, task: task.id });
    return true;
  }

  private finish(path: string): RunningTask {
    this.finishAt.delete(path);
    const stopped = this.run.stop(path);
    this.trace.push({ kind: 'finish', tick: this.tick, path, task: stopped.task.id });
    this.change(applyEffects(stopped.task.effects, this.run.facts));
    for (const crossing of this.run.crossings.values()) {
      if (bridgePath(crossing.path, crossing.step) === path) crossing.step += 1;
    }
    return stopped;
  }

  private enter(slot: Slot, method: MethodPackage, via?: string, entry?: string): void {
    this.slots.delete(slot.path);
    const { path, task, depth, parent, node } = slot;
    this.run.enter({ path, task, depth, parent, node }, method, entry);
    this.trace.push({
      kind: 'enter',
      tick: this.tick,
      path,
      task,
      method: method.methodId,
      ...(via === undefined ? {} : { via, entry }),
    });
  }

  private leave(frame: Frame, reason: ExitReason, state: string, transition?: string): void {
    this.run.exit(frame);
    this.trace.push({
      kind: 'exit',
      tick: this.tick,
      path: frame.path,
      method: frame.method.methodId,
      state,
      reason,
      ...(transition === undefined ? {} : { transition }),
    });
  }

  private abandon(frame: Frame, reason: ExitReason): void {
    const under = (path: string): boolean => this.run.below(path, frame.path);
    for (const path of [...this.run.running.keys()].filter(under)) {
      this.finishAt.delete(path);
      this.trace.push({ kind: 'cancel', tick: this.tick, path, task: this.run.stop(path).task.id });
    }
    for (const path of [...this.slots.keys()].filter(under)) this.slots.delete(path);
    const inner = [...this.run.frames.values()].filter((item) => under(item.path));
    for (const item of inner.toSorted((a, b) => b.depth - a.depth)) this.leave(item, 'abandoned', ABORTED);
    this.leave(frame, reason, ABORTED);
    this.open(frame);
  }

  private fail(parent: Frame | undefined): void {
    if (parent === undefined) throw new Halt('no-applicable-method');
    this.abandon(parent, 'subtask-failed');
  }

  private change(next: WorldFacts): void {
    const changed = Object.fromEntries(Object.entries(next).filter(([fact, value]) => this.run.facts[fact] !== value));
    if (Object.keys(changed).length === 0) return;
    this.run.facts = next;
    this.trace.push({ kind: 'facts', tick: this.tick, changed });
  }
}

export function runKernel(input: KernelInput): KernelReplay {
  const { library, transitionSet, genome, initialState } = input;
  const limits = { maxSteps: input.maxSteps ?? 1_000, maxDepth: input.maxDepth ?? 32 };
  const observations = [...(input.observations ?? [])].toSorted((a, b) => a.tick - b.tick);
  const report = validateGenome(library, transitionSet, genome);
  if (!report.valid) {
    throw new TypeError(`the genome is not legal, so the kernel did not run: ${report.issues[0]!.message}`);
  }
  const kernel = new Kernel(input, limits, observations);
  let outcome: KernelReplay['outcome'] = 'completed';
  try {
    kernel.play();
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
    trace: kernel.trace,
    finalState: kernel.run.facts,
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

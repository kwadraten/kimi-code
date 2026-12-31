import { z } from 'zod';

import {
  EvidenceBindingSchema,
  RtsHashSchema,
  RtsIdSchema,
  type Genome,
  type MethodLibraryVersion,
  type MethodPackage,
  type RtsScalar,
  type TransitionSetVersion,
} from './contracts';
import {
  ABORTED,
  applyEffects,
  childPath,
  ENTRY_START,
  Execution,
  ROOT_PATH,
  splitPath,
  TraceEventSchema,
  WorldFactsSchema,
  type Frame,
  type TraceEvent,
  type WorldFacts,
} from './execution';

export const RuntimeTraceSchema = z
  .object({
    initialState: WorldFactsSchema,
    outcome: z.enum(['completed', 'match-ended']),
    trace: z.array(TraceEventSchema).min(1),
  })
  .strict();
export type RuntimeTrace = z.infer<typeof RuntimeTraceSchema>;

export const TRACE_RULES = [
  'time',
  'structure',
  'order',
  'selection',
  'method-order',
  'precondition',
  'continue-condition',
  'resource',
  'ownership',
  'interrupt',
  'exit-state',
  'bridge',
  'arrival-state',
] as const;
export type TraceRule = (typeof TRACE_RULES)[number];

const TraceProblemSchema = z
  .object({ event: z.number().int().min(0), rule: z.enum(TRACE_RULES), message: z.string() })
  .strict();
export type TraceProblem = z.infer<typeof TraceProblemSchema>;

const ScalarSchema = z.union([z.string(), z.number(), z.boolean()]);
const EffectDifferenceSchema = z
  .object({
    source: RtsIdSchema,
    fact: RtsIdSchema,
    count: z.number().int().min(1),
    declared: ScalarSchema,
    observed: ScalarSchema.nullable(),
  })
  .strict();
export type EffectDifference = z.infer<typeof EffectDifferenceSchema>;

export interface ConformanceReport {
  readonly problems: readonly TraceProblem[];
  readonly effectDifferences: readonly EffectDifference[];
  readonly methods: readonly string[];
  readonly transitions: readonly string[];
  readonly events: number;
}

export const ConformanceRecordSchema = z
  .object({
    at: z.string(),
    binding: EvidenceBindingSchema,
    traceHash: RtsHashSchema,
    problems: z.array(TraceProblemSchema),
    effectDifferences: z.array(EffectDifferenceSchema),
    methods: z.array(RtsIdSchema),
    transitions: z.array(RtsIdSchema),
    events: z.number().int().min(1),
  })
  .strict();
export type ConformanceRecord = z.infer<typeof ConformanceRecordSchema>;

class Broken extends Error {}

class Checker {
  readonly problems: TraceProblem[] = [];
  readonly differences = new Map<string, EffectDifference>();
  readonly methods = new Set<string>();
  readonly transitions = new Set<string>();
  private readonly run: Execution;
  private index = 0;
  private tick = 0;
  private rootDone = false;
  private predicted: WorldFacts | undefined;
  private readonly touched = new Map<string, string>();
  private readonly settled: { readonly parent: Frame; readonly node: string }[] = [];

  constructor(
    private readonly library: MethodLibraryVersion,
    transitionSet: TransitionSetVersion,
    genome: Genome,
    private readonly source: RuntimeTrace,
  ) {
    this.run = new Execution(library, transitionSet, genome, source.initialState);
  }

  check(): void {
    try {
      for (const [index, event] of this.source.trace.entries()) {
        this.index = index;
        if (event.tick < this.tick) this.report('time', `tick ${String(event.tick)} comes after tick ${String(this.tick)}`);
        this.tick = event.tick;
        this.step(event);
      }
      this.flush();
      if (this.source.outcome === 'completed' && !this.rootDone) {
        this.report('structure', 'the trace says it completed, but the root task did not finish');
      }
    } catch (error) {
      if (!(error instanceof Broken)) throw error;
    }
  }

  private report(rule: TraceRule, message: string): void {
    this.problems.push({ event: this.index, rule, message });
  }

  private broken(message: string): never {
    this.report('structure', message);
    throw new Broken();
  }

  private step(event: TraceEvent): void {
    if (event.kind !== 'facts' && event.kind !== 'finish') this.flush();
    switch (event.kind) {
      case 'facts':
        this.run.facts = { ...this.run.facts, ...event.changed };
        return;
      case 'enter':
        this.enter(event);
        return;
      case 'start':
        this.start(event);
        return;
      case 'finish':
        this.finish(event);
        return;
      case 'cancel':
        if (this.run.running.get(event.path)?.task.id !== event.task) this.broken(`${event.path} is not running "${event.task}"`);
        this.run.stop(event.path);
        return;
      case 'drop':
        this.drop(event);
        return;
      case 'exit':
        this.exit(event);
        return;
    }
  }

  private drop(event: Extract<TraceEvent, { kind: 'drop' }>): void {
    if (this.run.crossings.get(event.path)?.edge.transitionId !== event.transition) {
      this.broken(`${event.path} is not crossing "${event.transition}"`);
    }
    if (this.canCross(event.path)) this.report('bridge', `transition "${event.transition}" was dropped although it can go on`);
    this.run.crossings.delete(event.path);
  }

  private predict(source: string, before: WorldFacts, after: WorldFacts, facts: readonly string[]): void {
    this.predicted = { ...before, ...after };
    for (const fact of facts) this.touched.set(fact, source);
  }

  private flush(): void {
    this.compareEffects();
    for (const { parent, node } of this.settled.splice(0)) this.run.complete(parent, node);
  }

  private compareEffects(): void {
    const { predicted } = this;
    if (predicted === undefined) return;
    for (const [fact, source] of this.touched) {
      const declared = predicted[fact] as RtsScalar;
      const observed = this.run.facts[fact];
      if (observed === declared) continue;
      const key = `${source} ${fact}`;
      const known = this.differences.get(key);
      this.differences.set(key, known === undefined
        ? { source, fact, count: 1, declared, observed: observed ?? null }
        : { ...known, count: known.count + 1 });
    }
    this.predicted = undefined;
    this.touched.clear();
  }

  private context(frame: Frame | undefined, what: string): void {
    for (let item = frame; item !== undefined; item = item.parent) {
      if (!this.run.mayContinue(item.method)) {
        this.report('continue-condition', `${what} began although "${item.method.methodId}" may no longer continue`);
      }
    }
    if (frame?.interrupted !== true) return;
    if (this.run.openEdge(frame.method) === undefined) frame.interrupted = false;
    else this.report('interrupt', `${what} began although "${frame.method.methodId}" must take its open transition first`);
  }

  private node(path: string, task: string): { readonly parent: Frame; readonly node: string } {
    const { parent, node } = splitPath(path);
    const frame = parent === undefined ? undefined : this.run.frames.get(parent);
    const found = frame?.method.subtasks.find((item) => item.id === node);
    if (frame === undefined || found === undefined) return this.broken(`${path} is not a node of a running method`);
    if (found.task !== task) this.report('structure', `${path} runs "${task}" instead of "${found.task}"`);
    if (frame.done.has(node)) this.report('order', `${path} runs again after it finished`);
    const waiting = found.after.filter((dep) => !frame.done.has(dep));
    if (waiting.length > 0) this.report('order', `${path} began before ${waiting.join(', ')} finished`);
    return { parent: frame, node };
  }

  private enter(event: Extract<TraceEvent, { kind: 'enter' }>): void {
    const { path, task, via } = event;
    if (this.run.frames.has(path)) this.broken(`${path} already runs a method`);
    const method = this.run.methods.get(event.method);
    if (method === undefined || method.task !== task) return this.broken(`"${event.method}" is not a method of "${task}"`);
    const what = `method "${event.method}"`;
    const root = path === ROOT_PATH;
    if (root && (task !== this.library.kernel.rootTask || this.rootDone)) this.broken(`${path} cannot start "${task}"`);
    const place = root ? undefined : this.node(path, task);
    if (this.run.genome.methods[task]?.includes(method.methodId) !== true) {
      this.report('selection', `${what} is not selected by the genome`);
    }
    if (!this.run.methodReady(method)) this.report('precondition', `${what} began without its preconditions`);
    this.context(place?.parent, what);
    const crossing = this.run.crossings.get(path);
    if (via === undefined) {
      if (crossing !== undefined) this.report('bridge', `${what} began before the end of transition "${crossing.edge.transitionId}"`);
      const first = this.run.choose({ path, task });
      if (first !== undefined && first !== method) {
        this.report('method-order', `${what} began although "${first.methodId}" comes first and applies`);
      }
    } else if (crossing?.edge.transitionId !== via || crossing.step < crossing.edge.bridge.length || crossing.edge.toMethod !== method.methodId) {
      this.report('bridge', `${what} did not arrive through all of transition "${via}"`);
    } else if (event.entry !== crossing.edge.arrivalState) {
      this.report('arrival-state', `transition "${via}" arrives in "${crossing.edge.arrivalState}", not "${event.entry ?? ENTRY_START}"`);
    }
    this.claimable(path, method, what);
    this.methods.add(method.methodId);
    this.run.enter(
      { path, task, depth: (place?.parent.depth ?? -1) + 1, parent: place?.parent, node: place?.node },
      method,
      event.entry,
    );
  }

  private canCross(path: string): boolean {
    const { edge, step } = this.run.crossings.get(path)!;
    const next = edge.bridge[step];
    return next === undefined
      ? this.run.methodReady(this.run.methods.get(edge.toMethod)!)
      : this.run.taskReady(this.run.atomics.get(next)!);
  }

  private claimable(path: string, claims: Pick<MethodPackage, 'resources' | 'ownership'>, what: string): void {
    const blocker = this.run.blocker(path, claims);
    if (blocker !== undefined) this.report(blocker.rule, `${what} ${blocker.message}`);
  }

  private start(event: Extract<TraceEvent, { kind: 'start' }>): void {
    const { path } = event;
    const task = this.run.atomics.get(event.task);
    if (task === undefined) return this.broken(`"${event.task}" is not an atomic task of the kernel`);
    if (this.run.running.has(path)) this.broken(`${path} is already running`);
    const what = `task "${event.task}"`;
    const { parent, bridgeStep } = splitPath(path);
    let place: { readonly parent: Frame; readonly node: string } | undefined;
    if (bridgeStep === undefined) {
      place = this.node(path, event.task);
      this.context(place.parent, what);
    } else {
      const crossing = this.run.crossings.get(parent!);
      if (crossing === undefined) return this.broken(`${path} bridges a transition that did not start`);
      if (crossing.step !== bridgeStep || crossing.edge.bridge[bridgeStep] !== event.task) {
        this.report('bridge', `${what} is not step ${String(crossing.step)} of transition "${crossing.edge.transitionId}"`);
      }
    }
    if (!this.run.taskReady(task)) this.report('precondition', `${what} began without its preconditions`);
    this.claimable(path, task, what);
    this.run.start(path, task, place?.parent, place?.node);
  }

  private finish(event: Extract<TraceEvent, { kind: 'finish' }>): void {
    if (this.run.running.get(event.path)?.task.id !== event.task) this.broken(`${event.path} is not running "${event.task}"`);
    const { task, parent, node } = this.run.stop(event.path);
    const before = this.predicted ?? this.run.facts;
    this.predict(task.id, before, applyEffects(task.effects, before), task.effects.map((effect) => effect.fact));
    if (parent !== undefined) this.settled.push({ parent, node: node! });
    const { parent: outer, bridgeStep } = splitPath(event.path);
    if (bridgeStep !== undefined) this.run.crossings.get(outer!)!.step += 1;
  }

  private exit(event: Extract<TraceEvent, { kind: 'exit' }>): void {
    const frame = this.run.frames.get(event.path);
    if (frame?.method.methodId !== event.method) return this.broken(`${event.path} does not run "${event.method}"`);
    const what = `method "${event.method}"`;
    const inside = [...this.run.running.keys(), ...this.run.frames.keys()].filter((path) => this.run.below(path, event.path));
    if (inside.length > 0) this.broken(`${what} left while ${inside[0]!} still runs`);
    const expected = this.exitState(event, frame, what);
    if (expected !== undefined && event.state !== expected) {
      this.report('exit-state', `${what} left in state "${event.state}", not "${expected}"`);
    }
    this.run.exit(frame);
    if (event.reason === 'completed') {
      const { effects } = frame.method;
      this.predict(frame.method.methodId, this.run.facts, applyEffects(effects, this.run.facts, frame.method), effects.map((effect) => effect.fact));
      if (frame.parent === undefined) this.rootDone = true;
      else this.settled.push({ parent: frame.parent, node: frame.node! });
    }
  }

  private exitState(event: Extract<TraceEvent, { kind: 'exit' }>, frame: Frame, what: string): string | undefined {
    switch (event.reason) {
      case 'completed':
        if (!this.run.finished(frame)) this.report('order', `${what} completed with unfinished nodes`);
        return frame.method.exitStates[0];
      case 'transition': {
        const edge = this.run.edge(event.transition ?? '');
        if (edge === undefined || edge.fromMethod !== event.method) {
          return this.broken(`${what} left through "${event.transition ?? ''}", which the genome does not enable for it`);
        }
        if (!frame.interrupted || frame.active.size > 0) {
          this.report('interrupt', `${what} left away from an interrupt point`);
        }
        const open = this.run.openEdge(frame.method);
        if (open !== edge) this.report('precondition', `the guard of transition "${edge.transitionId}" does not hold first`);
        const { path, task, depth, parent, node } = frame;
        this.run.crossings.set(path, { path, task, depth, parent, node, edge, step: 0 });
        this.transitions.add(edge.transitionId);
        return edge.exitState;
      }
      case 'continue-failed':
        if (this.run.mayContinue(frame.method)) this.report('continue-condition', `${what} gave up although it may continue`);
        return ABORTED;
      case 'subtask-failed':
        if (!this.stuck(frame)) this.report('precondition', `${what} gave up although every ready node can begin`);
        return ABORTED;
      case 'abandoned':
        return ABORTED;
    }
  }

  private stuck(frame: Frame): boolean {
    const open = frame.method.subtasks.filter(
      (node) => !frame.done.has(node.id) && node.after.every((dep) => frame.done.has(dep)) && !this.run.running.has(childPath(frame.path, node.id)),
    );
    return open.some((node) => {
      const task = this.run.atomics.get(node.task);
      return task === undefined
        ? this.run.choose({ path: childPath(frame.path, node.id), task: node.task }) === undefined
        : !this.run.taskReady(task);
    });
  }
}

export function checkRuntimeTrace(
  library: MethodLibraryVersion,
  transitionSet: TransitionSetVersion,
  genome: Genome,
  source: RuntimeTrace,
): ConformanceReport {
  const checker = new Checker(library, transitionSet, genome, source);
  checker.check();
  return {
    problems: checker.problems,
    effectDifferences: [...checker.differences.values()],
    methods: [...checker.methods].toSorted(),
    transitions: [...checker.transitions].toSorted(),
    events: source.trace.length,
  };
}

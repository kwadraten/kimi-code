import { z } from 'zod';

import {
  RtsIdSchema,
  topologicalOrder,
  type AhtnKernel,
  type Genome,
  type MethodLibraryVersion,
  type MethodPackage,
  type NetworkNode,
  type ResourceDemand,
  type RtsCondition,
  type RtsEffect,
  type RtsScalar,
  type RtsTransition,
  type RtsValue,
  type TransitionSetVersion,
} from './contracts';

export const WorldFactsSchema = z.record(RtsIdSchema, z.union([z.string(), z.number(), z.boolean()]));
export type WorldFacts = Readonly<Record<string, RtsScalar>>;

const TickSchema = z.number().int().min(0);
const PathSchema = z.string().min(1);

export const EXIT_REASONS = ['completed', 'transition', 'continue-failed', 'subtask-failed', 'abandoned'] as const;
export type ExitReason = (typeof EXIT_REASONS)[number];

export const TraceEventSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('facts'), tick: TickSchema, changed: WorldFactsSchema }).strict(),
  z
    .object({
      kind: z.literal('enter'),
      tick: TickSchema,
      path: PathSchema,
      task: RtsIdSchema,
      method: RtsIdSchema,
      via: RtsIdSchema.optional(),
      entry: RtsIdSchema.optional(),
    })
    .strict(),
  z.object({ kind: z.literal('start'), tick: TickSchema, path: PathSchema, task: RtsIdSchema }).strict(),
  z.object({ kind: z.literal('finish'), tick: TickSchema, path: PathSchema, task: RtsIdSchema }).strict(),
  z.object({ kind: z.literal('cancel'), tick: TickSchema, path: PathSchema, task: RtsIdSchema }).strict(),
  z.object({ kind: z.literal('drop'), tick: TickSchema, path: PathSchema, transition: RtsIdSchema }).strict(),
  z
    .object({
      kind: z.literal('exit'),
      tick: TickSchema,
      path: PathSchema,
      method: RtsIdSchema,
      state: RtsIdSchema,
      reason: z.enum(EXIT_REASONS),
      transition: RtsIdSchema.optional(),
    })
    .strict(),
]);
export type TraceEvent = z.infer<typeof TraceEventSchema>;

export const ROOT_PATH = 'root';
export const ENTRY_START = 'start';
export const ABORTED = 'aborted';
const SEPARATOR = '>';
const BRIDGE_MARK = '~';

export type AtomicTask = AhtnKernel['atomicTasks'][number];
type Parameters = ReadonlyMap<string, RtsScalar>;

interface Claims {
  readonly resources: readonly ResourceDemand[];
  readonly ownership: readonly string[];
}

export interface Frame {
  readonly path: string;
  readonly task: string;
  readonly depth: number;
  readonly parent: Frame | undefined;
  readonly node: string | undefined;
  readonly method: MethodPackage;
  readonly done: Set<string>;
  readonly active: Set<string>;
  interrupted: boolean;
}

export interface RunningTask {
  readonly path: string;
  readonly task: AtomicTask;
  readonly parent: Frame | undefined;
  readonly node: string | undefined;
}

export interface Slot {
  readonly path: string;
  readonly task: string;
  readonly depth: number;
  readonly parent: Frame | undefined;
  readonly node: string | undefined;
}

export interface Crossing extends Slot {
  readonly edge: RtsTransition;
  step: number;
}

export function childPath(path: string, node: string): string {
  return `${path}${SEPARATOR}${node}`;
}

export function bridgePath(path: string, step: number): string {
  return childPath(path, `${BRIDGE_MARK}${String(step)}`);
}

export function splitPath(path: string): { readonly parent: string | undefined; readonly node: string; readonly bridgeStep: number | undefined } {
  const at = path.lastIndexOf(SEPARATOR);
  const node = path.slice(at + 1);
  return {
    parent: at === -1 ? undefined : path.slice(0, at),
    node,
    bridgeStep: node.startsWith(BRIDGE_MARK) ? Number(node.slice(1)) : undefined,
  };
}

function resolveValue(value: RtsValue, parameters: Parameters): RtsScalar {
  if (typeof value !== 'object') return value;
  const resolved = parameters.get(value.param);
  if (resolved === undefined) throw new TypeError(`parameter "${value.param}" is not declared`);
  return resolved;
}

function parametersOf(method: MethodPackage): Parameters {
  return new Map(method.parameters.map((item) => [item.id, item.value]));
}

const NO_PARAMETERS: Parameters = new Map();

function holds(condition: RtsCondition, facts: WorldFacts, parameters: Parameters): boolean {
  const actual = facts[condition.fact];
  const expected = resolveValue(condition.value, parameters);
  if (condition.op === 'eq') return actual === expected;
  if (condition.op === 'ne') return actual !== expected;
  if (typeof actual !== 'number' || typeof expected !== 'number') return false;
  return condition.op === 'gte' ? actual >= expected : actual <= expected;
}

export function applyEffects(effects: readonly RtsEffect[], facts: WorldFacts, method?: MethodPackage): WorldFacts {
  const parameters = method === undefined ? NO_PARAMETERS : parametersOf(method);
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

export class Execution {
  facts: WorldFacts;
  readonly frames = new Map<string, Frame>();
  readonly running = new Map<string, RunningTask>();
  readonly crossings = new Map<string, Crossing>();
  readonly atomics: ReadonlyMap<string, AtomicTask>;
  readonly methods: ReadonlyMap<string, MethodPackage>;
  private readonly capacity: ReadonlyMap<string, number>;
  private readonly edges: readonly RtsTransition[];
  private readonly tried = new Map<string, Set<string>>();
  private readonly claims = new Map<string, Claims>();
  private readonly owners = new Map<string, string[]>();

  constructor(
    library: MethodLibraryVersion,
    transitionSet: TransitionSetVersion,
    readonly genome: Genome,
    initialState: WorldFacts,
  ) {
    const enabled = new Set(genome.transitions);
    this.facts = initialState;
    this.atomics = new Map(library.kernel.atomicTasks.map((task) => [task.id, task]));
    this.methods = new Map(library.methods.map((method) => [method.methodId, method]));
    this.capacity = new Map(library.kernel.resources.map((resource) => [resource.id, resource.capacity]));
    this.edges = transitionSet.transitions.filter((edge) => enabled.has(edge.transitionId));
  }

  taskReady(task: AtomicTask): boolean {
    return task.preconditions.every((condition) => holds(condition, this.facts, NO_PARAMETERS));
  }

  methodReady(method: MethodPackage): boolean {
    const parameters = parametersOf(method);
    return method.preconditions.every((condition) => holds(condition, this.facts, parameters));
  }

  mayContinue(method: MethodPackage): boolean {
    const parameters = parametersOf(method);
    return method.continueConditions.every((condition) => holds(condition, this.facts, parameters));
  }

  choose(slot: Pick<Slot, 'task' | 'path'>): MethodPackage | undefined {
    const tried = this.tried.get(slot.path);
    return (this.genome.methods[slot.task] ?? [])
      .filter((id) => tried?.has(id) !== true)
      .map((id) => this.methods.get(id)!)
      .find((method) => this.methodReady(method));
  }

  openEdge(method: MethodPackage): RtsTransition | undefined {
    return this.edges.find(
      (edge) =>
        edge.fromMethod === method.methodId &&
        edge.guard.every((condition) => holds(condition, this.facts, NO_PARAMETERS)),
    );
  }

  edge(id: string): RtsTransition | undefined {
    return this.edges.find((edge) => edge.transitionId === id);
  }

  blocker(path: string, claims: Claims): { readonly rule: 'resource' | 'ownership'; readonly message: string } | undefined {
    for (const { resource, amount } of claims.resources) {
      const free = (this.capacity.get(resource) ?? 0) - this.used(resource);
      if (amount > free) {
        return { rule: 'resource', message: `needs ${String(amount)} of "${resource}", but ${String(free)} is free` };
      }
    }
    for (const claim of claims.ownership) {
      const owner = this.owners.get(claim)?.at(-1);
      if (owner !== undefined && !path.startsWith(`${owner}${SEPARATOR}`)) {
        return { rule: 'ownership', message: `needs to own "${claim}", which ${owner} owns` };
      }
    }
    return undefined;
  }

  ready(frame: Frame): NetworkNode[] {
    return topologicalOrder(frame.method.subtasks)!.filter(
      (node) => !frame.done.has(node.id) && !frame.active.has(node.id) && node.after.every((dep) => frame.done.has(dep)),
    );
  }

  finished(frame: Frame): boolean {
    return frame.active.size === 0 && frame.method.subtasks.every((node) => frame.done.has(node.id));
  }

  enter(slot: Slot, method: MethodPackage, entry?: string): Frame {
    const satisfied = method.entryStates?.find((state) => state.id === entry)?.completed ?? [];
    const frame: Frame = {
      ...slot,
      method,
      done: new Set(satisfied),
      active: new Set(),
      interrupted: false,
    };
    slot.parent?.active.add(slot.node!);
    this.crossings.delete(slot.path);
    this.frames.set(slot.path, frame);
    this.tried.set(slot.path, new Set([...(this.tried.get(slot.path) ?? []), method.methodId]));
    this.claim(slot.path, method);
    return frame;
  }

  start(path: string, task: AtomicTask, parent?: Frame, node?: string): void {
    if (parent !== undefined && node !== undefined) parent.active.add(node);
    this.running.set(path, { path, task, parent, node });
    this.claim(path, task);
  }

  stop(path: string): RunningTask {
    const task = this.running.get(path)!;
    this.running.delete(path);
    this.release(path);
    return task;
  }

  complete(parent: Frame | undefined, node: string | undefined): void {
    if (parent === undefined || node === undefined) return;
    parent.active.delete(node);
    parent.done.add(node);
    this.tried.delete(childPath(parent.path, node));
    if (parent.method.interruptPoints.includes(node) && this.openEdge(parent.method) !== undefined) {
      parent.interrupted = true;
    }
  }

  exit(frame: Frame): void {
    this.frames.delete(frame.path);
    this.release(frame.path);
    for (const path of this.tried.keys()) if (this.below(path, frame.path)) this.tried.delete(path);
    for (const path of this.crossings.keys()) if (this.below(path, frame.path)) this.crossings.delete(path);
  }

  below(path: string, ancestor: string): boolean {
    return path.startsWith(`${ancestor}${SEPARATOR}`);
  }

  private used(resource: string): number {
    let total = 0;
    for (const claims of this.claims.values()) {
      for (const demand of claims.resources) if (demand.resource === resource) total += demand.amount;
    }
    return total;
  }

  private claim(path: string, claims: Claims): void {
    this.claims.set(path, { resources: claims.resources, ownership: claims.ownership });
    for (const claim of claims.ownership) this.owners.set(claim, [...(this.owners.get(claim) ?? []), path]);
  }

  private release(path: string): void {
    for (const claim of this.claims.get(path)?.ownership ?? []) {
      this.owners.set(claim, this.owners.get(claim)!.filter((owner) => owner !== path));
    }
    this.claims.delete(path);
  }
}

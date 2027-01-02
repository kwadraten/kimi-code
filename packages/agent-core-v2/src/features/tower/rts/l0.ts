import {
  createGenome,
  isGenomeIntact,
  type AhtnKernel,
  type EvidenceBody,
  type Genome,
  type MethodLibraryVersion,
  type MethodPackage,
  type NetworkNode,
  type ResourceDemand,
  type RtsTransition,
  type TransitionSetVersion,
} from './contracts';
import { ENTRY_START } from './execution';
import { sortedUnique } from './hash';

export type L0IssueCode =
  | 'hash-mismatch'
  | 'library-mismatch'
  | 'unknown-task'
  | 'unknown-method'
  | 'interface-mismatch'
  | 'missing-decomposition'
  | 'unreachable-task'
  | 'dead-loop'
  | 'missing-dependency'
  | 'unsatisfiable-condition'
  | 'resource-conflict'
  | 'ownership-conflict'
  | 'illegal-transition';

export interface L0Issue {
  readonly code: L0IssueCode;
  readonly message: string;
  readonly task?: string;
  readonly method?: string;
  readonly transition?: string;
}

export interface L0Report {
  readonly valid: boolean;
  readonly issues: readonly L0Issue[];
}

type Selection = Map<string, string[]>;

interface Demand {
  readonly resources: ReadonlyMap<string, number>;
  readonly ownership: ReadonlySet<string>;
}

class Structure {
  readonly methods: ReadonlyMap<string, MethodPackage>;
  readonly atomic: ReadonlyMap<string, AhtnKernel['atomicTasks'][number]>;
  readonly compound: ReadonlyMap<string, AhtnKernel['compoundTasks'][number]>;
  readonly capacity: ReadonlyMap<string, number>;
  private readonly demands = new Map<string, Demand>();
  private cutCycles = 0;
  private enabled: readonly RtsTransition[] = [];

  constructor(
    readonly library: MethodLibraryVersion,
    readonly transitionSet: TransitionSetVersion,
  ) {
    const { kernel } = library;
    this.methods = new Map(library.methods.map((method) => [method.methodId, method]));
    this.atomic = new Map(kernel.atomicTasks.map((task) => [task.id, task]));
    this.compound = new Map(kernel.compoundTasks.map((task) => [task.id, task]));
    this.capacity = new Map(kernel.resources.map((resource) => [resource.id, resource.capacity]));
  }

  enable(transitions: readonly string[]): void {
    const enabled = new Set(transitions);
    this.enabled = this.transitionSet.transitions.filter((edge) => enabled.has(edge.transitionId));
    this.demands.clear();
  }

  chosen(selection: Selection, task: string): MethodPackage[] {
    return (selection.get(task) ?? []).flatMap((id) => {
      const method = this.methods.get(id);
      return method === undefined || method.task !== task ? [] : [method];
    });
  }

  reachable(selection: Selection): Set<string> {
    const seen = new Set<string>();
    const pending = [this.library.kernel.rootTask];
    while (pending.length > 0) {
      const task = pending.pop()!;
      if (seen.has(task) || !this.compound.has(task)) continue;
      seen.add(task);
      for (const method of this.chosen(selection, task)) {
        for (const node of method.subtasks) pending.push(node.task);
      }
    }
    return seen;
  }

  terminating(selection: Selection): Set<string> {
    const done = new Set<string>(this.atomic.keys());
    for (let changed = true; changed; ) {
      changed = false;
      for (const task of this.compound.keys()) {
        if (done.has(task)) continue;
        const ends = this.chosen(selection, task).some((method) =>
          method.subtasks.every((node) => done.has(node.task)),
        );
        if (ends) {
          done.add(task);
          changed = true;
        }
      }
    }
    return done;
  }

  taskDemand(selection: Selection, task: string, trail: ReadonlySet<string>): Demand {
    const atomic = this.atomic.get(task);
    if (atomic !== undefined) {
      return { resources: demandMap(atomic.resources), ownership: new Set(atomic.ownership) };
    }
    if (trail.has(task)) {
      this.cutCycles += 1;
      return { resources: new Map(), ownership: new Set() };
    }
    const cached = this.demands.get(task);
    if (cached !== undefined) return cached;
    const cutsBefore = this.cutCycles;
    const next = new Set([...trail, task]);
    const resources = new Map<string, number>();
    const ownership = new Set<string>();
    for (const method of this.chosen(selection, task)) {
      const demand = this.methodDemand(selection, method, next);
      for (const [id, amount] of demand.resources) resources.set(id, Math.max(resources.get(id) ?? 0, amount));
      for (const id of demand.ownership) ownership.add(id);
      for (const edge of this.enabled.filter((item) => item.fromMethod === method.methodId)) {
        for (const step of edge.bridge.flatMap((id) => this.atomic.get(id) ?? [])) {
          for (const [id, amount] of demandMap(step.resources)) resources.set(id, Math.max(resources.get(id) ?? 0, amount));
          for (const id of step.ownership) ownership.add(id);
        }
      }
    }
    const result = { resources, ownership };
    if (this.cutCycles === cutsBefore) this.demands.set(task, result);
    return result;
  }

  methodDemand(selection: Selection, method: MethodPackage, trail: ReadonlySet<string>): Demand {
    const resources = demandMap(method.resources);
    const ownership = new Set(method.ownership);
    for (const group of concurrentGroups(method.subtasks)) {
      const total = new Map<string, number>(demandMap(method.resources));
      for (const node of group) {
        const demand = this.taskDemand(selection, node.task, trail);
        for (const [id, amount] of demand.resources) total.set(id, (total.get(id) ?? 0) + amount);
        for (const id of demand.ownership) ownership.add(id);
      }
      for (const [id, amount] of total) resources.set(id, Math.max(resources.get(id) ?? 0, amount));
    }
    return { resources, ownership };
  }
}

function overCapacity(structure: Structure, demands: readonly ResourceDemand[]): boolean {
  return [...demandMap(demands)].some(([id, amount]) => amount > (structure.capacity.get(id) ?? 0));
}

function demandMap(demands: readonly ResourceDemand[]): Map<string, number> {
  const map = new Map<string, number>();
  for (const { resource, amount } of demands) map.set(resource, (map.get(resource) ?? 0) + amount);
  return map;
}

function ancestorsOf(nodes: readonly NetworkNode[]): Map<string, Set<string>> {
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const result = new Map<string, Set<string>>();
  const visit = (id: string): Set<string> => {
    const known = result.get(id);
    if (known !== undefined) return known;
    const ancestors = new Set<string>();
    result.set(id, ancestors);
    for (const dep of byId.get(id)?.after ?? []) {
      ancestors.add(dep);
      for (const item of visit(dep)) ancestors.add(item);
    }
    return ancestors;
  };
  for (const node of nodes) visit(node.id);
  return result;
}

function concurrentGroups(nodes: readonly NetworkNode[]): NetworkNode[][] {
  const ancestors = ancestorsOf(nodes);
  const ordered = (a: NetworkNode, b: NetworkNode): boolean =>
    ancestors.get(a.id)!.has(b.id) || ancestors.get(b.id)!.has(a.id);
  const groups: NetworkNode[][] = [];
  const extend = (group: NetworkNode[], candidates: readonly NetworkNode[], skipped: readonly NetworkNode[]): void => {
    if (candidates.length === 0 && skipped.length === 0) {
      groups.push(group);
      return;
    }
    let rest = [...candidates];
    const past = [...skipped];
    for (const node of candidates) {
      const free = (other: NetworkNode): boolean => other !== node && !ordered(node, other);
      extend([...group, node], rest.filter(free), past.filter(free));
      rest = rest.filter((other) => other !== node);
      past.push(node);
    }
  };
  extend([], nodes, []);
  return groups;
}

function producedFacts(structure: Structure, selection: Selection): Set<string> {
  const facts = new Set(structure.library.kernel.observableFacts);
  for (const task of structure.atomic.values()) for (const effect of task.effects) facts.add(effect.fact);
  for (const task of selection.keys()) {
    for (const method of structure.chosen(selection, task)) {
      for (const effect of method.effects) facts.add(effect.fact);
    }
  }
  return facts;
}

function sameList(a: readonly string[], b: readonly string[]): boolean {
  const left = sortedUnique(a);
  const right = sortedUnique(b);
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function transitionProblem(
  structure: Structure,
  edge: RtsTransition | undefined,
  selected: ReadonlySet<string>,
  facts: ReadonlySet<string>,
): string | undefined {
  if (edge === undefined) return 'is not in this transition set';
  const { interfaceVersion } = structure.library.kernel;
  if (edge.interfaceVersion !== interfaceVersion) return `targets interface ${edge.interfaceVersion}, not ${interfaceVersion}`;
  const from = structure.methods.get(edge.fromMethod);
  const to = structure.methods.get(edge.toMethod);
  if (from === undefined || to === undefined || !selected.has(edge.fromMethod) || !selected.has(edge.toMethod)) {
    return `needs both "${edge.fromMethod}" and "${edge.toMethod}" selected`;
  }
  if (from.task !== to.task) return 'connects methods of different compound tasks';
  if (!from.exitStates.includes(edge.exitState)) {
    return `leaves from exit state "${edge.exitState}", which "${edge.fromMethod}" does not declare`;
  }
  if (from.interruptPoints.length === 0) return `cannot leave "${edge.fromMethod}", which declares no interrupt point`;
  if (edge.arrivalState !== ENTRY_START && to.entryStates?.some((state) => state.id === edge.arrivalState) !== true) {
    return `arrives in state "${edge.arrivalState}", which "${edge.toMethod}" does not declare as an entry state`;
  }
  const steps = edge.bridge.map((task) => structure.atomic.get(task));
  if (steps.includes(undefined)) return 'bridges through a task that is not atomic';
  if (steps.some((task) => overCapacity(structure, task!.resources))) return 'bridges through a task that needs more than the capacity';
  if (edge.guard.some((condition) => !facts.has(condition.fact))) return 'guards on a fact that nothing observes or produces';
  return undefined;
}

function inspect(structure: Structure, selection: Selection, transitions: readonly string[]): L0Issue[] {
  const issues: L0Issue[] = [];
  structure.enable(transitions);
  const { kernel } = structure.library;
  const reachable = structure.reachable(selection);
  const terminating = structure.terminating(selection);
  const facts = producedFacts(structure, selection);
  const selected = new Set([...selection.values()].flat());

  for (const [task, ids] of selection) {
    const compound = structure.compound.get(task);
    if (compound === undefined) {
      issues.push({ code: 'unknown-task', task, message: `"${task}" is not a compound task of the kernel` });
      continue;
    }
    if (!reachable.has(task)) {
      issues.push({ code: 'unreachable-task', task, message: `task "${task}" cannot be reached from "${kernel.rootTask}"` });
      continue;
    }
    for (const id of ids) {
      const method = structure.methods.get(id);
      if (method === undefined || method.task !== task) {
        issues.push({ code: 'unknown-method', task, method: id, message: `"${id}" is not a method of task "${task}" in this library` });
        continue;
      }
      if (
        method.interfaceVersion !== kernel.interfaceVersion ||
        !sameList(method.inputs, compound.inputs) ||
        !sameList(method.outputs, compound.outputs)
      ) {
        issues.push({
          code: 'interface-mismatch',
          task,
          method: id,
          message: `method "${id}" does not match the ${kernel.interfaceVersion} contract of task "${task}"`,
        });
      }
      for (const node of method.subtasks) {
        if (!structure.atomic.has(node.task) && !structure.compound.has(node.task)) {
          issues.push({ code: 'unknown-task', task, method: id, message: `method "${id}" uses unknown task "${node.task}"` });
        }
      }
      for (const dependency of method.requires) {
        if (!selected.has(dependency)) {
          issues.push({ code: 'missing-dependency', task, method: id, message: `method "${id}" requires "${dependency}", which is not selected` });
        }
      }
      for (const condition of [...method.preconditions, ...method.continueConditions]) {
        if (!facts.has(condition.fact)) {
          issues.push({ code: 'unsatisfiable-condition', task, method: id, message: `method "${id}" reads "${condition.fact}", which nothing observes or produces` });
        }
      }
      const demand = structure.methodDemand(selection, method, new Set([task]));
      for (const [resource, amount] of demand.resources) {
        const capacity = structure.capacity.get(resource);
        if (capacity === undefined || amount > capacity) {
          issues.push({
            code: 'resource-conflict',
            task,
            method: id,
            message: `method "${id}" can need ${String(amount)} of "${resource}" at once, but the capacity is ${String(capacity ?? 0)}`,
          });
        }
      }
      for (const group of concurrentGroups(method.subtasks)) {
        const owners = new Map<string, string>();
        for (const node of group) {
          for (const claim of structure.taskDemand(selection, node.task, new Set([task])).ownership) {
            const other = owners.get(claim);
            if (other !== undefined) {
              issues.push({
                code: 'ownership-conflict',
                task,
                method: id,
                message: `nodes "${other}" and "${node.id}" of method "${id}" can both own "${claim}" at once`,
              });
            }
            owners.set(claim, node.id);
          }
        }
      }
    }
  }

  const needed = [...reachable].toSorted();
  const undecomposed = needed.filter((task) => structure.chosen(selection, task).length === 0);
  for (const task of undecomposed) {
    issues.push({ code: 'missing-decomposition', task, message: `reachable task "${task}" has no selected method` });
  }
  for (const task of undecomposed.length > 0 ? [] : needed) {
    if (!terminating.has(task)) {
      issues.push({ code: 'dead-loop', task, message: `no selection of methods lets task "${task}" finish` });
    }
  }

  for (const { id, required } of kernel.compoundTasks) {
    if (required && !reachable.has(id)) {
      issues.push({ code: 'missing-decomposition', task: id, message: `required task "${id}" cannot be reached from "${kernel.rootTask}"` });
    }
  }

  const edges = new Map(structure.transitionSet.transitions.map((edge) => [edge.transitionId, edge]));
  for (const id of transitions) {
    const problem = transitionProblem(structure, edges.get(id), selected, facts);
    if (problem !== undefined) {
      issues.push({ code: 'illegal-transition', transition: id, message: `transition "${id}" ${problem}` });
    }
  }
  return issues;
}

function selectionOf(genome: Pick<Genome, 'methods'>): Selection {
  return new Map(Object.entries(genome.methods).map(([task, methods]) => [task, [...methods]]));
}

export function validateGenome(
  library: MethodLibraryVersion,
  transitionSet: TransitionSetVersion,
  genome: Genome,
): L0Report {
  const issues: L0Issue[] = [];
  if (!isGenomeIntact(genome)) {
    issues.push({ code: 'hash-mismatch', message: 'the genome content does not match its hash' });
  }
  if (genome.libraryHash !== library.libraryHash || transitionSet.libraryHash !== library.libraryHash) {
    issues.push({ code: 'library-mismatch', message: 'the genome, transition set, and method library are from different versions' });
  }
  if (genome.transitionSetHash !== transitionSet.transitionSetHash) {
    issues.push({ code: 'library-mismatch', message: 'the genome was built for another transition set' });
  }
  issues.push(...inspect(new Structure(library, transitionSet), selectionOf(genome), genome.transitions));
  return { valid: issues.length === 0, issues };
}

export type RepairResult =
  | { readonly ok: true; readonly genome: Genome; readonly repairs: readonly string[] }
  | { readonly ok: false; readonly issues: readonly L0Issue[]; readonly repairs: readonly string[] };

export function repairGenome(
  library: MethodLibraryVersion,
  transitionSet: TransitionSetVersion,
  genome: Pick<Genome, 'methods' | 'transitions'>,
): RepairResult {
  const structure = new Structure(library, transitionSet);
  const selection = selectionOf(genome);
  let transitions = sortedUnique(genome.transitions);
  const banned = new Set<string>();
  const repairs: string[] = [];
  const limit = 4 * (library.methods.length + transitionSet.transitions.length + selection.size) + 8;

  const usable = (task: string): MethodPackage[] =>
    library.methods.filter((method) => method.task === task && !banned.has(method.methodId));
  const add = (method: MethodPackage): void => {
    selection.set(method.task, sortedUnique([...(selection.get(method.task) ?? []), method.methodId]));
    repairs.push(`selected "${method.methodId}" for "${method.task}"`);
  };
  const drop = (task: string, id: string, reason: string): void => {
    selection.set(task, (selection.get(task) ?? []).filter((candidate) => candidate !== id));
    banned.add(id);
    repairs.push(`dropped "${id}": ${reason}`);
  };

  for (let step = 0; step < limit; step += 1) {
    const issues = inspect(structure, selection, transitions);
    if (issues.length === 0) {
      return {
        ok: true,
        repairs,
        genome: createGenome({
          libraryHash: library.libraryHash,
          transitionSetHash: transitionSet.transitionSetHash,
          methods: Object.fromEntries(selection),
          transitions,
        }),
      };
    }
    const structural = issues.find((issue) => issue.code !== 'illegal-transition');
    if (structural === undefined) {
      const illegal = new Set(issues.map((issue) => issue.transition));
      transitions = transitions.filter((id) => !illegal.has(id));
      repairs.push(...issues.map((issue) => `disabled ${issue.message}`));
      continue;
    }
    if (!repairStep(structural)) return { ok: false, issues, repairs };
  }
  return { ok: false, issues: inspect(structure, selection, transitions), repairs };

  function repairStep(issue: L0Issue): boolean {
    const { task, method } = issue;
    if (task === undefined) return false;
    if (issue.code === 'missing-dependency' && method !== undefined) {
      const missing = structure.methods
        .get(method)!
        .requires.filter((id) => !(selection.get(structure.methods.get(id)?.task ?? '') ?? []).includes(id));
      const dependency = structure.methods.get(missing[0] ?? '');
      if (
        dependency !== undefined &&
        !banned.has(dependency.methodId) &&
        structure.reachable(selection).has(dependency.task)
      ) {
        add(dependency);
        return true;
      }
      drop(task, method, issue.message);
      return true;
    }
    if (issue.code === 'missing-decomposition' || issue.code === 'dead-loop') {
      const reachable = structure.reachable(selection);
      const current = new Set([...selection.values()].flat());
      const options = (
        reachable.has(task)
          ? usable(task)
          : [...reachable].flatMap((parent) =>
              usable(parent).filter((candidate) => candidate.subtasks.some((node) => node.task === task)),
            )
      ).filter((candidate) => !current.has(candidate.methodId));
      const [best] = options.toSorted(
        (a, b) => a.subtasks.length - b.subtasks.length || (a.methodId < b.methodId ? -1 : 1),
      );
      if (best === undefined) return false;
      add(best);
      return true;
    }
    if (method === undefined) {
      selection.delete(task);
      repairs.push(`cleared "${task}": ${issue.message}`);
      return true;
    }
    drop(task, method, issue.message);
    return true;
  }
}

export function l0Evidence(report: L0Report): EvidenceBody {
  return {
    pairs: [],
    checks: report.valid
      ? [{ name: 'l0-structure', passed: true, detail: 'structure and contracts are legal' }]
      : report.issues.map((issue) => ({ name: issue.code, passed: false, detail: issue.message })),
    replays: [],
    checkpoints: [],
    scope: 'structure and contract legality only; says nothing about strength in play',
    matchesPlayed: 0,
    wallClockMs: 0,
  };
}

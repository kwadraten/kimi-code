import { z } from 'zod';

import {
  isEvidenceIntact,
  RTS_SCHEMA_VERSION,
  staleFields,
  type Evidence,
  type EvidenceBinding,
  type Fidelity,
  type Genome,
  type MethodLibraryVersion,
  type ReleaseSnapshot,
  type TransitionSetVersion,
} from './contracts';
import type { ConformanceRecord } from './conformance';
import { rtsHash, sortedUnique } from './hash';
import { issueBlocks } from './issues';
import { validateGenome } from './l0';
import type { DecisionRecord, RtsIssueTicket } from './registryState';
import { sequentialDecision, summarizePairs } from './statistics';

export const ReleasePolicySchema = z
  .object({
    minSeedClusters: z.number().int().min(1).default(64),
    alpha: z.number().gt(0).lt(1).default(0.05),
    minDelta: z.number().min(-1).max(1).default(0),
    minHoldoutDelta: z.number().min(-1).max(1).default(0),
    worstOpponentDelta: z.number().min(-1).max(1).default(-0.1),
    maxInvalidCellRate: z.number().min(0).max(1).default(0.02),
    maxDecisionP95Ms: z.number().positive().default(200),
    maxTimeouts: z.number().int().min(0).default(0),
  })
  .strict();
export type ReleasePolicy = z.infer<typeof ReleasePolicySchema>;
export const DEFAULT_RELEASE_POLICY: ReleasePolicy = ReleasePolicySchema.parse({});

export type ReleaseBlockReason =
  | 'mission-not-merged'
  | 'code-not-on-base'
  | 'l0-invalid'
  | 'runtime-unverified'
  | 'open-blocker'
  | 'level-unaccounted'
  | 'level-failed'
  | 'evidence-tampered'
  | 'evidence-stale'
  | 'evidence-missing'
  | 'holdout-missing'
  | 'regression-missing'
  | 'regression-failed'
  | 'invalid-matches'
  | 'evidence-insufficient'
  | 'worst-opponent'
  | 'performance';

export interface ReleaseBlock {
  readonly reason: ReleaseBlockReason;
  readonly message: string;
}

export interface ReleaseMissionState {
  readonly missionId: string;
  readonly status: 'merged' | 'not-merged' | 'unknown';
}

export interface ReleaseCandidate {
  readonly candidateCommit: string;
  readonly baseCommit: string;
  readonly botBuild: string;
  readonly baseline: string;
  readonly interfaceVersion: string;
  readonly engineVersion: string;
}

export interface ReleaseGateInput {
  readonly policy: ReleasePolicy;
  readonly library: MethodLibraryVersion;
  readonly transitionSet: TransitionSetVersion;
  readonly genome: Genome;
  readonly candidate: ReleaseCandidate;
  readonly missions: readonly ReleaseMissionState[];
  readonly commitsOffBase: readonly string[];
  readonly evidence: readonly Evidence[];
  readonly issues: readonly RtsIssueTicket[];
  readonly decisions: readonly DecisionRecord[];
  readonly conformance: readonly ConformanceRecord[];
}

export interface ReleaseGateResult {
  readonly ready: boolean;
  readonly blocks: readonly ReleaseBlock[];
  readonly bindingHash: string;
  readonly evidence: readonly string[];
  readonly skipped: readonly { readonly level: Fidelity; readonly reason: string }[];
  readonly runtimeTraces: readonly string[];
}

export function candidateBinding(
  input: Pick<ReleaseGateInput, 'genome' | 'library' | 'transitionSet' | 'candidate'>,
): EvidenceBinding {
  const { candidate } = input;
  return {
    genomeHash: input.genome.genomeHash,
    libraryHash: input.library.libraryHash,
    transitionSetHash: input.transitionSet.transitionSetHash,
    interfaceVersion: candidate.interfaceVersion,
    candidateCommit: candidate.candidateCommit,
    botBuild: candidate.botBuild,
    baseline: candidate.baseline,
    engineVersion: candidate.engineVersion,
  };
}

export function evaluateReleaseGate(input: ReleaseGateInput): ReleaseGateResult {
  const { policy, library, transitionSet, genome, candidate } = input;
  const blocks: ReleaseBlock[] = [];
  const block = (reason: ReleaseBlockReason, message: string): void => {
    blocks.push({ reason, message: `release blocked: ${message}` });
  };

  for (const mission of input.missions) {
    if (mission.status === 'merged') continue;
    block(
      'mission-not-merged',
      mission.status === 'unknown'
        ? `the tower state has no record of mission ${mission.missionId}, so its review and merge cannot be confirmed — the RTS registry does not fill them in`
        : `mission ${mission.missionId} has not passed the tower merge gate`,
    );
  }
  if (input.commitsOffBase.length > 0) {
    block('code-not-on-base', `code for ${input.commitsOffBase.join(', ')} is not contained in base commit ${candidate.baseCommit.slice(0, 7)}`);
  }
  if (candidate.candidateCommit !== candidate.baseCommit) {
    block('code-not-on-base', `candidate ${candidate.candidateCommit.slice(0, 7)} is not the current base tip ${candidate.baseCommit.slice(0, 7)}`);
  }
  const structure = validateGenome(library, transitionSet, genome);
  for (const issue of structure.issues.slice(0, 5)) block('l0-invalid', issue.message);

  const methods = new Set(Object.values(genome.methods).flat());
  const subjects = new Set([...methods, ...genome.transitions, genome.genomeHash]);
  const contributing = new Set(input.missions.map((mission) => mission.missionId));
  for (const issue of input.issues) {
    const relevant =
      issue.subject === undefined
        ? issue.level === 'blocker' || contributing.has(issue.origin.missionId ?? '')
        : subjects.has(issue.subject);
    if (relevant && issueBlocks(issue, 'promotion')) {
      block('open-blocker', `${issue.level} issue ${issue.issueId} is ${issue.status}: ${issue.summary}`);
    }
  }

  const binding = candidateBinding(input);
  const traces = input.conformance.filter((item) => staleFields(item.binding, binding).length === 0);
  if (traces.length === 0) {
    block('runtime-unverified', 'no recorded run of this exact bot build was checked against the method contract');
  }
  for (const [problem] of traces.map((item) => item.problems)) {
    if (problem !== undefined) block('runtime-unverified', `the bot runtime breaks the method contract (${problem.rule}): ${problem.message}`);
  }
  const exercised = new Set(traces.flatMap((item) => [...item.methods, ...item.transitions]));
  const unseen = [...sortedUnique([...methods]), ...genome.transitions].filter((id) => !exercised.has(id));
  if (traces.length > 0 && unseen.length > 0) {
    block('runtime-unverified', `no checked run of the bot used ${unseen.join(', ')}`);
  }
  const runtimeTraces = sortedUnique(traces.map((item) => item.traceHash));

  const usable = (level: Fidelity): { readonly current: Evidence[]; readonly stale: string[] } => {
    const own = input.evidence.filter(
      (item) => item.key.genomeHash === genome.genomeHash && item.key.fidelity === level,
    );
    const intact = own.filter(isEvidenceIntact);
    for (const item of own) {
      if (!intact.includes(item)) {
        block('evidence-tampered', `${level} evidence ${item.evidenceHash.slice(0, 12)} does not match its content`);
      }
    }
    return {
      current: intact.filter((item) => staleFields(item.key, binding).length === 0),
      stale: sortedUnique(intact.flatMap((item) => staleFields(item.key, binding))),
    };
  };

  const screening: Evidence[] = [];
  const skipped: { level: Fidelity; reason: string }[] = [];
  for (const level of ['L1', 'L2', 'L3'] as const) {
    const { current, stale } = usable(level);
    screening.push(...current);
    const skip = input.decisions.findLast(
      (item) =>
        item.level === level && item.decision === 'skip' && staleFields(item.binding, binding).length === 0,
    );
    if (level === 'L1' && current.some((item) => (item.body.behavior?.changed ?? 0) === 0)) {
      block('level-failed', 'the L1 replay shows no behavior change, so this candidate acts like its baseline');
    }
    if (current.length > 0) continue;
    if (skip !== undefined) {
      skipped.push({ level, reason: skip.reason });
      continue;
    }
    block(
      'level-unaccounted',
      stale.length > 0
        ? `every ${level} result was produced for different inputs (${stale.join(', ')}), and no skip is recorded for this exact candidate`
        : `${level} has neither evidence nor a recorded reason for skipping it for this exact candidate`,
    );
  }

  const official = usable('L4');
  const current = official.current.filter((item) => item.key.engineMode === 'official');
  if (current.length === 0 && official.stale.length > 0) {
    block('evidence-stale', `every L4 result was produced for different inputs (${official.stale.join(', ')}) — evaluate this candidate again`);
  }

  const panels = [
    { panel: 'training', missing: 'evidence-missing', minDelta: policy.minDelta },
    { panel: 'holdout', missing: 'holdout-missing', minDelta: policy.minHoldoutDelta },
    { panel: 'full-regression', missing: 'regression-missing', minDelta: undefined },
  ] as const;
  for (const { panel, missing, minDelta } of panels) {
    const items = current.filter((item) => item.key.panel === panel);
    const pairs = items.flatMap((item) => item.body.pairs);
    if (pairs.length === 0) {
      block(missing, `no official L4 result exists for the ${panel} panel`);
      continue;
    }
    const summary = summarizePairs(pairs);
    if (summary.candidateFaults > 0) {
      block('invalid-matches', `the candidate faulted in ${String(summary.candidateFaults)} ${panel} match pair(s)`);
    }
    if (summary.invalidCellRate > policy.maxInvalidCellRate) {
      block(
        'invalid-matches',
        `${String(summary.excludedCells)} of ${String(summary.allCells)} ${panel} cells are invalid, above the allowed rate`,
      );
    }
    for (const opponent of sortedUnique(pairs.map((pair) => pair.opponent))) {
      const { delta } = summarizePairs(pairs.filter((pair) => pair.opponent === opponent));
      if (delta === null || delta < policy.worstOpponentDelta) {
        block(
          'worst-opponent',
          delta === null
            ? `no valid ${panel} match exists against "${opponent}"`
            : `the candidate loses ${(-delta).toFixed(3)} against "${opponent}" on the ${panel} panel`,
        );
      }
    }
    if (minDelta === undefined) continue;
    if (summary.seedClusters < policy.minSeedClusters) {
      block('evidence-insufficient', `the ${panel} panel has ${String(summary.seedClusters)} seeds, but the policy needs ${String(policy.minSeedClusters)}`);
      continue;
    }
    const verdict = sequentialDecision(summary.seedEffects, {
      alpha: policy.alpha,
      minSamples: policy.minSeedClusters,
      maxSamples: Math.max(policy.minSeedClusters, summary.seedClusters),
      margin: Math.max(0, minDelta),
      bound: 1,
    });
    const holds =
      panel === 'training' ? verdict.decision === 'accept' : (summary.delta ?? -1) >= minDelta;
    if (!holds) {
      block(
        'evidence-insufficient',
        `the ${panel} panel shows ${(summary.delta ?? 0).toFixed(3)} with interval [${verdict.interval.map((value) => value.toFixed(3)).join(', ')}], which does not meet the policy`,
      );
    }
  }

  const regressions = current.filter((item) => item.key.panel === 'full-regression');
  const regressed = new Set(regressions.flatMap((item) => item.key.opponents));
  const uncovered = sortedUnique(current.flatMap((item) => item.key.opponents)).filter((opponent) => !regressed.has(opponent));
  if (regressions.length > 0 && uncovered.length > 0) {
    block('regression-failed', `the complete AI regression does not play against ${uncovered.join(', ')}`);
  }
  for (const item of regressions) {
    const failed = item.body.checks.filter((check) => !check.passed);
    if (failed.length > 0 || item.body.checks.length === 0) {
      block('regression-failed', failed.length === 0 ? 'the complete AI regression reported no checks' : `the complete AI regression failed: ${failed.map((check) => check.name).join(', ')}`);
    }
  }
  const measured = current.flatMap((item) => (item.body.performance === undefined ? [] : [item.body.performance]));
  if (measured.length < current.length) {
    block('performance', `${String(current.length - measured.length)} official result(s) carry no decision timing`);
  }
  for (const sample of measured) {
    if (sample.decisionP95Ms > policy.maxDecisionP95Ms || sample.timeouts > policy.maxTimeouts) {
      block('performance', `decision p95 is ${String(sample.decisionP95Ms)}ms with ${String(sample.timeouts)} timeout(s), over the budget of ${String(policy.maxDecisionP95Ms)}ms and ${String(policy.maxTimeouts)}`);
      break;
    }
  }

  const evidence = sortedUnique([...screening, ...current].map((item) => item.evidenceHash));
  return {
    ready: blocks.length === 0,
    blocks,
    evidence,
    skipped,
    runtimeTraces,
    bindingHash: rtsHash({ ...binding, baseCommit: candidate.baseCommit, policy, evidence, skipped, runtimeTraces }),
  };
}

export function createReleaseSnapshot(input: {
  readonly gateInput: ReleaseGateInput;
  readonly gate: ReleaseGateResult;
  readonly promptConfigs: readonly string[];
  readonly previous?: string;
  readonly notes?: string;
}): ReleaseSnapshot {
  const { gateInput, gate } = input;
  if (!gate.ready) throw new TypeError('a release snapshot needs a release gate that is ready');
  const { candidate } = gateInput;
  const content = {
    schemaVersion: RTS_SCHEMA_VERSION as typeof RTS_SCHEMA_VERSION,
    genomeHash: gateInput.genome.genomeHash,
    libraryHash: gateInput.library.libraryHash,
    transitionSetHash: gateInput.transitionSet.transitionSetHash,
    candidateCommit: candidate.candidateCommit,
    baseCommit: candidate.baseCommit,
    botBuild: candidate.botBuild,
    baseline: candidate.baseline,
    interfaceVersion: candidate.interfaceVersion,
    engineVersion: candidate.engineVersion,
    evidence: [...gate.evidence],
    skipped: [...gate.skipped],
    runtimeTraces: [...gate.runtimeTraces],
    policy: { ...gateInput.policy },
    missions: sortedUnique(gateInput.missions.map((mission) => mission.missionId)),
    promptConfigs: sortedUnique(input.promptConfigs),
    policyHash: rtsHash(gateInput.policy),
    bindingHash: gate.bindingHash,
    ...(input.previous === undefined ? {} : { previous: input.previous }),
    notes: input.notes ?? '',
  } satisfies Omit<ReleaseSnapshot, 'snapshotId'>;
  return { ...content, snapshotId: rtsHash(content) };
}

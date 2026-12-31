import { z } from 'zod';

import {
  isEvidenceIntact,
  RTS_SCHEMA_VERSION,
  type EvaluationKey,
  type Evidence,
  type Genome,
  type MethodLibraryVersion,
  type ReleaseSnapshot,
  type TransitionSetVersion,
} from './contracts';
import { rtsHash, sortedUnique } from './hash';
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
  | 'open-blocker'
  | 'level-unaccounted'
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
}

export interface ReleaseGateResult {
  readonly ready: boolean;
  readonly blocks: readonly ReleaseBlock[];
  readonly bindingHash: string;
  readonly evidence: readonly string[];
}

function staleFields(key: EvaluationKey, input: ReleaseGateInput): string[] {
  const expected: Partial<EvaluationKey> = {
    genomeHash: input.genome.genomeHash,
    libraryHash: input.library.libraryHash,
    transitionSetHash: input.transitionSet.transitionSetHash,
    botBuild: input.candidate.botBuild,
    baseline: input.candidate.baseline,
    candidateCommit: input.candidate.candidateCommit,
    interfaceVersion: input.candidate.interfaceVersion,
    engineVersion: input.candidate.engineVersion,
  };
  return Object.entries(expected)
    .filter(([field, value]) => key[field as keyof EvaluationKey] !== value)
    .map(([field]) => field);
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
  for (const issue of input.issues) {
    const open = issue.status === 'open' || issue.status === 'accepted';
    const relevant = issue.subject === undefined || subjects.has(issue.subject);
    if (open && issue.level === 'blocker' && relevant) {
      block('open-blocker', `issue ${issue.issueId} is ${issue.status}: ${issue.summary}`);
    }
  }

  for (const level of ['L1', 'L2', 'L3'] as const) {
    const measured = input.evidence.some(
      (item) => item.key.genomeHash === genome.genomeHash && item.key.fidelity === level,
    );
    const skipped = input.decisions.some(
      (item) => item.genomeHash === genome.genomeHash && item.level === level && item.decision === 'skip',
    );
    if (!measured && !skipped) {
      block('level-unaccounted', `${level} has neither evidence nor a recorded reason for skipping it`);
    }
  }

  const own = input.evidence.filter((item) => item.key.genomeHash === genome.genomeHash && item.key.fidelity === 'L4');
  const tampered = own.filter((item) => !isEvidenceIntact(item));
  for (const item of tampered) {
    block('evidence-tampered', `evidence ${item.evidenceHash.slice(0, 12)} does not match its content`);
  }
  const intact = own.filter((item) => !tampered.includes(item));
  const current = intact.filter((item) => item.key.engineMode === 'official' && staleFields(item.key, input).length === 0);
  if (current.length === 0 && intact.length > 0) {
    const fields = sortedUnique(intact.flatMap((item) => staleFields(item.key, input)));
    block('evidence-stale', `every L4 result was produced for different inputs (${fields.join(', ')}) — evaluate this candidate again`);
  }

  const panels = [
    { panel: 'training', missing: 'evidence-missing', minDelta: policy.minDelta },
    { panel: 'holdout', missing: 'holdout-missing', minDelta: policy.minHoldoutDelta },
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
    const cells = summary.pairs + summary.excludedCells;
    if (cells > 0 && summary.excludedCells / cells > policy.maxInvalidCellRate) {
      block('invalid-matches', `${String(summary.excludedCells)} ${panel} cell(s) are invalid, above the allowed rate`);
    }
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
    for (const opponent of sortedUnique(pairs.map((pair) => pair.opponent))) {
      const delta = summarizePairs(pairs.filter((pair) => pair.opponent === opponent)).delta;
      if (delta !== null && delta < policy.worstOpponentDelta) {
        block('worst-opponent', `the candidate loses ${(-delta).toFixed(3)} against "${opponent}" on the ${panel} panel`);
      }
    }
  }

  const regressions = current.filter((item) => item.key.panel === 'full-regression');
  if (regressions.length === 0) {
    block('regression-missing', 'the complete AI regression has not run for this combination');
  }
  for (const item of regressions) {
    const failed = item.body.checks.filter((check) => !check.passed);
    if (failed.length > 0 || item.body.checks.length === 0) {
      block('regression-failed', failed.length === 0 ? 'the complete AI regression reported no checks' : `the complete AI regression failed: ${failed.map((check) => check.name).join(', ')}`);
    }
  }
  const measured = current.flatMap((item) => (item.body.performance === undefined ? [] : [item.body.performance]));
  if (current.length > 0 && measured.length === 0) {
    block('performance', 'no official result carries decision timing');
  }
  for (const sample of measured) {
    if (sample.decisionP95Ms > policy.maxDecisionP95Ms || sample.timeouts > policy.maxTimeouts) {
      block('performance', `decision p95 is ${String(sample.decisionP95Ms)}ms with ${String(sample.timeouts)} timeout(s), over the budget of ${String(policy.maxDecisionP95Ms)}ms and ${String(policy.maxTimeouts)}`);
      break;
    }
  }

  const evidence = sortedUnique(current.map((item) => item.evidenceHash));
  return {
    ready: blocks.length === 0,
    blocks,
    evidence,
    bindingHash: rtsHash({
      candidate,
      genomeHash: genome.genomeHash,
      libraryHash: library.libraryHash,
      transitionSetHash: transitionSet.transitionSetHash,
      fidelity: 'L4',
      policy,
      evidence,
    }),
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
    interfaceVersion: candidate.interfaceVersion,
    engineVersion: candidate.engineVersion,
    evidence: [...gate.evidence],
    missions: sortedUnique(gateInput.missions.map((mission) => mission.missionId)),
    promptConfigs: sortedUnique(input.promptConfigs),
    policyHash: rtsHash(gateInput.policy),
    bindingHash: gate.bindingHash,
    ...(input.previous === undefined ? {} : { previous: input.previous }),
    notes: input.notes ?? '',
  } satisfies Omit<ReleaseSnapshot, 'snapshotId'>;
  return { ...content, snapshotId: rtsHash(content) };
}

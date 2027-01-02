import { randomUUID } from 'node:crypto';

import { TowerProtocolError } from '../protocol/store';
import {
  createEvidence,
  evaluationKeyHash,
  evidenceKeyProblems,
  normalizeEvaluationKey,
  plannedMatches,
  type EvaluationRequest,
  type Evidence,
  type EvidenceBody,
} from './contracts';
import { engineModeKey } from './engineModes';
import type { AttemptOutcome, EvaluationJob, JobAttempt, JobRequester, RtsRegistryState } from './registryState';

export const DEFAULT_JOB_ATTEMPTS = 3;

export interface SubmitResult {
  readonly jobId: string;
  readonly outcome: 'cached' | 'merged' | 'queued' | 'requeued';
  readonly evidenceHash?: string;
}

export function submitEvaluation(
  state: RtsRegistryState,
  request: EvaluationRequest,
  requester: Pick<JobRequester, 'name' | 'tower' | 'missionId'>,
  now: Date,
): SubmitResult {
  const { engineMode, engineVersion } = request.key;
  if (
    (engineMode === 'approx-fast' || engineMode === 'exact-fast') &&
    state.engineModes[engineModeKey(engineMode, engineVersion)]?.qualified !== true
  ) {
    throw new TowerProtocolError(
      `${engineMode} mode of ${engineVersion} is not qualified — register its comparison with the official engine through tower.rts.qualify first, or use the ${engineMode === 'exact-fast' ? 'official engine' : 'abstract model'}`,
    );
  }
  const jobId = evaluationKeyHash(request.key);
  const at = now.toISOString();
  const entry: JobRequester = { ...requester, reason: request.reason, at };
  const existing = state.jobs[jobId];
  if (existing === undefined) {
    state.jobs[jobId] = {
      jobId,
      request: { ...request, key: normalizeEvaluationKey(request.key) },
      requesters: [entry],
      status: 'queued',
      maxAttempts: DEFAULT_JOB_ATTEMPTS,
      attempts: [],
      createdAt: at,
    };
    return { jobId, outcome: 'queued' };
  }
  const same = (item: JobRequester): boolean =>
    item.name === requester.name && item.tower === requester.tower && item.missionId === requester.missionId;
  if (!existing.requesters.some(same)) existing.requesters.push(entry);
  if (existing.status === 'settled') {
    state.runner.cacheHits += 1;
    state.runner.avoidedMatches += plannedMatches(request.key);
    return { jobId, outcome: 'cached', evidenceHash: existing.evidenceHash };
  }
  existing.request = {
    ...existing.request,
    priority: Math.max(existing.request.priority, request.priority),
    budget: {
      matches: Math.max(existing.request.budget.matches, request.budget.matches),
      wallClockMs: Math.max(existing.request.budget.wallClockMs, request.budget.wallClockMs),
    },
  };
  if (existing.status === 'queued' || existing.status === 'leased') {
    state.runner.merged += 1;
    state.runner.avoidedMatches += plannedMatches(request.key);
    return { jobId, outcome: 'merged' };
  }
  existing.status = 'queued';
  existing.maxAttempts = existing.attempts.length + DEFAULT_JOB_ATTEMPTS;
  return { jobId, outcome: 'requeued' };
}

function activeAttempt(job: EvaluationJob): JobAttempt | undefined {
  const last = job.attempts.at(-1);
  return job.status === 'leased' && last?.outcome === undefined ? last : undefined;
}

function charge(
  state: RtsRegistryState,
  job: EvaluationJob,
  attempt: JobAttempt,
  outcome: AttemptOutcome,
  used: { readonly matches: number; readonly wallClockMs: number },
  now: Date,
): void {
  attempt.outcome = outcome;
  attempt.endedAt = now.toISOString();
  state.budget.spentMatches += used.matches;
  state.budget.spentWallClockMs += used.wallClockMs;
  state.budget.ledger.push({
    at: attempt.endedAt,
    jobId: job.jobId,
    leaseId: attempt.leaseId,
    outcome,
    ...used,
  });
}

export function expireLeases(state: RtsRegistryState, now: Date): string[] {
  const expired: string[] = [];
  for (const job of Object.values(state.jobs)) {
    const attempt = activeAttempt(job);
    if (attempt === undefined || Date.parse(attempt.expiresAt) > now.getTime()) continue;
    charge(
      state,
      job,
      attempt,
      'expired',
      { matches: attempt.reservedMatches, wallClockMs: attempt.reservedWallClockMs },
      now,
    );
    job.status = job.attempts.length >= job.maxAttempts ? 'failed' : 'queued';
    expired.push(job.jobId);
  }
  return expired;
}

export function reservedBudget(state: RtsRegistryState): { matches: number; wallClockMs: number } {
  let matches = 0;
  let wallClockMs = 0;
  for (const job of Object.values(state.jobs)) {
    const attempt = activeAttempt(job);
    matches += attempt?.reservedMatches ?? 0;
    wallClockMs += attempt?.reservedWallClockMs ?? 0;
  }
  return { matches, wallClockMs };
}

export function remainingBudget(state: RtsRegistryState): { matches: number; wallClockMs: number } {
  const reserved = reservedBudget(state);
  return {
    matches: state.budget.limitMatches - state.budget.spentMatches - reserved.matches,
    wallClockMs: state.budget.limitWallClockMs - state.budget.spentWallClockMs - reserved.wallClockMs,
  };
}

export interface ClaimedJob {
  readonly jobId: string;
  readonly leaseId: string;
  readonly expiresAt: string;
  readonly attempt: number;
  readonly request: EvaluationRequest;
}

export interface ClaimResult {
  readonly claimed: readonly ClaimedJob[];
  readonly deferred: readonly { readonly jobId: string; readonly reason: string }[];
}

export function claimJobs(
  state: RtsRegistryState,
  options: { readonly owner: string; readonly limit: number; readonly graceMs: number; readonly now: Date },
): ClaimResult {
  const { owner, limit, graceMs, now } = options;
  expireLeases(state, now);
  const queued = Object.values(state.jobs)
    .filter((job) => job.status === 'queued')
    .toSorted(
      (a, b) =>
        b.request.priority - a.request.priority ||
        a.createdAt.localeCompare(b.createdAt) ||
        (a.jobId < b.jobId ? -1 : 1),
    );
  const claimed: ClaimedJob[] = [];
  const deferred: { jobId: string; reason: string }[] = [];
  for (const job of queued) {
    if (claimed.length >= limit) break;
    const matches = plannedMatches(job.request.key);
    const { wallClockMs } = job.request.budget;
    const remaining = remainingBudget(state);
    if (matches > remaining.matches || wallClockMs > remaining.wallClockMs) {
      deferred.push({
        jobId: job.jobId,
        reason: `needs ${String(matches)} matches and ${String(wallClockMs)}ms, but ${String(Math.max(0, remaining.matches))} matches and ${String(Math.max(0, remaining.wallClockMs))}ms remain`,
      });
      continue;
    }
    const expiresAt = new Date(now.getTime() + wallClockMs + graceMs).toISOString();
    const attempt: JobAttempt = {
      leaseId: randomUUID(),
      owner,
      claimedAt: now.toISOString(),
      expiresAt,
      graceMs,
      reservedMatches: matches,
      reservedWallClockMs: wallClockMs,
    };
    job.attempts.push(attempt);
    job.status = 'leased';
    claimed.push({
      jobId: job.jobId,
      leaseId: attempt.leaseId,
      expiresAt,
      attempt: job.attempts.length,
      request: job.request,
    });
  }
  return { claimed, deferred };
}

function leasedAttempt(
  state: RtsRegistryState,
  jobId: string,
  leaseId: string,
): { job: EvaluationJob; attempt: JobAttempt } {
  const job = state.jobs[jobId];
  if (job === undefined) throw new TowerProtocolError(`unknown evaluation job "${jobId}"`);
  const attempt = job.attempts.find((item) => item.leaseId === leaseId);
  if (attempt === undefined) {
    throw new TowerProtocolError(`lease "${leaseId}" was never granted for evaluation job ${jobId}`);
  }
  return { job, attempt };
}

function staleLease(job: EvaluationJob, attempt: JobAttempt): TowerProtocolError {
  return new TowerProtocolError(
    `lease ${attempt.leaseId} on evaluation job ${job.jobId} already ended (${attempt.outcome ?? 'superseded'}) and the job is ${job.status} — this result was not recorded`,
  );
}

export function heartbeatJob(
  state: RtsRegistryState,
  input: { readonly jobId: string; readonly leaseId: string; readonly extendMs: number; readonly now: Date },
): string {
  expireLeases(state, input.now);
  const { job, attempt } = leasedAttempt(state, input.jobId, input.leaseId);
  if (activeAttempt(job) !== attempt) throw staleLease(job, attempt);
  const extended = attempt.reservedWallClockMs + input.extendMs;
  const jobLimit = job.request.budget.wallClockMs;
  if (extended > jobLimit) {
    throw new TowerProtocolError(
      `evaluation job ${job.jobId} already reserves ${String(attempt.reservedWallClockMs)}ms of its ${String(jobLimit)}ms budget — request the same key again with a larger wallClockMs before you extend the lease`,
    );
  }
  const remaining = remainingBudget(state).wallClockMs;
  if (input.extendMs > remaining) {
    throw new TowerProtocolError(
      `extending by ${String(input.extendMs)}ms exceeds the ${String(Math.max(0, remaining))}ms left in the total budget`,
    );
  }
  attempt.reservedWallClockMs = extended;
  attempt.expiresAt = new Date(Date.parse(attempt.claimedAt) + extended + attempt.graceMs).toISOString();
  return attempt.expiresAt;
}

function overReservation(
  attempt: JobAttempt,
  used: { readonly matches: number; readonly wallClockMs: number },
): string | undefined {
  const over = [
    ...(used.matches > attempt.reservedMatches
      ? [`${String(used.matches)} matches of ${String(attempt.reservedMatches)}`]
      : []),
    ...(used.wallClockMs > attempt.reservedWallClockMs
      ? [`${String(used.wallClockMs)}ms of ${String(attempt.reservedWallClockMs)}ms`]
      : []),
  ];
  return over.length === 0 ? undefined : `the run used ${over.join(' and ')} reserved`;
}

export interface SettleResult {
  readonly evidence: Evidence;
  readonly job: EvaluationJob;
  readonly recorded: boolean;
  readonly overBudget?: string;
}

export function settleJob(
  state: RtsRegistryState,
  input: {
    readonly jobId: string;
    readonly leaseId: string;
    readonly body: EvidenceBody;
    readonly now: Date;
  },
): SettleResult {
  const { job, attempt } = leasedAttempt(state, input.jobId, input.leaseId);
  const evidence = createEvidence(job.request.key, input.body);
  if (job.status === 'settled') {
    if (attempt.outcome === 'settled' && job.evidenceHash === evidence.evidenceHash) {
      return { evidence, job, recorded: false };
    }
    throw staleLease(job, attempt);
  }
  if (activeAttempt(job) !== attempt) throw staleLease(job, attempt);
  const problems = evidenceKeyProblems(job.request.key, input.body);
  if (problems.length > 0) {
    throw new TowerProtocolError(
      `the result does not match evaluation job ${job.jobId}: ${problems.slice(0, 5).join('; ')} — nothing was recorded and the lease is still open`,
    );
  }
  const used = { matches: input.body.matchesPlayed, wallClockMs: input.body.wallClockMs };
  const overBudget = overReservation(attempt, used);
  if (overBudget !== undefined) {
    attempt.error = overBudget;
    charge(state, job, attempt, 'over-budget', used, input.now);
    job.status = 'failed';
    return { evidence, job, recorded: false, overBudget };
  }
  charge(state, job, attempt, 'settled', used, input.now);
  job.status = 'settled';
  job.evidenceHash = evidence.evidenceHash;
  state.evidence[evidence.evidenceHash] = evidence;
  return { evidence, job, recorded: true };
}

export function failJob(
  state: RtsRegistryState,
  input: {
    readonly jobId: string;
    readonly leaseId: string;
    readonly error: string;
    readonly matches: number;
    readonly wallClockMs: number;
    readonly retry: boolean;
    readonly now: Date;
  },
): EvaluationJob {
  const { job, attempt } = leasedAttempt(state, input.jobId, input.leaseId);
  if (activeAttempt(job) !== attempt) throw staleLease(job, attempt);
  const used = { matches: input.matches, wallClockMs: input.wallClockMs };
  const overBudget = overReservation(attempt, used);
  attempt.error = overBudget === undefined ? input.error : `${input.error}; ${overBudget}`;
  charge(state, job, attempt, overBudget === undefined ? 'failed' : 'over-budget', used, input.now);
  job.status =
    overBudget === undefined && input.retry && job.attempts.length < job.maxAttempts ? 'queued' : 'failed';
  return job;
}

export interface PriorityFactors {
  readonly failureFrequency: number;
  readonly uncertainty: number;
  readonly uncovered: number;
  readonly transitionReuse: number;
  readonly cacheHitRate: number;
  readonly blockedDependents: number;
  readonly prerequisitesMet: boolean;
}

export function schedulingPriority(factors: PriorityFactors): number {
  if (!factors.prerequisitesMet) return 0;
  const unit = (value: number): number => Math.min(1, Math.max(0, value));
  const score =
    25 * unit(factors.failureFrequency) +
    25 * unit(factors.uncertainty) +
    15 * unit(factors.uncovered) +
    10 * unit(factors.transitionReuse) +
    20 * unit(factors.blockedDependents) +
    5 * (1 - unit(factors.cacheHitRate));
  return Math.round(score * 100) / 100;
}

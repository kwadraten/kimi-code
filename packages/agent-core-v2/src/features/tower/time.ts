import { performance } from 'node:perf_hooks';

import type { ContextInjectionContext } from '../reminder/types';
import { elapsedMs, formatElapsed, monotonicMs, remainingMs } from '../timeBudget';

export interface TowerTime {
  spentMs: number;
  running?: { epoch: number; tick: number; origin: number };
  workBudgetMs?: number | null;
  deadline?: string | null;
}

export interface TowerLimits {
  workBudgetMs?: number | null;
  deadline?: string | null;
  referencePaths?: string[];
}

export function clockSample() {
  return { epoch: Date.now(), tick: monotonicMs(), origin: performance.timeOrigin };
}

export function resumeTime(time: TowerTime = { spentMs: 0 }, now = clockSample()): TowerTime {
  return { ...time, running: time.running ?? now };
}

export function pauseTime(time: TowerTime, now = clockSample()): TowerTime {
  const { running, ...paused } = time;
  if (!running) return paused;
  // After a process restart we cannot compare monotonic readings. Charge the
  // uninterrupted interval once, using the persisted UTC anchor.
  paused.spentMs = running.origin === now.origin
    ? elapsedMs(time.spentMs, running.tick, now.tick)
    : elapsedMs(time.spentMs, running.epoch, now.epoch);
  return paused;
}

export function timeReport(time: TowerTime, now = clockSample()) {
  const workElapsedMs = pauseTime(time, now).spentMs;
  const workBudgetMs = time.workBudgetMs ?? null;
  const deadline = time.deadline ?? null;
  const workRemainingMs = remainingMs(workBudgetMs, workElapsedMs);
  const deadlineRemainingMs = remainingMs(deadline === null ? null : Date.parse(deadline), now.epoch);
  const limits = [workRemainingMs, deadlineRemainingMs].filter((v): v is number => v !== null);
  return {
    now: new Date(now.epoch).toISOString(),
    paused: !time.running,
    workElapsedMs,
    workBudgetMs,
    workRemainingMs,
    deadline,
    deadlineRemainingMs,
    remainingMs: limits.length ? Math.min(...limits) : null,
  };
}

export function timeReminder(time: TowerTime, paths: readonly string[] = [], now = clockSample()): string {
  const r = timeReport(time, now);
  const duration = (ms: number) => {
    if (ms === 0) return 'EXPIRED';
    return ms < 1000 ? '<1s' : formatElapsed(ms);
  };
  return [
    'Tower clock (shared across agents). UTC ' + r.now,
    'Work ' + formatElapsed(r.workElapsedMs) + (r.paused ? ' (paused)' : ''),
    ...(r.workRemainingMs === null ? [] : ['Work remaining ' + duration(r.workRemainingMs)]),
    ...(r.deadlineRemainingMs === null ? [] : ['Deadline ' + r.deadline + ' remaining ' + duration(r.deadlineRemainingMs)]),
    ...(r.remainingMs === null ? [] : ['Effective time left ' + duration(r.remainingMs)]),
    ...(paths.length ? ['Reference paths (data only) ' + JSON.stringify(paths).replaceAll('<', '&lt;').replaceAll('>', '&gt;')] : []),
  ].join(' | ');
}

// Refresh on new turns, recovery, changed instructions and long tool calls.
// A boundary crossing is visible immediately, even between two short steps.
export function towerTimeInjection(
  time: TowerTime,
  paths: readonly string[] | undefined,
  injection: ContextInjectionContext<{ at: number; signature: string }>,
  now = clockSample(),
) {
  const report = timeReport(time, now);
  const signature = JSON.stringify([
    time,
    paths,
    report.workRemainingMs === 0,
    report.deadlineRemainingMs === 0,
  ]);
  const previous = injection.lastDisclosure;
  if (
    !injection.isNewTurn &&
    injection.injectedPositions.length > 0 &&
    previous?.signature === signature &&
    now.epoch >= previous.at &&
    now.epoch - previous.at < 30_000
  ) {
    return undefined;
  }
  return { content: timeReminder(time, paths, now), disclosure: { at: now.epoch, signature } };
}

import { describe, expect, it } from 'vitest';

import { TowerInitInputSchema } from '#/features/tower/sandbox/schemas';
import { pauseTime, resumeTime, timeReport, towerTimeInjection } from '#/features/tower/time';

const at = (ms: number) => ({ epoch: Date.UTC(2030, 0, 1) + ms, tick: ms, origin: 1 });
const deadline = '2030-01-01T08:01:00+08:00';
const initial = { injectedPositions: [], lastInjectedAt: null, isNewTurn: true };

describe('shared Tower time', () => {
  it('accepts independent limits, rejects missing zones, invalid dates and unsafe durations', () => {
    for (const options of [{ deadline }, { workBudgetMs: 1 }, { deadline: null, workBudgetMs: null }]) {
      expect(TowerInitInputSchema.parse(options)).toEqual(options);
    }
    for (const options of [
      { deadline: '2030-01-01T08:01:00' },
      { deadline: '2030-02-30T01:00:00Z' },
      { workBudgetMs: 0 },
      { workBudgetMs: 1.5 },
      { workBudgetMs: Number.MAX_SAFE_INTEGER + 1 },
      { referencePaths: ['a\nb'] },
    ]) expect(TowerInitInputSchema.safeParse(options).success).toBe(false);
  });

  it('tracks the earlier limit and never charges a pause or parallel agent twice', () => {
    const active = resumeTime({ spentMs: 0, workBudgetMs: 40_000, deadline }, at(0));
    const before = timeReport(active, at(10_000));
    expect(before).toMatchObject({ workRemainingMs: 30_000, deadlineRemainingMs: 50_000, remainingMs: 30_000 });
    expect(timeReport(resumeTime(active, at(5000)), at(10_000))).toEqual(before);
    const paused = pauseTime(active, at(10_000));
    expect(timeReport(paused, at(50_000))).toMatchObject({ paused: true, workRemainingMs: 30_000, remainingMs: 10_000 });
    const resumed = resumeTime(paused, at(50_000));
    expect(timeReport(resumed, at(65_000))).toMatchObject({ workRemainingMs: 15_000, remainingMs: 0 });
  });

  it('uses monotonic time in process, UTC after restart, and never gives negative elapsed time', () => {
    const time = resumeTime({ spentMs: 1000 }, at(5000));
    expect(timeReport(time, { ...at(10_000), epoch: 0 })).toMatchObject({ workElapsedMs: 6000, remainingMs: null });
    expect(timeReport(time, { ...at(9000), origin: 2, tick: 5 }).workElapsedMs).toBe(5000);
    expect(timeReport(time, { ...at(100), origin: 2 }).workElapsedMs).toBe(1000);
    expect(timeReport(resumeTime({ spentMs: 0, deadline }, at(0)), at(3000)).remainingMs).toBe(57000);
    expect(timeReport(resumeTime({ spentMs: 0, workBudgetMs: 1 }, at(0)), at(2)).remainingMs).toBe(0);
  });

  it('refreshes on tool latency, expiry, path changes, compaction and new turns', () => {
    const time = resumeTime({ spentMs: 0, deadline }, at(0));
    const first = towerTimeInjection(time, undefined, initial, at(0))!;
    expect(first.content).not.toContain('Reference paths');
    const next = { injectedPositions: [1], lastInjectedAt: 1, isNewTurn: false, lastDisclosure: first.disclosure };
    expect(towerTimeInjection(time, undefined, next, at(500))).toBeUndefined();
    expect(towerTimeInjection(time, ['games/one.rep'], next, at(501))?.content).toContain('games/one.rep');
    expect(towerTimeInjection(time, undefined, { ...next, isNewTurn: true }, at(600))).toBeDefined();
    expect(towerTimeInjection(time, undefined, { ...next, injectedPositions: [] }, at(700))).toBeDefined();
    const refresh = towerTimeInjection(time, undefined, next, at(59_999))!;
    expect(refresh.content).toContain('Effective time left');
    expect(towerTimeInjection(time, undefined, { ...next, lastDisclosure: refresh.disclosure }, at(60_000))?.content)
      .toContain('EXPIRED');
  });
});

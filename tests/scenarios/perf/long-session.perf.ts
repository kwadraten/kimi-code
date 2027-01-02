import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { createTestHome, type TestHome } from '@moonshot-ai/testkit/fixtures';
import { createFakeModel, type FakeModel } from '@moonshot-ai/testkit/model';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { EngineHost, wireOf } from '../support/engine';
import { LONG_SESSION_NOTES, longSessionNotes, longSessionTurn, runTurns } from '../support/long-session';
import { PerfReport } from '../support/perf-metrics';
import { median, ratio } from '../support/perf-stats';

const TURNS = 400;
const REQUEST_GROWTH_LIMIT = 6.7;
const REOPEN_GROWTH_LIMIT = 1.24;
const REOPEN_NOISE_FLOOR = 0.25;
const REOPEN_ROUNDS = 12;
const SIZES = { tiny: 1, half: TURNS / 2, full: TURNS } as const;
type Size = keyof typeof SIZES;

describe('long session performance', () => {
  const report = new PerfReport('long-session');
  const labels = { turns: String(TURNS) };
  let home: TestHome | undefined;
  let model: FakeModel | undefined;
  let engine: EngineHost | undefined;
  let requests = '';
  let requestGrowth = 0;
  let reopens = '';
  let reopenGrowth = 0;

  beforeAll(async () => {
    home = await createTestHome('perf-long-session');
    model = createFakeModel();
    engine = new EngineHost(home, model, { provider: { maxContextSize: 8_000_000 } });
    await engine.configure();
    await writeFile(join(home.workspace, LONG_SESSION_NOTES), longSessionNotes());

    const warm = await engine.create();
    await runTurns(engine, model, { id: warm, from: 1, to: 1 });
    const sessions = { tiny: await engine.create(), half: await engine.create(), full: await engine.create() };
    for (const size of ['tiny', 'half'] as const) await runTurns(engine, model, { id: sessions[size], from: 1, to: SIZES[size] });
    const timings = await runTurns(engine, model, { id: sessions.full, from: 1, to: TURNS });
    const early = timings.slice(10, 30);
    const late = timings.slice(-20);
    const requestEarly = median(early.map(({ requestMs }) => requestMs));
    const requestLate = median(late.map(({ requestMs }) => requestMs));
    for (const [name, value] of [
      ['request.early', requestEarly],
      ['request.late', requestLate],
      ['turn.early', median(early.map(({ turnMs }) => turnMs))],
      ['turn.late', median(late.map(({ turnMs }) => turnMs))],
    ] as const) report.add({ name: `long_session.${name}`, value, unit: 'ms', kind: 'wallclock', labels });
    requestGrowth = ratio(requestLate, requestEarly);
    requests = `${requestEarly} ms early, ${requestLate} ms late`;
    report.add({ name: 'long_session.request.growth', value: requestGrowth, unit: 'ratio', kind: 'ratio', labels });
    report.add({ name: 'long_session.size.last_request_bytes', value: Buffer.byteLength(model.requests('main').at(-1)!.rawBody, 'utf8'), unit: 'bytes', kind: 'count', labels });

    const order = Object.keys(SIZES) as Size[];
    const reopen: Record<Size, number[]> = { tiny: [], half: [], full: [] };
    for (let round = 0; round < REOPEN_ROUNDS; round += 1) {
      await engine.close();
      await engine.session(warm);
      for (let position = 0; position < order.length; position += 1) {
        const size = order[(round + position) % order.length]!;
        const start = performance.now();
        await engine.session(sessions[size]);
        reopen[size].push(performance.now() - start);
        const last = (await engine.shown(sessions[size])).at(-1)?.prompt;
        if (last !== longSessionTurn(SIZES[size]).prompt) throw new Error(`Opening the ${size} session showed ${JSON.stringify(last)} last`);
      }
    }
    for (const size of order) report.add({ name: `long_session.reopen.${size}`, value: median(reopen[size]), unit: 'ms', kind: 'wallclock', labels });
    const costOver = (size: Size): number => median(reopen[size].map((value, round) => value - reopen.tiny[round]!));
    reopenGrowth = ratio(costOver('full') / (TURNS - 1), Math.max(costOver('half'), REOPEN_NOISE_FLOOR * median(reopen.tiny)) / (TURNS / 2 - 1));
    reopens = order.map((size) => `${size} ${median(reopen[size])} ms`).join(', ');
    report.add({ name: 'long_session.reopen.growth', value: reopenGrowth, unit: 'ratio', kind: 'ratio', labels });

    const wire = (await wireOf(home, sessions.full)).map((record) => JSON.stringify(record));
    report.add({ name: 'long_session.size.wire_bytes', value: wire.reduce((total, line) => total + Buffer.byteLength(line) + 1, 0), unit: 'bytes', kind: 'count', labels });
    report.add({ name: 'long_session.size.wire_lines', value: wire.length, unit: 'lines', kind: 'count', labels });
  });

  afterAll(async () => {
    const failures: unknown[] = [];
    for (const cleanup of [() => report.write(), () => engine?.close(), () => model?.verify(), () => model?.close(), () => home?.remove()]) {
      try {
        await cleanup();
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length > 0) throw new AggregateError(failures, 'Long-session performance cleanup failed');
  });

  it('reaches the model on the last turns of a long session in time that grows far slower than the history', () => {
    expect(requestGrowth, `${requests}, ratio ${requestGrowth}, limit ${REQUEST_GROWTH_LIMIT}`).toBeLessThanOrEqual(REQUEST_GROWTH_LIMIT);
  });

  it('opens a long session at a cost per turn that does not grow with its length', () => {
    expect(reopenGrowth, `${reopens}, cost per turn ratio ${reopenGrowth}, limit ${REOPEN_GROWTH_LIMIT}`).toBeLessThanOrEqual(REOPEN_GROWTH_LIMIT);
  });
});

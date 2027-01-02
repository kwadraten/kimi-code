import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { expect, test as base } from 'vitest';

import { engineFixtures, type EngineFixtures } from './support/engine';
import { LONG_SESSION_NOTES, longSessionNotes, longSessionTurn, runTurns } from './support/long-session';

const test = base.extend<EngineFixtures>(engineFixtures());

test('runs reading turns one after another in a session and times when each reached the model', async ({ engine, model, testHome }) => {
  await writeFile(join(testHome.workspace, LONG_SESSION_NOTES), longSessionNotes());
  const id = await engine.create();
  const timings = await runTurns(engine, model, { id, from: 1, to: 3 });
  expect(timings).toHaveLength(3);
  for (const { requestMs, turnMs } of timings) {
    expect(requestMs).toBeGreaterThan(0);
    expect(turnMs).toBeGreaterThan(requestMs);
  }
  const requests = model.requests('main');
  expect(requests.map(({ userTextsSinceReply }) => userTextsSinceReply)).toEqual([1, 2, 3].flatMap((turn) => [[longSessionTurn(turn).prompt], []]));
  expect(requests[1]!.texts('tool').join('\n')).toContain(longSessionNotes().trim().split('\n').at(-1));
});

import { read, say, type FakeModel, type ScriptedStep } from '@moonshot-ai/testkit/model';

import type { EngineHost } from './engine';

export const LONG_SESSION_NOTES = 'long-session-notes.md';

export interface TurnTiming {
  readonly requestMs: number;
  readonly turnMs: number;
}

export function longSessionNotes(): string {
  return ['# Long session notes', '', ...Array.from({ length: 16 }, (_, index) => `${index + 1}. Read these notes, keep the history, and continue to the next turn.`), ''].join('\n');
}

export function longSessionTurn(turn: number): { readonly prompt: string; readonly answer: string; readonly steps: readonly ScriptedStep[] } {
  const answer = `Turn ${turn}: next comes turn ${turn + 1}.`;
  return { prompt: `Turn ${turn}: read ${LONG_SESSION_NOTES} and say what comes next.`, answer, steps: [read(LONG_SESSION_NOTES), say(answer)] };
}

export async function runTurns(engine: EngineHost, model: FakeModel, { id, from, to }: { readonly id: string; readonly from: number; readonly to: number }): Promise<readonly TurnTiming[]> {
  const timings: TurnTiming[] = [];
  for (let turn = from; turn <= to; turn += 1) {
    const { prompt, steps } = longSessionTurn(turn);
    const before = model.requests('main').length;
    model.script(...steps);
    const start = performance.now();
    const { reason } = await engine.run(id, prompt);
    const turnMs = performance.now() - start;
    const requests = model.requests('main').slice(before);
    if (reason !== 'completed' || requests.length !== steps.length) throw new Error(`Turn ${turn} ended as ${reason} after ${requests.length} of ${steps.length} main requests`);
    timings.push({ requestMs: requests[0]!.receivedAt - start, turnMs });
  }
  return timings;
}

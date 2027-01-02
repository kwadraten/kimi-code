import { z } from 'zod';

import type { PairedOutcome } from './contracts';

const SideSchema = z.union([z.string(), z.number().int()]).transform(String);

const AresRowSchema = z
  .object({
    map: z.string(),
    side: SideSchema,
    enemy_side: SideSchema,
    opponent: z.string(),
    seed: z.number().int(),
    swap: z.boolean(),
    shroud: z.boolean(),
    outcome: z.enum(['win', 'loss', 'draw', 'timeout', 'error', 'invalid', 'unverified']),
    opponent_forfeit: z.boolean().optional(),
    seconds: z.number().min(0).optional(),
  })
  .loose();
export type AresRow = z.infer<typeof AresRowSchema>;

const AresSummarySchema = z.object({ shroud: z.boolean(), rows: z.array(z.record(z.string(), z.unknown())) }).loose();

function wholeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function readRows(text: string): unknown[] {
  const value = wholeJson(text);
  if (Array.isArray(value)) return value;
  const summary = AresSummarySchema.safeParse(value);
  if (summary.success) return summary.data.rows.map((row) => ({ shroud: summary.data.shroud, ...row }));
  return text
    .split('\n')
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as unknown);
}

export function parseAresRows(text: string): AresRow[] {
  return readRows(text).map((value, index) => {
    const parsed = AresRowSchema.safeParse(value);
    if (!parsed.success) {
      const [issue] = parsed.error.issues;
      throw new TypeError(
        `Ares result row ${String(index + 1)} is invalid: ${issue?.path.join('.') ?? '(root)'}: ${issue?.message ?? 'unknown'}`,
      );
    }
    return parsed.data;
  });
}

function token(value: string): string {
  return value.replaceAll(/[^A-Za-z0-9._:/-]+/g, '-');
}

function rowKey(row: AresRow): string {
  return JSON.stringify([row.map, row.side, row.enemy_side, row.opponent, row.seed, row.swap, row.shroud]);
}

function indexRows(rows: readonly AresRow[], arm: string): Map<string, AresRow> {
  const indexed = new Map<string, AresRow>();
  for (const row of rows) {
    const key = rowKey(row);
    if (indexed.has(key)) throw new TypeError(`the ${arm} arm reports ${key} twice`);
    indexed.set(key, row);
  }
  return indexed;
}

const PLAYED = new Set(['win', 'loss', 'draw', 'timeout']);

export function pairAresRows(
  baseline: readonly AresRow[],
  candidate: readonly AresRow[],
): PairedOutcome[] {
  const left = indexRows(baseline, 'baseline');
  const right = indexRows(candidate, 'candidate');
  const missing = [...left.keys()].find((key) => !right.has(key)) ?? [...right.keys()].find((key) => !left.has(key));
  if (missing !== undefined) throw new TypeError(`the arms are not paired: ${missing} has only one result`);
  if (left.size === 0) throw new TypeError('the arms contain no results');
  return [...left].map(([key, base]): PairedOutcome => {
    const other = right.get(key)!;
    const failed = [base, other].filter((row) => !PLAYED.has(row.outcome));
    const outcome = (row: AresRow): PairedOutcome['baseline'] =>
      PLAYED.has(row.outcome) ? (row.outcome as PairedOutcome['baseline']) : 'invalid';
    const fault =
      failed.length === 0
        ? undefined
        : failed.every((row) => row.outcome === 'invalid' && row.opponent_forfeit === true)
          ? 'opponent'
          : failed.some((row) => row.outcome === 'error' || row.outcome === 'unverified')
            ? 'environment'
            : PLAYED.has(base.outcome)
              ? 'candidate'
              : 'baseline';
    return {
      map: token(base.map),
      opponent: token(base.opponent),
      seed: base.seed,
      seat: base.swap ? 'swapped' : 'normal',
      condition: token(`${base.side}-${base.enemy_side}-${base.shroud ? 'shroud' : 'open'}`),
      baseline: outcome(base),
      candidate: outcome(other),
      ...(fault === undefined ? {} : { fault }),
    };
  });
}

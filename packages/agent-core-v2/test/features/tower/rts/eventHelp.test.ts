import { describe, expect, it } from 'vitest';

import { MethodPackageSchema, plannedMatches, type EvaluationRequest } from '#/features/tower/rts/contracts';
import { RTS_EVENT_HELP } from '#/features/tower/rts/eventHelp';
import { parseRtsEvent } from '#/features/tower/rts/events';
import { RTS_ROLE_DEFINITIONS, type RtsEventType } from '#/features/tower/rts/roles';

import { RUSH } from './fixtures';

const SENDABLE = [...new Set(Object.values(RTS_ROLE_DEFINITIONS).flatMap((role) => role.events))];

describe('RTS message help', () => {
  it.each(SENDABLE)('shows an example of %s that is accepted as written', (type: RtsEventType) => {
    const body = JSON.stringify({ schemaVersion: 1, eventId: 'example', payload: RTS_EVENT_HELP[type]?.example });
    expect(parseRtsEvent(type, body)).toMatchObject({ ok: true });
  });

  it.each([
    [
      'rts.replay-analysis.v1',
      { analysisId: 'a', own: { available: true, timeline: ['f300 refinery placed'] }, enemy: {} },
      'own.timeline.0: Invalid input: expected object, received string; enemy: matches none of its 2 forms. Valid form, with values from another match: {"own":{"available":true,"timeline":[{"frame":1900,"fact":"first tank started"}],"production":"one factory"},"enemy":',
    ],
    ['rts.architecture-gap.v1', { action: 'report', gapId: 'g' }, 'capability: Invalid input: expected string, received undefined; '],
    ['rts.method-ready.v1', { methodId: 'hold' }, 'method: Invalid input: expected object, received undefined; (root): Unrecognized key: "methodId". Valid form'],
  ] as const)('names the field and shows its valid form when %s is refused', (type, payload, reason) => {
    const result = parseRtsEvent(type, JSON.stringify({ schemaVersion: 1, eventId: 'e', payload }));
    expect(result.ok ? '' : result.reason).toContain(reason);
  });

  it('budgets exactly the matches its example panel plays', () => {
    const { key, budget } = RTS_EVENT_HELP['rts.evaluation-requested.v1']!.example as EvaluationRequest;
    expect(budget.matches).toBe(plannedMatches(key));
  });

  it.each([
    [{ id: 'start', completed: ['first'] }, 'entry state "start" is reserved'],
    [{ id: 'ready', completed: ['open'] }, `entry state "ready" lists open, but "completed" takes ids of this method's own subtasks: first, second`],
    [{ id: 'ready', completed: ['second'] }, 'entry state "ready" completes "second" without first, which it follows'],
  ])('names the one rule that entry state %o breaks', (state, message) => {
    const subtasks = [{ id: 'first', task: 'attack' }, { id: 'second', task: 'attack', after: ['first'] }];
    const result = MethodPackageSchema.safeParse({ ...RUSH, subtasks, interruptPoints: [], entryStates: [state] });
    expect(result.error?.issues.map((issue) => issue.message)).toEqual([expect.stringContaining(message)]);
  });
});

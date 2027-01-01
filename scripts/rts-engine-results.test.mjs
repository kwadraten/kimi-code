import assert from 'node:assert/strict';
import test from 'node:test';

import { engineVersionId } from './rts-engine/engine.mjs';
import { cellsOf, pairOutcomes, readOutcome, readTimings, requestProblems } from './rts-engine/results.mjs';

const key = {
  fidelity: 'L4', engineMode: 'official', engineVersion: 'vera-0.5.0/arena-3/abc', baseline: 'default', botBuild: 'bot-1',
  maps: ['DUNE'], opponents: ['native-easy', 'rival'], seeds: [1, 2], pairing: 'swap-seats',
};
const bots = {
  baseline: { id: 'default' }, candidate: { id: 'bot-1' }, opponents: { rival: {} }, match: { side: 6, enemySide: 0, waypoints: { DUNE: [0, 1] } },
};
const proof = { difficulty: 'easy', nonPassiveHouses: 2, human: false, commandDriven: false };
const finished = (override = {}) => ({
  bots: { p1: 'bot', p2: 'native-easy' }, status: 'finished', winner: 'p1', faults: null, timingFault: null, nativeAiProof: proof, ...override,
});

await test('plays every map, opponent, seed and seat once per arm', () => {
  assert.equal(cellsOf(key).length, 8);
  assert.equal(cellsOf({ ...key, pairing: 'same-seat' }).length, 4);
  assert.deepEqual(requestProblems({ key, reservation: { matches: 16 } }, { engineVersion: key.engineVersion, bots }), []);
});

await test('refuses a job that this run cannot answer', () => {
  const job = {
    key: { ...key, fidelity: 'L3', engineVersion: 'other', baseline: 'x', botBuild: 'y', maps: ['ICE'], opponents: ['nobody'] },
    reservation: { matches: 1 },
  };
  const problems = requestProblems(job, { engineVersion: key.engineVersion, bots }).join('\n');
  for (const part of ['not L3', 'engineVersion "other"', 'baseline "x"', 'botBuild "y"', 'opponent "nobody"', 'map "ICE"', 'needs 8 matches']) {
    assert.ok(problems.includes(part), part);
  }
});

await test('reads the winner only from a clean match against the proven opponent', () => {
  const outcome = (override) => readOutcome(finished(override), 'native-easy');
  assert.equal(outcome().outcome, 'win');
  assert.equal(outcome({ winner: 'p2' }).outcome, 'loss');
  assert.equal(outcome({ winner: null }).outcome, 'draw');
  assert.equal(outcome({ status: 'timeout', winner: null }).outcome, 'timeout');
  assert.equal(outcome({ faults: { p1: 'crash' }, winner: 'p2', status: 'forfeit' }).fault, 'bot');
  assert.equal(outcome({ faults: { p2: 'crash' } }).fault, 'opponent');
  for (const override of [{ timingFault: 'stall' }, { nativeAiProof: { ...proof, difficulty: 'hard' } }, { bots: { p1: 'bot', p2: 'x' } }, { status: 'aborted' }]) {
    assert.equal(outcome(override).fault, 'environment');
  }
  assert.equal(readOutcome(undefined, 'native-easy').fault, 'environment');
});

await test('names who spoiled a pair', () => {
  const cell = { map: 'DUNE', opponent: 'native-easy', seed: 1, seat: 'normal' };
  const pair = (baseline, candidate) => pairOutcomes(cell, baseline, candidate, '6-0-shroud');
  const bad = (fault) => ({ outcome: 'invalid', fault });
  assert.deepEqual(pair({ outcome: 'loss' }, { outcome: 'win' }), { ...cell, condition: '6-0-shroud', baseline: 'loss', candidate: 'win' });
  assert.equal(pair({ outcome: 'win' }, bad('bot')).fault, 'candidate');
  assert.equal(pair(bad('bot'), { outcome: 'win' }).fault, 'baseline');
  assert.equal(pair(bad('opponent'), bad('bot')).fault, 'candidate');
  assert.equal(pair(bad('environment'), bad('bot')).fault, 'environment');
});

await test('reports the slowest decisions in milliseconds', () => {
  const text = Array.from({ length: 100 }, (_, index) => JSON.stringify({ micros: (index + 1) * 1000 })).join('\n');
  assert.deepEqual(readTimings(`${text}\n{"note":1}\n`), { p95: 95, max: 100 });
  assert.equal(readTimings(''), undefined);
});

await test('binds the engine version to the binary', () => {
  assert.equal(engineVersionId('ra-arena-vera 0.1.0 (VR1 v6; vera=0.5.0 upstream=f13 patch=arena-3; replay=7)', 'a'.repeat(64)), 'vera-0.5.0/arena-3/aaaaaaaaaaaa');
  assert.throws(() => engineVersionId('something else', 'a'.repeat(64)), /unknown version/);
});

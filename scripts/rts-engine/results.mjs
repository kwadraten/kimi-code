const NATIVE_DIFFICULTY = { 'native-easy': 'easy', 'native-medium': 'normal', 'native-brutal': 'hard' };
export const NATIVE_OPPONENTS = Object.keys(NATIVE_DIFFICULTY);
export const BOT = 'bot';

export function cellsOf(key) {
  const seats = key.pairing === 'swap-seats' ? ['normal', 'swapped'] : ['normal'];
  return key.maps.flatMap((map) =>
    key.opponents.flatMap((opponent) => key.seeds.flatMap((seed) => seats.map((seat) => ({ map, opponent, seed, seat })))),
  );
}

export function requestProblems(job, { engineVersion, bots }) {
  const { key, reservation } = job;
  const problems = [];
  const same = (name, wanted, actual) => {
    if (wanted !== actual) problems.push(`the job asks for ${name} "${wanted}", but this run has "${actual}"`);
  };
  if (key.fidelity !== 'L4' || key.engineMode !== 'official') {
    problems.push(`this command plays complete official matches (L4), not ${key.fidelity} in ${key.engineMode} mode`);
  }
  same('engineVersion', key.engineVersion, engineVersion);
  same('baseline', key.baseline, bots.baseline.id);
  same('botBuild', key.botBuild, bots.candidate.id);
  const known = new Set([...NATIVE_OPPONENTS, ...Object.keys(bots.opponents ?? {})]);
  for (const opponent of key.opponents) {
    if (!known.has(opponent)) problems.push(`unknown opponent "${opponent}"; known: ${[...known].join(', ')}`);
  }
  for (const map of key.maps) {
    if (bots.match.waypoints?.[map] === undefined) problems.push(`no start positions for map "${map}" in match.waypoints`);
  }
  const planned = cellsOf(key).length * 2;
  if (planned > reservation.matches) problems.push(`the panel needs ${planned} matches, but ${reservation.matches} are reserved`);
  return problems;
}

export function readOutcome(result, opponent) {
  if (result === undefined) return { outcome: 'invalid', fault: 'environment', reason: 'the judge wrote no result' };
  const invalid = (fault, reason) => ({ outcome: 'invalid', fault, reason });
  const faults = Object.keys(result.faults ?? {});
  if (result.timingFault) return invalid('environment', `timing fault: ${JSON.stringify(result.timingFault)}`);
  if (result.bots?.p1 !== BOT || result.bots.p2 !== opponent) return invalid('environment', 'the judge played another line-up');
  if (faults.includes('p1')) return invalid('bot', `bot fault: ${JSON.stringify(result.faults.p1)}`);
  if (faults.length > 0) return invalid('opponent', `opponent fault: ${JSON.stringify(result.faults)}`);
  const difficulty = NATIVE_DIFFICULTY[opponent];
  const proof = result.nativeAiProof ?? {};
  const proven = proof.difficulty === difficulty && proof.nonPassiveHouses === 2 && proof.human === false && proof.commandDriven === false;
  if (difficulty !== undefined && !proven) return invalid('environment', 'the engine did not confirm the built-in opponent');
  if (result.status === 'timeout' && (result.winner ?? null) === null) return { outcome: 'timeout' };
  if (result.status !== 'finished') return invalid('environment', `unexpected status "${result.status}"`);
  const winner = result.winner ?? null;
  return { outcome: winner === 'p1' ? 'win' : winner === 'p2' ? 'loss' : 'draw' };
}

export function pairOutcomes(cell, baseline, candidate, condition) {
  const arms = [['baseline', baseline], ['candidate', candidate]];
  const faults = arms.filter(([, arm]) => arm.outcome === 'invalid').map(([name, arm]) => (arm.fault === 'bot' ? name : arm.fault));
  const fault = ['environment', 'candidate', 'baseline', 'opponent'].find((name) => faults.includes(name));
  return {
    ...cell,
    condition,
    baseline: baseline.outcome,
    candidate: candidate.outcome,
    ...(fault === undefined ? {} : { fault }),
  };
}

export function readTimings(text) {
  const times = text
    .split('\n')
    .filter((line) => line.includes('"micros"'))
    .map((line) => JSON.parse(line).micros)
    .filter((value) => typeof value === 'number')
    .toSorted((a, b) => a - b);
  if (times.length === 0) return undefined;
  return { p95: times[Math.ceil(times.length * 0.95) - 1] / 1000, max: times.at(-1) / 1000 };
}

// Plays one claimed evaluation job on the real engine and writes its result for tower.rts.settle.
// Usage: node scripts/rts-engine/run-matches.mjs --job <jobFile> --bots <bots.json>
//          [--out <folder>] [--game <dir>] [--jobs <n>] [--host <file>] [--judge <file>]
//        node scripts/rts-engine/run-matches.mjs --describe
import { spawn } from 'node:child_process';
import { existsSync, writeFileSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { availableParallelism } from 'node:os';
import { basename, dirname, join, relative, resolve } from 'node:path';
import process from 'node:process';
import { parseArgs } from 'node:util';

import { DEFAULT_HOST, DEFAULT_JUDGE, describeEngine, sha256 } from './engine.mjs';
import { BOT, cellsOf, NATIVE_OPPONENTS, pairOutcomes, readOutcome, readTimings, requestProblems } from './results.mjs';

const { values: options } = parseArgs({
  options: {
    job: { type: 'string' },
    bots: { type: 'string' },
    out: { type: 'string' },
    game: { type: 'string', default: process.env['RA2_DIR'] },
    jobs: { type: 'string', default: String(Math.min(4, Math.max(1, availableParallelism() - 1))) },
    host: { type: 'string', default: DEFAULT_HOST },
    judge: { type: 'string', default: DEFAULT_JUDGE },
    describe: { type: 'boolean', default: false },
  },
});

const print = (value) => process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
const readJson = async (file) => JSON.parse(await readFile(file, 'utf8'));
const readOptional = (file) => readFile(file, 'utf8').catch(() => undefined);

function run(command, args, { log, cwd, signal }) {
  return new Promise((done) => {
    const child = spawn(command, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32' });
    const output = [];
    child.stdout.on('data', (chunk) => output.push(chunk));
    child.stderr.on('data', (chunk) => output.push(chunk));
    const stop = () => {
      try {
        if (process.platform === 'win32') child.kill();
        else if (child.pid !== undefined) process.kill(-child.pid, 'SIGKILL');
      } catch {}
    };
    signal.addEventListener('abort', stop, { once: true });
    if (signal.aborted) stop();
    const finish = (code) => {
      signal.removeEventListener('abort', stop);
      const text = Buffer.concat(output).toString('utf8');
      writeFileSync(log, text);
      done({ code, text });
    };
    child.once('error', (error) => {
      output.push(Buffer.from(String(error)));
      finish(-1);
    });
    child.once('close', finish);
  });
}

function botEntry(spec, folder, map) {
  const fill = (text) => text.replaceAll('{dir}', folder).replaceAll('{map}', map);
  return { kind: 'exe', path: resolve(spec.command), args: (spec.args ?? []).map(fill) };
}

function matchConfig({ bots, arm, cell, folder }) {
  const { match } = bots;
  const starts = match.waypoints[cell.map];
  const [own, enemy] = cell.seat === 'swapped' ? starts.toReversed() : starts;
  const opponent = bots.opponents?.[cell.opponent];
  return {
    rules: 'full',
    map: cell.map,
    bots: {
      [BOT]: botEntry(bots[arm], folder, cell.map),
      ...(opponent === undefined ? {} : { [cell.opponent]: botEntry(opponent, folder, cell.map) }),
    },
    intervalFrames: 16,
    maxFrames: match.maxFrames ?? 60_000,
    scenarioSeed: cell.seed,
    shroud: match.shroud ?? true,
    fogOfWar: false,
    crates: false,
    botMs: match.botMs ?? 600,
    startingCredits: match.startingCredits ?? 10_000,
    superweapons: match.superweapons ?? false,
    unitCount: 0,
    repeats: 1,
    trace: 'none',
    shortGame: true,
    mcvRedeploy: true,
    lineup: [
      { bot: BOT, side: match.side, waypoint: own },
      { bot: cell.opponent, side: match.enemySide, waypoint: enemy },
    ],
  };
}

async function playMatch({ bots, arm, cell, folder, signal }) {
  await mkdir(folder, { recursive: true });
  const config = join(folder, 'config.json');
  await writeFile(config, `${JSON.stringify(matchConfig({ bots, arm, cell, folder }), null, 2)}\n`);
  const judge = resolve(options.judge);
  const host = resolve(options.host);
  const game = resolve(options.game);
  await run(
    judge,
    ['run', '--config', config, '--game', game, '--vera-host', host, '--out', join(folder, 'match'), '--allow-exe-bots'],
    { log: join(folder, 'judge.log'), cwd: folder, signal },
  );
  const row = (await readOptional(join(folder, 'match/results.jsonl')))?.replace(/^\uFEFF/, '').trim();
  const result = row === undefined || row === '' ? undefined : JSON.parse(row.split('\n')[0]);
  const outcome = readOutcome(result, cell.opponent);
  const replay = join(folder, 'match/replays/round-1.json');
  const played = { ...outcome, frames: result?.frames?.[0], stateHash: result?.stateHash };
  if (existsSync(replay)) {
    const check = await run(host, ['verify', '--replay', replay, '--ra2-dir', game], { log: join(folder, 'verify.log'), cwd: folder, signal });
    played.replay = { path: replay, sha256: await sha256(replay) };
    played.verified = check.code === 0 && check.text.includes(`hash=${result?.stateHash}`);
    if (!played.verified && played.outcome !== 'invalid') {
      Object.assign(played, { outcome: 'invalid', fault: 'environment', reason: 'the replay does not reproduce the match' });
    }
  } else if (played.outcome !== 'invalid') {
    Object.assign(played, { outcome: 'invalid', fault: 'environment', reason: 'the match left no replay' });
  }
  const { timings } = bots[arm];
  const text = timings === undefined ? undefined : await readOptional(timings.replaceAll('{dir}', folder).replaceAll('{map}', cell.map));
  return { ...played, timings: text === undefined ? undefined : readTimings(text) };
}

async function main() {
  const engine = await describeEngine(resolve(options.host));
  if (options.describe) {
    print({ ...engine, engineMode: 'official', fidelity: 'L4', opponents: NATIVE_OPPONENTS });
    return;
  }
  for (const name of ['job', 'bots', 'game']) {
    if (options[name] === undefined) throw new Error(`--${name} is required${name === 'game' ? ', or set RA2_DIR to your Yuri\'s Revenge folder' : ''}`);
  }
  if (!existsSync(resolve(options.judge))) throw new Error(`no match judge at ${options.judge} — build it with "node scripts/rts-engine/build.mjs"`);
  const job = await readJson(options.job);
  const bots = await readJson(options.bots);
  const out = resolve(options.out ?? job.resultsDir);
  if (existsSync(join(out, 'matches'))) throw new Error(`${out} already holds a run; use a new folder`);
  const problems = requestProblems(job, { engineVersion: engine.engineVersion, bots });
  if (problems.length > 0) throw new Error(`the job does not fit this run:\n- ${problems.join('\n- ')}`);

  const binaries = {
    baseline: await sha256(resolve(bots.baseline.command)),
    candidate: await sha256(resolve(bots.candidate.command)),
  };
  const started = performance.now();
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), job.reservation.wallClockMs);
  const stop = () => deadline.abort();
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  const cells = cellsOf(job.key);
  const queue = cells.flatMap((cell, index) => ['baseline', 'candidate'].map((arm) => ({ cell, index, arm })));
  const results = cells.map(() => ({}));
  let matchesPlayed = 0;
  const worker = async () => {
    while (queue.length > 0 && !deadline.signal.aborted) {
      const { cell, index, arm } = queue.shift();
      const folder = join(out, 'matches', `${String(index).padStart(3, '0')}-${arm}`);
      matchesPlayed += 1;
      const played = await playMatch({ bots, arm, cell, folder, signal: deadline.signal });
      results[index][arm] = played;
      process.stderr.write(`${cell.map} vs ${cell.opponent} seed ${cell.seed} ${cell.seat} ${arm}: ${played.outcome}${played.reason === undefined ? '' : ` (${played.reason})`}, ${played.frames ?? 0} frames\n`);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Number(options.jobs)) }, worker));
  clearTimeout(timer);
  const wallClockMs = Math.round(performance.now() - started);
  if (deadline.signal.aborted) {
    print({ failed: 'the run was stopped before every match finished', matchesPlayed, wallClockMs });
    process.exitCode = 1;
    return;
  }

  const { match } = bots;
  const condition = `${match.side}-${match.enemySide}-${(match.shroud ?? true) ? 'shroud' : 'open'}`;
  const played = results.flatMap(({ baseline, candidate }) => [baseline, candidate]);
  const timings = results.map(({ candidate }) => candidate.timings).filter((value) => value !== undefined);
  const resultsRoot = dirname(out);
  const differing = results.filter(({ baseline, candidate }) => baseline.stateHash !== candidate.stateHash).length;
  const body = {
    scope: `complete matches of ${bots.baseline.id} and ${bots.candidate.id} on ${engine.versionLine}; every replay was simulated again`,
    engine: { version: engine.engineVersion, mode: 'official' },
    pairs: cells.map((cell, index) => pairOutcomes(cell, results[index].baseline, results[index].candidate, condition)),
    checks: [
      { name: 'replay-verify', passed: played.every((item) => item.verified === true), detail: `${played.filter((item) => item.verified).length} of ${played.length} replays reproduce the recorded final state` },
      { name: 'arms-differ', passed: differing > 0, detail: `${differing} of ${cells.length} pairs ended in different game states; a pair with the same state says nothing about the candidate` },
      { name: 'binaries', passed: true, detail: `engine ${engine.sha256}; baseline ${binaries.baseline}; candidate ${binaries.candidate}` },
    ],
    ...(timings.length === cells.length
      ? {
          performance: {
            decisionP95Ms: Math.max(...timings.map((item) => item.p95)),
            decisionMaxMs: Math.max(...timings.map((item) => item.max)),
            timeouts: results.filter(({ candidate }) => candidate.fault === 'bot').length,
          },
        }
      : {}),
    replays: played.flatMap(({ replay }) => (replay === undefined ? [] : [{ path: relative(resultsRoot, replay.path).replaceAll('\\', '/'), sha256: replay.sha256 }])),
    matchesPlayed,
    wallClockMs,
  };
  await writeFile(join(out, 'result.json'), `${JSON.stringify(body, null, 2)}\n`);
  print({
    resultsFile: `${basename(out)}/result.json`,
    pairs: body.pairs,
    performance: body.performance,
    checks: body.checks,
    matchesPlayed,
    wallClockMs,
  });
}

try {
  await main();
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
}

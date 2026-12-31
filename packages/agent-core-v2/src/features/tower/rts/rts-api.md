# tower.rts — research registry, shared Runner, and release gate

`tower.rts.*` reads and writes only `.tower/rts/`. It never starts an engine, spawns an agent, merges a branch, or publishes a bot. Agents, missions, reviews, and merges stay with the other `tower.*` calls. Failures throw.

## Roles

Pass `role` to `tower.spawn`: `architecture`, `strategy`, `counter`, `transition`, or `validation` for workers and `reviewer` for reviewers. A respawned worker, and every reviewer of that mission's branch, picks up the mission's role even when you omit it. `prompt_profile` is `claude-inspired-v1` (default) or `tower-core`; use `tower-core` only as the control arm of a prompt experiment. Both keep the Tower protocol and the four core disciplines.

## Read

- `await tower.rts.status()` — registered packages, evidence, jobs, budget, open issues, the three graphs, the current snapshot, and `recovery`: what to do with each agent after an interruption. Follow `recovery`; `ask-human` always means the user decides.
- `await tower.rts.get({ kind, id })` — one full record. Kinds: method, transition, counter, library, transitionSet, genome, job, evidence, issue, snapshot, event, run.
- `await tower.rts.help({ event })` — the payload schema of one RTS message.
- `await tower.rts.gate({ genomeHash, candidateCommit, botBuild, baseline, engineVersion, policy? })` — release blocks, without changing anything.

## Search

- `tower.rts.freeze({ kernel?, kernelMission? })` — build an immutable method library and transition set from the registered packages. Pass the kernel once per interface version, with the architecture mission that delivered it.
- `tower.rts.evolve({ seed, size, parents?, candidate?, evaluate?, wallClockMsPerJob? })` — the deterministic genetic actor. The same registry content and seed give the same genomes. It repairs or rejects illegal combinations at L0. `candidate` is the build under study: `{ baseline, botBuild, candidateCommit, engineVersion }`. Parents are chosen only from training evidence for that exact build, library, transition set, and interface; holdout and regression results never influence the search. `evaluate` is a panel (`baseline`, `botBuild`, `candidateCommit`, `engineVersion`, `engineMode`, `panel`, `maps`, `opponents`, `seeds`, `pairing`, `fidelity`); it requests only evidence that does not exist yet, and also serves as `candidate` when you leave that out.
- `tower.rts.assess({ fidelity, candidate, eta? })` — asynchronous halving over the training evidence of that build at one level. Inconclusive candidates and candidates with a unique capability are held, not dropped. A scenario counts as unique only when every other measured genome was measured there and did not gain.
- `tower.rts.decide({ genomeHash, candidate, level, decision, reason, evidence? })` — record a decision for one exact candidate, including `skip` for a level you leave out. The release gate needs evidence or a recorded skip for L1, L2, and L3, and accepts either only for the candidate it checks.
- `tower.rts.qualify({ resultsFile, policy? })` — register how a fast engine mode compares with the official engine. The file holds `{ mode: "exact-fast", engineVersion, referenceVersion, runs: [{ map, seed, referenceHashes, fastHashes }] }` with one state hash per frame, or `{ mode: "approx-fast", engineVersion, referenceVersion, candidates: [{ genomeHash, referenceDelta, fastDelta }] }`. A job that names an unqualified fast mode is refused. Skipping frames or changing `tickMs` does not make an equivalent mode.

## Runner

The Runner is the only way to run engine matches. Identical requests share one job, and finished results are reused.

1. `tower.rts.budget({ matches, wallClockMs })` — total limits. A job waits until the budget covers its matches and wall clock.
2. `tower.rts.request({ key, budget, priority?, reason })` — ask for evidence yourself. Workers send `rts.evaluation-requested.v1` instead.
3. `tower.rts.claim({ limit?, graceMs? })` — take leases. Run each claimed job with the project's engine command as a background task, under your normal permissions, and write its result under `.tower/rts/results/`.
4. `tower.rts.settle({ jobId, leaseId, resultsFile })` — record a result file with the evidence fields `pairs`, `checks`, `behavior`, `engine`, `performance`, `elo`, `replays`, `checkpoints`, `scope`, `matchesPlayed`, and `wallClockMs`. Replays and checkpoints are paths inside the results directory with their `sha256`, which is checked. For Ares experiment rows use `ares: { baselineFile, candidateFile }` with `body: { scope, performance?, ... }`. Never type outcomes by hand.
5. `tower.rts.heartbeat({ jobId, leaseId, extendMs })` reserves more wall clock for a long run, up to the job's own budget; request the same key again with a larger `wallClockMs` to raise that budget. Stop a run that reaches its reservation: a result that used more matches or wall clock than reserved is charged but not accepted as evidence. Use `tower.rts.fail({ jobId, leaseId, error, matchesPlayed, wallClockMs, retry? })` when a run breaks. The budget of a request covers one attempt. An expired lease is charged in full and retried, three attempts in total.

Levels: L0 structure only. L1 replays recorded states through the baseline and the candidate and reports `behavior`: states compared, states whose commands changed, and changed samples; a passed check alone is refused. L2 uses the abstract model or a qualified approximate engine. L3 branches from an engine checkpoint with both sides, both bots, and RNG restored. L4 is complete matches on the official engine. A lower level never proves what a higher one tests.

## Issues

| Level and status | Completion | Promotion |
| --- | --- | --- |
| blocker, open or accepted | refused | refused |
| blocker, resolved | allowed | allowed |
| blocker, declined | allowed once the current discipline report no longer cites it | allowed |
| degraded, open | allowed | refused |
| degraded, answered | allowed | allowed |
| improvement | allowed | allowed |

`accepted` means the responsible role works on it, not that it is done. `resolved` names the commit that delivers the capability. `declined` means the work must do without it. An architecture gap is answered with `rts.architecture-gap.v1`. A validation failure is closed only with `rts.validation-resolution.v1`: the responsible role reports the fix commit, then a validation worker cites passing evidence for that commit on the failing map and seed.

## Release

- `tower.rts.promote({ ...gate input, notes? })` — runs the release gate and, when nothing blocks, stores an immutable snapshot that points at the previous one. It needs every contributing mission merged through `tower.merge`, the candidate at the base tip, official L4 results on the training and holdout panels, the complete AI regression, and no open blocker. A changed input makes earlier evidence stale. A conflict-free rebase keeps the code review, but not the behavior evidence.
- `tower.rts.rollback({ reason })` — point back at the previous snapshot.

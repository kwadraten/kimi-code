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
- `tower.rts.evolve({ seed, size, parents?, evaluate?, wallClockMsPerJob? })` — the deterministic genetic actor. The same registry content and seed give the same genomes. It repairs or rejects illegal combinations at L0. `evaluate` is a panel (`baseline`, `botBuild`, `candidateCommit?`, `engineVersion`, `engineMode`, `panel`, `maps`, `opponents`, `seeds`, `pairing`, `fidelity`) and requests only evidence that does not exist yet.
- `tower.rts.assess({ fidelity, eta? })` — asynchronous halving over the evidence at one level. Inconclusive candidates and candidates with a unique capability are held, not dropped.
- `tower.rts.decide({ genomeHash, level, decision, reason, evidence? })` — record a decision, including `skip` for a level you leave out. The release gate needs evidence or a recorded skip for L1, L2, and L3.

## Runner

The Runner is the only way to run engine matches. Identical requests share one job, and finished results are reused.

1. `tower.rts.budget({ matches, wallClockMs })` — total limits. Jobs that play matches wait until the budget covers them.
2. `tower.rts.request({ key, budget, priority?, reason })` — ask for evidence yourself. Workers send `rts.evaluation-requested.v1` instead.
3. `tower.rts.claim({ limit?, graceMs? })` — take leases. Run each claimed job with the project's engine command as a background task, under your normal permissions, and write its result under `.tower/rts/results/`.
4. `tower.rts.settle({ jobId, leaseId, resultsFile })` — record a result file with the evidence fields `pairs`, `checks`, `performance`, `elo`, `replays`, `checkpoints`, `scope`, `matchesPlayed`, and `wallClockMs`. For Ares experiment rows use `ares: { baselineFile, candidateFile }` with `body: { scope, performance?, ... }`. Never type outcomes by hand.
5. `tower.rts.heartbeat({ jobId, leaseId, extendMs })` for long runs, and `tower.rts.fail({ jobId, leaseId, error, matchesPlayed, wallClockMs, retry? })` when a run breaks. An expired lease is charged in full and retried, three attempts in total.

Levels: L0 structure only; L1 replay shows a behavior change; L2 abstract model or calibrated approximate engine; L3 branch from one engine snapshot with both sides, both bots, and RNG restored; L4 official engine only. A lower level never proves what a higher one tests.

## Release

- `tower.rts.promote({ ...gate input, notes? })` — runs the release gate and, when nothing blocks, stores an immutable snapshot that points at the previous one. It needs every contributing mission merged through `tower.merge`, the candidate at the base tip, official L4 results on the training and holdout panels, the complete AI regression, and no open blocker. A changed input makes earlier evidence stale. A conflict-free rebase keeps the code review, but not the behavior evidence.
- `tower.rts.rollback({ reason })` — point back at the previous snapshot.

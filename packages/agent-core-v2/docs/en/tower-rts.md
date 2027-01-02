# Tower RTS Research Module Guide

`src/features/tower/rts/` adds research on real-time-strategy (RTS) game AI to Tower. LLM workers invent methods and transitions, a deterministic search combines them, and a release gate decides what may be promoted. The game AI that comes out runs without this module and without an LLM.

## Boundaries

1. **Tower stays the control plane.** Missions, branches, the inbox, reviews, rebases, and `tower.merge` work as before. RTS state never enters `.tower/comms/state.json`; it lives in `.tower/rts/registry.json` with its own lock.
2. **A spawn without `role` is unchanged.** It has the same system prompt, briefing, tools, roster entry, and log line as before, and it creates no registry. `TowerSendInputSchema` and `evaluateMissionGate` are untouched.
3. **The module never starts an engine.** The tower claims a job, runs the project's engine command through `Bash` under the normal permissions, and settles the result file. This keeps approval, sandboxing, and background tasks in one place.
4. **The release gate comes after the merge gate.** It cannot merge, and it never fills in a mission status that Tower lost.

## Files

| File | Responsibility |
| --- | --- |
| `contracts.ts` | Schemas and hashes: kernel, method package, transition, library, genome, evaluation key, evidence, release snapshot |
| `roles.ts` | Roles, the events each role may send, and tool removals |
| `prompts/` | Core disciplines, the `claude-inspired-v1` package, and the composer |
| `events.ts`, `intake.ts` | `rts.*` messages: strict parsing, registration, routing, and completion checks |
| `registry.ts`, `registryState.ts` | Locked, revisioned storage and its schema |
| `runner.ts` | Evaluation jobs: deduplication, leases, budget ledger, retries |
| `statistics.ts`, `aresAdapter.ts` | Paired deltas, sequential stopping, halving, and import of Ares result rows |
| `l0.ts`, `genetic.ts` | Structure checks and repair, and the genetic actor |
| `execution.ts`, `kernel.ts`, `conformance.ts` | What a method means at run time, the K0 reference kernel, and the check of a real bot's trace against the same rules |
| `issues.ts` | Which issues block completion or promotion, and who may close them |
| `engineModes.ts` | Whether a fast engine mode may be used, and for what |
| `releaseGate.ts` | Release checks and immutable snapshots |
| `recovery.ts`, `continuity.ts` | What to do with each agent after an interruption, and which spawns and resumes are refused |
| `experiment.ts` | Conditions, budgets, and comparison of a prompt A/B experiment |
| `service.ts`, `rts-api.md` | The `tower.rts.*` methods of `TowerExec` and their guide |

## Prompts

The system prompt of an RTS worker is composed in this order: the Tower execution and protocol layers, the core disciplines, the prompt package, and the role. Mission text and tower instructions come later, in the first user message, and end with a precedence note. `prompt_profile` selects `claude-inspired-v1` (default) or `tower-core`, the control arm without the package. The exact layers and briefing of every run are stored by hash in `.tower/rts/prompts/`, and `runs` in the registry records the hashes, model, effective thinking level, tools, and interface version. When a worker completes, Tower adds the tokens that the runtime counted.

To change prompt text, add a version in `prompts/index.ts` instead of editing a released one, so that earlier runs stay reproducible. `prompt_version` spawns with an older version, and a snapshot test holds the text of every released version.

Version 4 asks architecture workers to read primary papers and design falsifiable experiments. They may invent HTN variants. Describe the actual mechanism when there is no adversarial search. Check native routing and public APIs before testing local tactics separately. Parent permissions constrain search. Mark inaccessible sources as unverified.

For iterative research, Tower reads `tower.rts.help()` and coordinates a survey, one change, counterexamples, independent paired validation and review. Mission notes retain evidence, negative outcomes, remaining budget and the next question. Stop at the goal, a limit, a user stop or a missing prerequisite. This is prompt guidance with no background scheduler or release override.

## Time and competition materials

Tell Tower the available work duration, delivery time with zone, and any supplied file paths. Either limit can stand alone. This example allows two hours up to 18:00 UTC+08:00.

```js
await tower.init({
  workBudgetMs: 7_200_000,
  deadline: '2030-05-01T18:00:00+08:00',
  referencePaths: ['games/final.rep', 'notes/opening.md'],
})
console.log((await tower.status()).time)
```

Work starts at initialization. Waiting, builds and matches count once across concurrent agents. Exiting Tower pauses work until reentry. A restart without a clean exit includes downtime. The absolute deadline always advances. Repeating init preserves elapsed work and omitted fields. Clear a limit with `null` or paths with `[]`. After complete teardown of closed missions, initialize the next objective afresh.

Tower, workers and reviewers receive reminders at model requests. They refresh on new turns, missing context, changed settings and expiry, or at the next request after roughly 30 seconds of continuous tool use. Check `time.workRemainingMs`, `time.deadlineRemainingMs` and their minimum `time.remainingMs` for exact balances. Reminders never interrupt tools or force a phase change. Tower decides when to integrate using measured review, build and validation costs. Evaluation jobs have their own `tower.rts.budget`.

Default prompt v6 asks Tower to send the replay path, seats, frames and a specific question for a strong rival in an authorized completed training game. Compare orders with actual outcomes on both sides. Propose a response using legal observations and test it across starts. Keep holdouts separate. Versions 1–5 remain reproducible.

The prompt also asks agents to consult relevant human videos, replays or notes if supplied. Tower gives every worker and reviewer explicit paths, reading instructions and known timestamps, checking access from private worktrees. Pass up to 32 paths or point to an index. Paths confer no permissions. Cite the file and frame, timestamp or section. Separate observations from inferred motives. Report inaccessible sources and proceed with available evidence when none were supplied.

## Messages

RTS messages use `tower.send`. The subject is the event name, and the body is `{ "schemaVersion": 1, "eventId": "...", "payload": { ... } }`. A malformed event, or one that the sender's role may not send, is refused before anything is stored or delivered. A repeated event is neither registered nor delivered twice; the same `eventId` with other content is refused. In `tower.rts.help({ event })`, `output` is a valid example with the rules that the schema cannot express, and `payloadSchema` is the schema. A refused payload names the failing fields and shows their valid form. When a script ignores the result of a refused RTS message, `TowerExec` prints the refusal anyway.

`rts.discipline-report.v1` carries the evidence for the disciplines: data sources and reused APIs, performance figures, and the visual check. `tower.complete` requires a report for the current branch tip, plus the deliverable of the role, a replay analysis for roles that study matches, and an answer to every blocker gap. It also refuses a method whose subtasks use a task that the kernel does not have. A counter may name the method that answers it in `counterMethod`, but only once that method is registered, so the same check applies to it.

## Evaluation

The job ID is the hash of the evaluation key: genome, library, transition set, commits, build, baseline, interface and engine version, engine mode, panel, maps, opponents, seeds, pairing, and fidelity. Change any of these and earlier evidence no longer applies.

| Level | Proves |
| --- | --- |
| L0 | The structure is legal; no match is played |
| L1 | Replaying recorded states through the baseline and the candidate changes commands; a passed check alone is refused |
| L2 | Screening on an abstract model or a qualified approximate engine |
| L3 | Branches from one engine checkpoint |
| L4 | Official engine only; the only level that can support a release |

Every piece of evidence is bound to the candidate commit, build, library, transition set, interface, and engine version. The release gate checks this binding on L1 to L4, and the genetic actor reads only training evidence with the same binding. Parents are drawn by rank from the best fronts.

The statistics follow the definitions that Ares uses: outcomes are paired by map, side, opponent, and seed; the interval is clustered by seed; and sequential decisions use an empirical Bernstein bound. They are written from the definitions; no Ares source is copied.

The default release policy (64 seed clusters, alpha 0.05, worst opponent no lower than -0.1, at most 2% invalid cells, decision time p95 of 200 ms, no timeouts) is a starting point that no real match has calibrated yet. Pass `policy` to override it.

## Engine

`third_party/ra-arena` holds the engine that plays official matches: the headless host from RA Arena, its match judge, and the modified version of VERA20K that both build on. It is a git subtree with only the paths in `third_party/ra-arena.keep.json`. Never edit it by hand; change RA Arena and import the new commit:

```sh
node scripts/sync-ra-arena.mjs <repository> <commit>
```

The script filters the tree before the import, so the artwork that the legal notice of VERA20K reserves never enters the history.

Build the engine with Rust and the .NET 8 SDK, then play one claimed job:

```sh
node scripts/rts-engine/build.mjs
node scripts/rts-engine/run-matches.mjs --job .tower/rts/jobs/<jobId>.json --bots bots.json
```

- `RA2_DIR` or `--game` names the folder with your own copy of the Yuri's Revenge data. This repository does not contain any of it.
- `bots.json` gives the command of each arm and the fixed match settings. [`engine.test.ts`](../../test/features/tower/rts/engine.test.ts) has a complete example with the small bot in `scripts/rts-engine/example-bot.mjs`; that test runs when the engine is built and `RA2_DIR` is set. Bots speak the protocol in `third_party/ra-arena/docs/bot-protocol.md`.
- The command refuses a job whose engine version, baseline, or bot build differs from what it would run. `--describe` prints the engine version for the evaluation key.
- It writes into the `resultsDir` of the job, stops at the reserved wall clock, simulates every replay again, and leaves `result.json` for `tower.rts.settle`. A pair whose two matches ended in the same state says nothing about the candidate, and the check `arms-differ` fails when that holds for all pairs.

Tower itself still starts nothing. The engine is a separate program that exchanges files with it.

## Methods at run time

`execution.ts` holds one state machine for resources, ownership, preconditions, continue conditions, interrupt points, exit states, bridges, and arrival states. `kernel.ts` plans with it, and `conformance.ts` checks traces with it, so the two cannot drift apart. `rts.conform` checks a trace that the real bot exported. The release gate needs a clean trace of the exact build that used every selected method and transition.

## Prompt experiments

`rts.experiment` fixes the conditions and `rts.compare` judges the runs. Arm A is `tower-core`, and arm B is `claude-inspired-v1`. The comparison reads model, effort, tools, prompt, tokens, and matches from the registry, never from the call. It reports the fixed-match and fixed-token budgets apart.

## Recovery

Agent IDs are only unique within a session, so runs are identified by session and agent ID.

| Situation | Action |
| --- | --- |
| Same session, worker running | Leave it running and send a message |
| Same session, worker died or went idle early | Diagnose, then resume the same agent ID |
| Same session, reviewer died | Diagnose, then spawn a fresh reviewer if one is still needed |
| Another session ran the mission | Spawn a new worker; the role is picked up from the registry |
| Tower state was lost | Reconcile Git, the log, and the registry; invent no completion |
| The user stopped the agent | Ask the user, also in later sessions |
| A survey is completed and its worker has finished | Close it with `tower.merge`; the reconcile watch wakes an idle tower for this |

`tower.init()` and `tower.status()` show the open steps whenever `.tower/rts/registry.json` exists. A tower that calls only those two therefore still sees them. Without that file both are unchanged.

`tower.init()` empties the activity log when it creates a lost state again. Before that, the runs that the log shows as merged or stopped by the user are marked in the registry. Runs of a lost state stay in the steps until their branch is merged or the new state has a run of its own. A run that the user stopped stays until a new run has the same role, or until a worker starts after the user has answered about it.

A stop counts as the user's when its reason is one of the two in `isUserStopReason`: the cancellation text of the core, or `USER_STOP_REASON`, which `/tasks` in the terminal sends. This applies to all Tower agents, with or without a role.

For agents with a role, three of these rules are enforced in code, not only in the prompt:

- A reviewer is never resumed.
- A user-stopped agent is neither resumed nor replaced before the user has written another message. Code cannot tell whether that message asks for it, so the prompt still says to ask.
- For a stop from before the session was opened, the message must come after the tower learned of the stop: from `tower.init()`, `tower.status()`, `tower.rts.status()`, or a refused spawn. Otherwise the first "continue the work" in a new session would count as the answer. The rule guards the mission of the stopped agent. Once the tower state was lost, mission IDs no longer match, so it holds back every new worker, with or without a role. A user who asks for the restart in the first message is therefore asked once more.
- A mission never gets a second live worker. This covers resuming a worker beside a live one, and two spawns that prepare at the same time.

Apart from recognizing stops from `/tasks`, agents without a role keep the behavior they had before.

## Baselines

| Source | Commit | License | Use |
| --- | --- | --- | --- |
| [Kimi Code](https://github.com/kwadraten/kimi-code) | `f1919722ee9915f665cb41f746c6fb9c0a9b0f45` | MIT, GPL-3.0-only from this repository on | Extended in place |
| [RA Arena](https://github.com/kwadraten/ra-arena) | `54611fa2c662e100f9633c92f912af234fdfaed0` | GPL-3.0 | The headless host, the judge, the protocol and C++ SDK sources are in `third_party/ra-arena`. Ares is not included; only its result files are read |
| VERA20K 0.5.0, in `third_party/vera20k` of RA Arena | same commit | GPL-3.0-only with additional terms | The modified version in RA Arena is part of the same subtree, and runs as a separate process |

## What is not here

- Fast engine modes and checkpoints: Exact Fast, Approx Fast, and branching from a saved state (L3). The engine core can save and restore a simulation (`sim/snapshot.rs`), but the match host has no command for it yet. `rts.qualify` only judges measurements of such modes. The release gate accepts official L4 results only, so a fast mode can never support a release.
- A game bot. `kernel.ts` is a small reference. A bot implements the same semantics in its own runtime and proves it with traces.
- Results. The only evidence from real matches is for a set of bot parameters, and no prompt experiment or K1 release has been run with this module. [The audit](tower-rts-audit.md) lists what has been verified and what is blocked.

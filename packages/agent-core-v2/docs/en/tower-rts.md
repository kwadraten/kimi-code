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
| `l0.ts`, `genetic.ts`, `kernel.ts` | Structure checks and repair, the genetic actor, and the K0 reference kernel |
| `releaseGate.ts` | Release checks and immutable snapshots |
| `recovery.ts` | What to do with each agent after an interruption |
| `experiment.ts` | Arms of a prompt A/B experiment |
| `service.ts`, `rts-api.md` | The `tower.rts.*` methods of `TowerExec` and their guide |

## Prompts

The system prompt of an RTS worker is composed in this order: the Tower execution and protocol layers, the core disciplines, the prompt package, and the role. Mission text and tower instructions come later, in the first user message, and end with a precedence note. `prompt_profile` selects `claude-inspired-v1` (default) or `tower-core`, the control arm without the package. The exact layers and briefing of every run are stored by hash in `.tower/rts/prompts/`, and `runs` in the registry records the hashes, model, and thinking level.

To change prompt text, raise the version in `prompts/index.ts` instead of editing a released one, so that earlier runs stay reproducible.

## Messages

RTS messages use `tower.send`. The subject is the event name, and the body is `{ "schemaVersion": 1, "eventId": "...", "payload": { ... } }`. A malformed event, or one that the sender's role may not send, is refused before anything is stored or delivered. A repeated event is neither registered nor delivered twice; the same `eventId` with other content is refused.

`rts.discipline-report.v1` carries the evidence for the disciplines: data sources and reused APIs, performance figures, and the visual check. `tower.complete` requires a report for the current branch tip, plus the deliverable of the role, a replay analysis for roles that study matches, and an answer to every blocker gap.

## Evaluation

The job ID is the hash of the evaluation key: genome, library, transition set, commits, build, baseline, interface and engine version, engine mode, panel, maps, opponents, seeds, pairing, and fidelity. Change any of these and earlier evidence no longer applies.

| Level | Proves |
| --- | --- |
| L0 | The structure is legal; no match is played |
| L1 | Replaying recorded states shows a behavior change |
| L2 | Screening on an abstract model or an approximate engine |
| L3 | Branches from one engine snapshot |
| L4 | Official engine only; the only level that can support a release |

The statistics follow the definitions that Ares uses: outcomes are paired by map, side, opponent, and seed; the interval is clustered by seed; and sequential decisions use an empirical Bernstein bound. They are written from the definitions, because Ares is under GPL-3.0.

The default release policy (64 seed clusters, alpha 0.05, worst opponent no lower than -0.1, at most 2% invalid cells, decision time p95 of 200 ms, no timeouts) is a starting point that no real match has calibrated yet. Pass `policy` to override it.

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

## Baselines

| Source | Commit | License | Use |
| --- | --- | --- | --- |
| [Kimi Code](https://github.com/kwadraten/kimi-code) | `f1919722ee9915f665cb41f746c6fb9c0a9b0f45` | MIT | Extended in place |
| [RA Arena](https://github.com/kwadraten/ra-arena), with Ares 0.1.0 in `sparring/rust/ares` | `94dbd216c92aca9256e42ec7de7ae4a0a63e520a` | GPL-3.0 | Result files only; no source is copied |
| VERA20K 0.5.0, in `third_party/vera20k` of RA Arena | same commit | GPL-3.0-only with additional terms | External process only; no source is copied |

## What is not here

- Engine work: profiling, Exact Fast and Approx Fast modes, and engine checkpoints. The release gate accepts official L4 results only, so a fast mode can never support a release.
- A game bot. `kernel.ts` is a small reference that defines how a genome is decomposed, how a transition fires, and how a replay is verified. A bot has to implement the same semantics in its own runtime.
- Results. No match, prompt experiment, or K1 release has been run with this module.

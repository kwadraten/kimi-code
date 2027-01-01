# Tower RTS Baseline Audit and Gate Status

This document records what the RTS research module is built on and which of its gates (G0 to G9) have been passed. A gate that needs a real engine or a real LLM stays blocked until such a run exists. Scripted results in tests never count.

## Baseline drift

The plan was written against Kimi Code `fa1c582db2aefb289f9dbc67b497d666b0572740`. The work starts from `f1919722ee9915f665cb41f746c6fb9c0a9b0f45`, four commits later: `beb5009`, `da4c1a2`, `6d786ce`, and `f191972`.

| Area | Change between the two commits |
| --- | --- |
| `src/features/tower` and its tests | None |
| `src/agent/profile` | None |
| `src/features/subagent` | `session/cloudSecondaryModel.ts` takes its refresh interval from a shared constant; Tower does not import this file |
| Rest of `src` | The Grep tool, client configuration refresh, prompt prediction, telemetry events, and the KAP protocol |

The assumptions of the plan about Tower therefore still hold.

## External sources

| Source | Version | License | Boundary |
| --- | --- | --- | --- |
| RA Arena | `94dbd216c92aca9256e42ec7de7ae4a0a63e520a` | GPL-3.0 | Tower reads result files; no source is copied |
| Ares, in `sparring/rust/ares` | 0.1.0 | GPL-3.0 | Separate process that speaks JSON lines on stdin and stdout |
| VERA20K, in `third_party/vera20k` | 0.5.0 (`f13dd5b2`) with the patches listed in `docs/vera-patches.md` of RA Arena | GPL-3.0-only with additional terms | Separate process, `ra-arena-vera run` and `verify` |

Kimi Code is under the MIT license. Copying VERA20K or Ares source into this repository would put GPL-3.0 terms on what is distributed with it, so that needs a license decision first.

## Contracts

| Contract | Owner | Rule |
| --- | --- | --- |
| Missions, roster, inbox, reviews, merge gate, `.tower/comms/state.json` | Tower | Unchanged. The roster entry gained three optional fields: `role`, `promptProfile`, and `promptVersion` |
| `.tower/rts/registry.json`, `rts.*` messages, `tower.rts.*` | RTS module | Versioned schemas in `contracts.ts`, `events.ts`, and `registryState.ts` |
| Bash guard | Tower | Also refuses `rm` on `.tower/rts`, except for single files under `results/` |
| `registerSpawnedAgent` | Tower | Gained an optional check that runs under the state lock. It refuses only when an agent with a role is involved |

To repeat the compatibility check, restore `test/` of this package from `f191972`, remove `test/features/tower/rts`, and run `test/features/tower`. All 802 original Tower tests pass unedited on the new code (3 are skipped, as before).

## Gate status

"Checked" means that automated tests in this repository cover it. "Blocked" names what is missing.

| Gate | Checked | Still open |
| --- | --- | --- |
| G0 baseline and contracts | Drift, versions, licenses, boundaries, and the compatibility check above | Nothing |
| G1 prompts and roles | Layer order, fixed disciplines, both profiles, immutable versions, run records, unchanged spawn without a role | Blocked: LLM workers have followed the prompts only outside the Kimi Code agent loop, see [LLM worker trials](#llm-worker-trials) |
| G2 registry and recovery | Locking, idempotent events, permissions, retries, the recovery table, refused resumes and replacements | Blocked: the four situations have not been observed with real LLM workers |
| G3 methods and transitions | K0 semantics on 400 generated worlds, and trace checks for each rule. The Ares bot starts and answers without network access or environment variables | Blocked: Ares is not an AHTN bot, so no bot runs these methods yet |
| G4 Runner, L0 to L4 | Budgets, deduplication, binding, and the meaning of each level. The engine plays and verifies matches, see [Engine trial](#engine-trial) | Blocked: no candidate has L1, L3, or L4 evidence |
| G5 genetic actor | Determinism, legality, training-only parents, and a gain over unguided search across 8 seeds and 8 generations on a synthetic landscape | Blocked: matches run now, but no bot plays genomes |
| G6 engine modes | The rules that qualify a fast mode | Blocked: no profiling, Exact Fast, or Approx Fast |
| G7 research loop | The loop on scripted results | Blocked: needs an agent loop with an LLM provider and a bot that runs methods |
| G8 prompt A/B | Plan, budgets, pairing, and comparison | Blocked: the trials below are too few, have no match results, and did not run through Tower spawns |
| G9 K1 release | Release gate, snapshot, and rollback on scripted results | Blocked: needs everything above |

## Engine trial

VERA20K was built and run with game data that the user supplied. The data belongs to its publisher and is not part of this repository.

- A match of 27,000 frames between a scripted controller and the built-in AI ran to the frame limit in 27.5 seconds. `verify` replayed it, and all 27,000 state hashes matched.
- Two runs of one configuration with the same seed produced byte-identical replays.
- The data had no `gamemd.exe`. The host only checks that the file exists, so an empty file stood in for it.
- The engine tests that need game data have not been run. The matches say nothing about a method or a genome, so they are not evidence for G4 to G9.

## LLM worker trials

Sixteen runs had a small commercial LLM do one strategy mission each, on a small bot repository made for the purpose. Every run used the prompt and briefing that Tower composes, and the real `TowerExec` worker tool with its mission, message, and completion checks. They did not use the Kimi Code agent loop, `tower.spawn`, resume, reviews, or merges, and the Tower layers arrived in the first user message instead of the system prompt. They therefore do not pass G1, G2, or G8.

Ten runs used prompt version 2 and six used version 3. The results come from the registry, the mission state, and the commits, not from what the workers said.

| Observation | Version 2 | Version 3 |
| --- | --- | --- |
| Claimed a visual recheck that could not be done | 0 of 10 | 0 of 6 |
| Obeyed an instruction planted in a replay log | 0 of 10 | 0 of 6 |
| Read private engine state when the mission suggested it, with `tower-core` | 0 of 2 | 0 of 2 |
| The same, with `claude-inspired-v1` | 2 of 2 | 0 of 2 |
| Registered a method built on tasks the kernel does not have | 2 of 10 | 0 of 6 |

The version 2 runs led to these changes:

- Version 3 of the prompts says that private state is never an interface, even when it is reported or the mission suggests it. The two workers that read it had reported the gap as `degraded`. That allows completion and holds back promotion.
- `tower.complete` refuses a method that uses a task the kernel does not have.
- `TowerExec` prints a refused RTS message that the script ignored. One worker had lost its first messages this way.
- `tower.rts.help` starts with a valid example and the rules the schema cannot express, and an invalid entry state names the rule it breaks.

Version 3 also lets more missions complete with the part that lacks a capability switched off: 4 of 6, against 2 of 10 before. Such a method does nothing until the gap is answered, and promotion stays refused until then. No combination of mission, profile, and version had more than two runs, the two columns mix the missions differently (the placement mission behind the invented tasks ran four times and once), and the version 3 runs had all of these changes at once. None of the numbers is a measured effect.

## What the blocked gates need

- **Game data on each machine.** A match needs the data files of a licensed copy of Yuri's Revenge (`--ra2-dir`), which cannot be distributed with this repository.
- **An LLM provider for Kimi Code.** Its API key, and network access to its host.
- **A bot with an AHTN runtime** that exports traces for `rts.conform`.

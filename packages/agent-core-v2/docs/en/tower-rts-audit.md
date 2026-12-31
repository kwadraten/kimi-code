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
| G1 prompts and roles | Layer order, fixed disciplines, both profiles, immutable versions, run records, unchanged spawn without a role | Blocked: no run with a real LLM |
| G2 registry and recovery | Locking, idempotent events, permissions, retries, the recovery table, refused resumes and replacements | Blocked: the four situations have not been observed with real LLM workers |
| G3 methods and transitions | K0 semantics on 400 generated worlds, and trace checks for each rule. The Ares bot starts and answers without network access or environment variables | Blocked: Ares is not an AHTN bot, so no bot runs these methods yet |
| G4 Runner, L0 to L4 | Budgets, deduplication, binding, and the meaning of each level | Blocked: no L1, L3, or L4 evidence from a real engine |
| G5 genetic actor | Determinism, legality, training-only parents, and a gain over unguided search across 8 seeds and 8 generations on a synthetic landscape | Blocked: no real match evidence |
| G6 engine modes | The rules that qualify a fast mode | Blocked: no profiling, Exact Fast, or Approx Fast |
| G7 research loop | The loop on scripted results | Blocked: needs a real engine and a real LLM |
| G8 prompt A/B | Plan, budgets, pairing, and comparison | Blocked: needs a real LLM |
| G9 K1 release | Release gate, snapshot, and rollback on scripted results | Blocked: needs everything above |

## What the blocked gates need

- **Game data.** VERA20K builds, and its 47 tests that need no assets pass. A match needs the data files of a licensed copy of Yuri's Revenge (`--ra2-dir`), which cannot be distributed with this repository.
- **An LLM.** A provider, its API key, and network access to its host.
- **A bot with an AHTN runtime** that exports traces for `rts.conform`.

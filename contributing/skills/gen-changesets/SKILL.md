---
name: gen-changesets
description: Use when generating changesets in the kimi-code repository — deciding whether to write one, which package to list, the bump level, and the wording.
---

# Generate Changesets

## Products And Libraries

There is one user-facing product, the CLI with its terminal UI. Workspace packages under `packages/` are dependency libraries.

| Product | Package | Path | Ships via |
|---|---|---|---|
| CLI | `@moonshot-ai/kimi-code` | `apps/kimi-code` | npm + GitHub Release |

Product changesets are user-facing changelog entries (they feed release notes and update prompts). Library changesets are technical entries for the library's own changelog.

## 1. Whether To Write

- **Changed a product's code and users can perceive it** → write for that product (see section 2). If users cannot perceive it, do not write a product entry.
- **Changed a library's source code** → a library entry is optional, because it only feeds the library's own changelog. Public KAP behavior, below, is the exception.
- **Changed public KAP (HTTP API) behavior that external callers can perceive** → write for the owning package (for example `@moonshot-ai/kap-server`); hidden first-party endpoints (`hide: true`) are exempt.
- **A library change flows into a product and is user-perceivable there** → write for the product, in its own file with a user-facing sentence.
  - Changed how `agent-core-v2` resumes a session and users feel the change → a `@moonshot-ai/kimi-code` entry.
  - `agent-core-v2` internal refactor (wire / journal / lifecycle plumbing) → no product entry.
- **Never write changesets for packages ignored in `.changeset/config.json`.**
- When unsure whether users can perceive a change, name where they would see it. If you cannot, do not write a product entry.

## 2. Which Package

- `apps/kimi-code/**` → `@moonshot-ai/kimi-code`
- `packages/<lib>/**` (other libraries) → a `@moonshot-ai/kimi-code` entry when users can perceive the change, plus an optional `<lib>` entry.

To judge whether a library change reaches the CLI, check its consumers (`pnpm why <pkg>`).

One PR may carry several changesets — a library plus the CLI, or several separate changes to the CLI.

## 3. Bump Level

- `patch`: bug fixes, small improvements — when in doubt, use this.
- `minor`: a real new capability users could not do before (a new slash command, a new mode, a new settings surface).
- `major`: only write when a maintainer explicitly asks for it, since it represents a major release of Kimi Code. Otherwise use `minor`, or `patch` if `minor` is also unclear.
- A product entry written because of a library change takes its level from the user-perceivable impact (usually `patch`).

## 4. Wording

- **Product entries**: one short English sentence that a user understands without knowing the code. Say what they will notice, then stop. Leave out the cause, the mechanism, and the list of every place affected. Use at most 40 words. If it does not fit, split it into separate changes or name what they have in common. New features: say plainly what it is plus one line on how to use it, e.g. `Add the /foo slash command to list active sessions. Run /foo to see them.` Experimental features: also state how to enable them (the flag, config key, or env var).
  - Too long: `Key hints such as Esc cancel, the counts that tell how much is hidden, the choices of an approval, the Submit and Cancel buttons of a question, … can no longer be selected.`
  - Good: `When New fullscreen renderer is on in /lab, selecting text no longer copies key hints, buttons, and counts.`
- **Library entries**: honest, technical descriptions for the library's own changelog.
- No file, class, or function names, and no PR numbers. No vague words like refactor, optimize, or improve. No real internal identifiers — use neutral placeholders such as `example.com` or `YOUR_API_KEY`.
- One logical change per changeset; split unrelated changes into separate files.

## 5. Workflow

1. Run `git status` / `git diff --name-only` to see which packages actually changed.
2. Apply section 1; if no changeset is needed, stop.
3. Pick the package(s) and bump level(s), and write the sentence(s) in `.changeset/<short-name>.md`, in the format of the files there.
4. Commit directly without asking for confirmation first; show the changeset file paths and text in your final reply to the user.

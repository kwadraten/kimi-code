# Working with Other Agents

Other AI agents, such as Claude Code, Codex, and Cursor, can give work to your local Kimi Code through [print mode](../reference/kimi-command.md#print-mode). `kimi -p` runs one prompt without asking anything, prints the result, and exits. The session it creates stays on disk, so either side can continue it later.

## Prerequisites

Log in with `kimi login` or configure a model provider first. See [Getting Started](../guides/getting-started.md).

## Install the skill

The `use-kimi-code` skill teaches an agent how to call Kimi Code. Copy `skills/use-kimi-code/SKILL.md` from this repository into your agent's skills folder, or ask your agent to do it:

> Save `skills/use-kimi-code/SKILL.md` from the Kimi Code repository as a local `use-kimi-code` skill.

The copy on the official Kimi Code site also describes a local server that this build does not include, so use the one in this repository.

Then tell your agent what you want in plain language.

## Hand a task to Kimi Code

> Organize our current goal, modified files, and next steps into a handoff brief, give it to my local Kimi Code to continue, and tell me the session ID.

The agent runs a command like this in the project folder:

```sh
kimi -p "$(cat handoff.md)" --output-format stream-json
```

The output includes the session ID. Open that session in the terminal with `kimi -r <session-id>` to watch or take over.

## Discuss a plan over several rounds

> Use the `use-kimi-code` skill to discuss this plan with Kimi for up to 5 rounds, then bring me the conclusion.

Each round continues the same session, so Kimi Code keeps the context:

```sh
kimi -p "Here is my answer to your second point: …" -S <session-id>
```

## Related docs

- [Print mode](../reference/kimi-command.md#print-mode): one-shot runs, structured output, and exit codes
- [Sessions and Context](../guides/sessions.md): find, resume, and export sessions

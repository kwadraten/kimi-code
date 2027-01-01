---
name: use-kimi-code
description: >-
  Call the local Kimi Code CLI from another agent: run a one-shot task, hand a
  task over, or discuss something with Kimi over several turns of one session.
---

# Use Kimi Code

Kimi Code runs in the terminal. Another agent drives it with print mode, `kimi -p`, which runs one prompt without asking for approval, prints the result and exits. Run `kimi --help` to check the exact options of the installed version.

## Run one task

Run the command in the target working directory:

```sh
kimi -p "<task>" --output-format stream-json
```

- `--output-format <text|stream-json>`: `text` (the default) prints the reply on `stdout`; `stream-json` prints one JSON object per line.
- `--stdin` / `--file <path>`: read a long prompt from standard input or a file instead of the command line.
- `-m, --model <model>`: use this model alias for the run instead of `default_model` in `config.toml`.
- `--agent <name>` / `--agent-file <path>`: start a new session with a custom agent profile. Cannot be combined with `-S` or `-c`.
- `--add-dir <dir>` / `--skills-dir <dir>`: add a directory the session may use, or a skills directory. Repeatable.

`-p` already runs unattended, so do not combine it with `--yolo`, `--auto` or `--plan`. `deny` rules in the user's configuration still apply.

## Continue a session

Every run keeps its session. In `stream-json` mode the last line with `"type": "session.resume_hint"` carries its `session_id`. Pass it to `-S` to continue with the same context:

```sh
run=$(kimi -p "<first message>" --output-format stream-json)
session=$(printf '%s\n' "$run" | jq -r 'select(.type == "session.resume_hint") | .session_id')
kimi -S "$session" -p "<next message>" --output-format stream-json
```

Exit code `4` means another process is using that session. Wait for it to finish instead of starting a copy.

## Hand a task over

1. Write a brief with the goal, the files already changed, what was verified and the next steps.
2. Start a session with it: `kimi -p --file <brief.md> --output-format stream-json`.
3. Give the user the session ID. They can open it in the terminal with `kimi -r <session-id>`.

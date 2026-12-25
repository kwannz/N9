# Triage an issue

Let your own coding agent investigate an N9 problem—reading local logs/state, inspecting the source for your installed version, checking known issues, and helping draft a GitHub issue. The agent always asks before applying fixes or posting anything.

## In the app

Open the command palette (`Cmd/Ctrl+K`) and run **Triage an issue**. A no-project thread opens on the active machine with the triage playbook attached—pick any provider, describe the problem, and send.

## In a terminal

If the app won't start or in-app triage fails, run this on the machine that runs N9. If it has no `n9` command yet, [install it](./install.md#command-line) first.

```sh
n9 triage
# Or choose a specific CLI agent and model:
n9 triage --agent codex --model <model-id>
n9 triage --agent antigravity
```

Supports Claude Code, Codex, and standalone Antigravity (`agy` on `PATH` with its own sign-in; N9's managed ACP runtime does not include the standalone terminal CLI).

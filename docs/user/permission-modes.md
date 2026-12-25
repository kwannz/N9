# Permission modes

Permission modes control when an agent must ask for your approval before running commands or editing files. Set the mode per thread from the composer (`mod+shift+a` or the model picker's **Permissions** menu).

Configure the default for new threads in **Settings → Threads → New threads → Permissions** (default: **Full access**; projects can override). Administrators can cap available modes with a [managed policy](./managed-policy.md#permission-modes).

| Mode                  | Behavior                                                                                  |
| --------------------- | ----------------------------------------------------------------------------------------- |
| **Supervised**        | Requests approval for commands and file changes.                                          |
| **Auto-accept edits** | Approves file edits automatically; commands and other actions may still ask.              |
| **Auto**              | Uses the provider's automatic review to approve routine actions and ask about risky ones. |
| **Full access**       | Runs commands and edits without approval prompts.                                         |

Codex, Antigravity, and OpenCode 2 can change mode during a turn. For other agents, stop the current turn or wait for it to finish before you send a message with a new mode; the mobile app holds that message until then.

Permission modes never stop an agent from asking clarifying questions. Subagent approval requests appear in the parent conversation with the subagent's name so you can approve without switching threads.

## Stop approval prompts in one thread

**Approve and stop asking in this thread** approves the request and sets the thread to **Full access** without interrupting the task. Other approvals already waiting in the thread are approved too, and so are later ones, including those of subagents the agent runs inside the thread. They stay visible in the conversation as approved. A [delegated subagent](./subagents.md) works in its own thread, so it keeps asking until you press the button there or on its request.

- Clarifying questions, sign-in requests, forms, and prompts that also appear in **Full access** still wait for you. If a later prompt offers no one-time approval, it waits too.
- To be asked again, set the thread back to the mode it had. This also works during the turn.
- Agents that can't change mode during a turn use **Full access** from their next turn. If the agent still has background work running, N9 keeps approving for it and switches after that work ends.
- The button is missing when you can't choose **Full access**, for example under a [managed policy](./managed-policy.md#permission-modes) or on a linked machine that limits modes.

## Git push hooks below Full access

When an agent below **Full access** opens a PR using N9's built-in pull request tool and the push would execute local Git hooks (`pre-push`, `reference-transaction`, or `hook.<name>.command`), N9 prompts you every time—naming the branch and hook files/commands—before pushing.

- Declining cancels the push. There is no "always allow" option, and Plan mode prompts too.
- Providers that can't show this prompt push without running hooks and inform the agent.
- Direct shell commands (`git push`, `gh pr create`) follow the provider's normal command approval rules instead.

## Provider differences

Providers enforce permissions differently, and some read-only actions proceed even in **Supervised**:

- **Auto mode**: Supported by Codex, Claude, Grok Build, Antigravity (account-dependent; falls back to Supervised if unavailable), Muse Code, and fx. Providers without an equivalent (including OpenCode) fall back to asking.
- **Claude**: In **Auto**, asks about actions its review leaves open (unavailable if disabled in Claude settings or by the model). In **Full access**, Claude's own settings can still require approval or block dangerous removals. While an approval is pending, typing a reply declines it with feedback directly to that agent or subagent.
- **Codex**: In **Full access**, skips dangerous-command prompts, though managed network restrictions can still prompt unless commands were allowed for the session.
- **Grok Build**: **Supervised** asks before every command, file change, and tool from another MCP server. **Auto-accept edits** and **Auto** run commands inside the sandbox without asking, and ask before deleting a file, changing files outside the project, or leaving the sandbox. See the [Windows permission limits](./providers-grok.md#capabilities-and-limits).
- **fx**: No **Auto-accept edits**; **Full access** requires fx 0.0.14+ (otherwise falls back to Supervised).
- **Muse Code**: No **Auto-accept edits** (falls back to Supervised).
- **Kiro**: Only **Supervised** and **Full access** (other modes fall back to Supervised). In Supervised, Kiro also asks you to review turn file changes; see [Kiro](./providers-kiro.md#permission-modes).
- **Antigravity**: May still send native approval prompts in **Full access**.
- **N9 Harness**: No **Auto** mode; a thread set to Auto runs as **Supervised**. In **Auto-accept edits**, only writes to unprotected workspace paths are automatic. Below **Full access**, writes to `.git/`, permission and hook files, and N9's home folder ask for approval every time; **Full access** skips those prompts. Force-pushing a shared branch, deploying, deleting data, and sending messages outside the workspace ask in every mode. Rules come from your user settings and administrator policy; a project's `.pi/permissions.json` can only add ask or deny rules, never allow. An allow rule never removes an approval the selected mode requires.
- **ACP Registry agents**: N9 answers their approval requests according to the selected mode; see [ACP Registry permissions](./providers-acp.md#permissions-and-terminals).

See the [provider guides](./install.md#providers) for provider-specific setup and limits.

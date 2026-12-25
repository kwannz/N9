# Dynamic workflows

A dynamic workflow is a small JavaScript file that a model writes for one task. N9 runs it in the background: the script calls `agent()` to start child threads, keeps intermediate results in its own variables, and returns one final value. Unlike a saved N9 Workflow, a dynamic workflow is not a durable definition with triggers; it belongs to the run that started it.

Turn the feature on in **Settings → Labs → Workflows**. While it is off, new runs are refused; runs already in progress keep going.

Models reached through an N9 Harness instance also need to pass the C11 authoring check. Run **Check workflow authoring (C11)** in that instance's **Model admission** section under **Settings → Providers**. Until it passes, the thread does not see the dynamic workflow tool; a new result applies without a restart. The check spends tokens on the instance's API key.

## Starting a run

From a terminal against a running N9 server:

```sh
n9 dynamic-workflow start --script ./audit.js --thread <thread-id>
```

`--script` must point at a `.js` file inside the thread's project workspace or N9's data folder. N9 resolves the real path and refuses a symbolic link that leads anywhere else. The script is copied into N9's data folder; the run reports that copy's path so you can audit exactly what ran.

The command returns a run id and either `running` or `awaiting_approval`.

## Asking for a workflow

A model starts a dynamic workflow only when you allow it for the task:

- Type a standalone `ultracode:` in your message, outside backticks or a code block. The web composer highlights it; click the highlight (on mobile, dismiss the notice) to remove it and cancel the request.
- Or turn on **Ultracode** in the model controls. It is a standing permission: while it is on, the agent plans a workflow for substantive tasks without asking again. It hides the large-run reminder. In **Auto** mode it also skips the first confirmation; **Supervised** and **Auto-accept edits** still show the approval card every time.

**Settings → Labs → Dynamic workflow keyword** turns the keyword off. **Settings → Labs → Dynamic workflow scale suggestion** tells the model how large to plan: small (fewer than 5 agents), medium (about 10), large (about 50), or unrestricted (no suggestion). These are suggestions, not caps.

The keyword and Ultracode work only for messages you type yourself. Scheduled tasks, webhook deliveries, messages from other agents, and imported comments never grant permission.

## Process mode

Each thread has a **Process mode** toggle in its header, shown only while Workflows is on. Off (the default) sends messages to ordinary chat; on lets an ordinary message start a process automatically. To start new threads with it on, change **Settings → Labs → Process mode by default**. The choice is per thread and persists; explicit process commands still work while it is off. If Process mode cannot start a process for a message (no text model, classification fails, no matching process, or the start is refused), the message is sent to ordinary chat with a notice.

## Approval

Before a run starts its first child thread, N9 may show an approval card with the workflow's name and description, its phases, a large-run reminder, its token budget, and the resolved source file when the run was started by name or path. The card shows that file's full path, so two commands with the same name in a project and in your personal folder are told apart before you approve. When it asks depends on the initiating thread's runtime mode:

- **Supervised** and **Auto-accept edits**: every run asks.
- **Auto**: only the first run of this script asks. Approving with "always" remembers the project path, workflow name, and a digest of the script; changing one byte asks again.
- **Full access**: never asks.

Denying an approval starts no child thread.

With the CLI, answer the card in the same command with `--approve once` or `--approve always`. The card also appears in the thread.

## Watching progress

The initiating thread shows one app-owned subagent record for the run. It carries the run's phases, each agent's status and child thread, and the total tokens. Opens are aggregated per phase and throttled, so a run with hundreds of agents does not flood the thread.

The thread's Agents panel lists every workflow run on that thread with its phase progress, agent counts, and token usage. Expand a run to see its phases and agents, filter them by status, and read its recent narration lines (the last ten are kept). A long phase renders one page at a time, so a run with a hundred agents stays responsive.

The run's child threads are ordinary N9 threads. Open one to see its prompt, tool calls, and result.

## Stopping and resuming

`n9 dynamic-workflow stop <run-id>` stops the script and every child thread it started. The same stop is available from the run card and the thread's run list. Stopping one agent stops only that agent's turn; the script sees a stopped call and continues.

**Pause** holds the live run in place: already-running agents finish, queued agents wait, and the same run, script, and child threads stay alive. **Resume** (distinct from Continue) releases those queued agents on the same run. Pausing does not record a checkpoint; if the server restarts while paused, use Continue on the archived run instead. Pause and Resume appear on the run card and in the thread's run list while the run is live.

**Stop agent** on one row interrupts only that agent's turn. **Restart agent** re-runs a stopped or failed agent with the same prompt and options as a new child thread and replaces that row's status and result. The script already received a stopped (null) result for that call, so a restart repairs the progress and result you see; it does not rewind the script's control flow or re-run later agents.

`n9 dynamic-workflow resume <run-id>` replays the archived run in start order. Agents whose prompt is unchanged and finished hit the log and start no thread; the first changed, failed, or unfinished call and everything after it runs again. Pass `--script` to resume with an edited script. Resuming is refused while the old run's agents are still running, and a run with no archive reports that there is nothing to resume. In the thread, a stopped or failed run offers **Continue workflow**, which starts a new run from the same archive.

A large run (more than 25 agents, or an estimate above 1.5 million tokens) shows an advisory reminder. The reminder is hidden while Ultracode is on. Read-only clients and guest links still see progress but get no stop or continue controls.

## When it finishes

The script's return value comes back to the initiating thread as a data envelope and wakes it. Large values are not pasted inline: the envelope says how to fetch the full result with `n9 dynamic-workflow show <run-id> --json`.

## Saved commands

A finished run can become a named command. Open the run card in the thread's run list and choose **Save to this project** or **Save to my commands**.

- Project commands live in `.claude/workflows/<name>.js`, the same folder Claude Code uses. In a monorepo, N9 picks the nearest existing `.claude/workflows` or `.claude` from the working directory up to the repository root.
- Personal commands live under `dynamic-workflows/` in N9's home directory. Commands in `~/.claude/workflows/` are read as well, but N9 never writes there.
- When both exist with the same name, the project command runs.

Type `/name` in the composer, or pick it from the command palette, and type the arguments after it. The agent passes those arguments to the script as structured `args`. Saving never writes through a symbolic link: a linked `.claude`, `.claude/workflows`, or target file is refused for project saves, and a linked target file for personal saves.

In Auto mode, approving a saved command with "always" remembers the project, command name, and a digest of the script. Changing one byte of the script asks again.

## Built-in `/deep-research`

Threads whose provider has a web-search tool also get one built-in command: `/deep-research <question>`. Type it in the composer at the start of a message, or pick it from the command palette. The agent passes the question to the built-in script as `args.question`, and the run starts from the normal approval card; the approval is not skipped.

The script runs four phases:

1. **Plan**: one agent splits the question into several distinct search angles.
2. **Research**: one child thread per angle searches the web and records each claim with a source title, URL, and quote.
3. **Verify**: an independent child agent checks every claim and votes support, refute, or unclear.
4. **Report**: plain script code merges the results deterministically. Only claims voted support and backed by a captured http(s) URL appear in **Findings**, each with `[n]` citations into **Sources**. Claims whose verification was unclear, failed, or found no citable source are listed under **Unverified**; they are never described as disproven. Claims the verifier refuted stay out of the report.

The command is offered only when the thread's provider genuinely exposes a web-search tool. Today that is Codex, OpenCode, Antigravity, Muse, and Claude Code (`claudeAgent`, including threads recorded under the older `claude` driver). Codex only qualifies while its `web_search` tool is not disabled in that instance's config. Providers without a web-search tool do not show the command, and starting `deep-research` by name on one of them is refused before any child thread starts.

**Cost.** One run starts 1 planning agent, up to 5 research agents, and up to 12 verifier agents. Each agent is a normal child thread and spends tokens on the thread's provider account. The caps keep a report bounded, but a run still costs several times an ordinary reply; the run card shows the agents and total tokens. The command is a research aid: spot-check important findings against their linked sources before relying on them.

## Limits

- Concurrency defaults to `min(16, CPU cores - 2)`.
- A single `parallel` or `pipeline` takes at most 4096 items.
- A run makes at most 1000 `agent()` calls.
- A run makes at most 64 `workflow()` calls, and a run started by a nested `workflow()` call cannot start another nested run. A script may nest one level deep.
- Scripts get no filesystem, network, process, or environment access. `Date.now()`, `Math.random()`, and a bare `new Date()` throw, so replay is deterministic.

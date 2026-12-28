# Rooms

Rooms are multi-agent group chats where you and several bots share one timeline, while each bot works in threads of its own. Rooms are on by default; turn **Rooms** off in **Settings -> Labs** to hide the **N9 Bots** entry in the sidebar and the N9 Bots actions in the command palette.

## The AgentBot mode

The switch in a thread's header changes what the thread's space shows: **Coding**, **AgentBot (ANC)** or **Canvas**. Each thread remembers its mode on this device. A running answer keeps going while you are in another mode, and a bar tells you when the agent needs your approval or an answer.

The Rooms page is always in AgentBot mode. Choosing **Coding** or **Canvas** there returns to your last thread.

## Start a room

There are two ways to start a room.

- **New room.** Choose **New room** on the Rooms page or in the command palette. Give it a name, choose one active project (or create a new one inline), set the room's **Read-only** or **Read-write** project access, and pick the initial reply policy, **Room permission ceiling** (defaults to **Full access**), and handoff limit. Then add members from your [Bot templates](./bot-templates.md). A room always belongs to exactly one project and works in that project's workspace.
- **Summon from a thread.** In any of your own threads, start a message with `@` and a bot's name, such as `@reviewer check the parser change`. Bots appear under **Bots** in the `@` suggestions. Instead of running a turn in your thread, N9 creates or reopens the room attached to that thread's project, adds the bots you named, and posts your message there. Replies appear in the thread's **Bots** panel. Summoning works from your threads only, not from a bot's thread.

**Stop** pauses the room and issues fenced stops to active member runs and delegated tasks until you reply or choose **Resume**.

## Navigate rooms and member sessions

The **Rooms** page lists only your rooms. Each room row has its own chevron to expand or collapse its bot members (the human host is not listed). The room selected by the route expands automatically, and the expanded set is remembered per environment in local storage. On narrow windows the room list opens as an overlay drawer and closes after you pick a room or member.

Select a member to open that member's session page. Its header shows the member's work status, latest run status and error, an explicit pending-approval count entry, current folder, and template version; **Open full thread** leads to the regular thread page for deeper controls. Link to a specific message thread with the `thread` query parameter (for example `/rooms/<roomId>?env=<id>&member=<memberId>&thread=<threadId>`), or switch between the member's folder threads from the header when more than one exists. Standalone Bots live on the separate **Bots** page (`/bots`), not in the room list.

The **Wake** button is available in the member session header and on each bot row in the expanded left sidebar member list. It is enabled for `not_started`, `idle`, `completed`, and `failed` members, and disabled with a visible localized reason for `working`, `stalled`, `needs_attention`, queued work, archived or legacy rooms, group-engine rooms, and missing permission. Waking a member ensures its project thread exists: an active thread is reused, otherwise one is created with the member's effective default model and reasoning options under the room ceiling, host thread mode, managed-policy bounds, and read-only folder rules. The wake prompt and its room marker are kept out of the shared room timeline (only the member's reply appears in the timeline), and the wake turn does not count as a handoff. The UI sends a `commandId` per wake attempt and reuses it when the user retries after an uncertain failure.

## Project binding

A room belongs to exactly one active project. The room's host thread and its member threads run in that project's workspace; rooms cannot mount multiple projects or run as chat-only rooms with no project.

- **Access mode.** Each room has one project access mode, **Read-only** or **Read-write**. Choose it when creating the room or change it at any time from **Project** in the **Context** panel. Narrowing the room to **Read-only** immediately clamps member runs and MCP access.
- **Host thread.** Creating a room, summoning a room from one of your threads, or creating a room from a bot thread creates or reuses a real host thread in the bound project. New messages and member threads always run in that project rather than in scratch directories.
- **Projects and archiving.** Archived projects and the scratch **No project** entry cannot be used to create or bind a room. A room's header shows its project, and if the project is later archived the room shows a **Project archived** notice. A project referenced by any room cannot be deleted, even with force, until those rooms are deleted (a legacy room can also be bound to another project first).
- **No folder add/remove.** The **Context** panel shows the bound project and its access mode but does not let you add or remove folders; use **Project access** to change read-only/read-write instead.
- **Legacy rooms.** Rooms from before project binding (zero-folder rooms, multi-folder rooms, single-folder rooms without a real host thread, or rooms whose active members excluded the project or still had scratch or out-of-project member threads) remain as read-only history: their timeline and old messages stay readable, but room posting, direct member-thread turns and runs, member add/edit/remove/upgrade, orchestration and project-access changes, session rotation, and status posts are refused with a prompt to bind; pins and notes stay editable. On mobile, the composer, member removal, and resume are also disabled with a bind hint. Use **Bind to project** in the **Context** panel (click the legacy badge in the room header to open it) to choose a real active project, access mode, and optional default model. Binding requires the room to be stopped with no active dispatch, member runs, or host work; any queued legacy deliveries, proposals, asks, tells, and active rounds are cleared or cancelled atomically by the binding, so resuming or restarting afterwards never dispatches old work. Binding creates or reuses a real host thread in the chosen project, detaches threads outside that project, normalizes member folder access, and keeps old history readable: messages from the old real host thread remain readable history, while messages attributed to an old synthetic zero-folder host stay non-openable.

## Member instances and upgrades

Adding a bot to a room creates an isolated **member instance** from an active [Bot template](./bot-templates.md), pinned to the template version you select. Editing or deleting the template later never changes running room members on its own. The **Add member** dialog supports a per-member default model and reasoning level override for both template instantiation and joining an existing Bot; the dialog's member settings can change the same values later.

### Local overrides

Each member instance carries its own room-scoped settings:

- **Display name.** Optional per-room label for this member. A custom room label is preserved when the Bot is later renamed.
- **Runtime mode limit.** Inherit the template default or override it for this room. The effective limit is the stricter of the member's resolved limit (the template default or your local override), the room permission ceiling (which defaults to **Full access** for new rooms), the room host thread's current mode, and any managed-policy ceiling. Raising an effective limit updates active member threads still at the old effective limit, while threads bound to a read-only or scratch folder stay at **Supervised** and any other hand-picked mode is left alone. Lowering the host thread's mode also clamps active member and room dispatch worker threads capped by it; active turns that cannot switch modes in-session are stopped first and clamped once they end. The member editor shows the effective permission and explains the limiting factor without repeating equal limits. Direct thread mode changes cannot exceed the host thread's current mode.
- **Default model and reasoning level.** Inherit the template/Bot default or override it for this member. When the selected model advertises reasoning/effort options (such as reasoning effort or effort), choose a reasoning level from those options; the level is stored with the member's model selection. Choosing inherit stops overriding the room-level default model (stored as an inherit override) and follows the Bot's current effective default, including any Bot-level override and model options. The server validates that the provider instance exists and is enabled, the model is advertised or resolves through an alias, and options are valid; legacy and image-only models are rejected. Every member creation path, including summoned bots and newly added members, stores the normalized selection. Model labels show the instance name, model name, instance ID, and resolved reasoning level.
- **Allow MCP tools.** Inherit the template default, set **Allowed**, or set **Blocked** for this member.
- **Project access.** Choose **All mounted folders** or **Subset** to narrow the room's project to **Read-only**. A member of a project-bound room cannot exclude the bound project or gain more access than the room; grants never widen a read-only room or expose other projects.
- **Thread model updates.** New host, member, and standalone threads use the member's effective default model. When a Bot or member default model or reasoning level changes, N9 sends `thread.model-selection.set` only to active threads still running the old effective default (compared after alias, case, and bare `n9-harness/` prefix normalization, including options); deleted threads are skipped and dispatches are left alone. Updating or upgrading a standalone Bot syncs its linked room members and active threads; room-scoped member overrides take precedence and are preserved; each room's bound project must allow the selected provider and model. Standalone Bot threads validate the selected provider and model against their thread project workspace. Stopped, archived, and legacy rooms defer model-selection updates until they are resumed, restored, or bound to a project; runtime-mode reductions and MCP revocation still apply to their threads. If the member's thread is mid-run, the deferred selection is applied after the run terminal. Worker dispatch uses the explicit or lease model first, then the member's effective default, then the project default, and fails closed with a clear error when none is available.

### Manual 3-way upgrades

When a template publishes a newer version, members pinned to an older version keep running as-is and show an **Update available** badge.

1. Open the member's settings and choose **Upgrade**.
2. N9 computes a 3-way diff comparing the member's pinned baseline, your local overrides, and the target template version across upgradeable fields (persona, default model, runtime mode limit, avatar, system prompt, specialty, MCP default, and allowed tools).
3. Fields you did not override locally update automatically. Fields where both the template and your local overrides changed appear as conflicts and require an explicit choice: **Keep local override** or **Take template**.
4. The preview warns whether applying the auto-applied changes alone will clamp active thread runtime modes or revoke MCP access. Conflict resolutions are not reflected in that warning: choosing **Take template** can narrow the effective runtime mode or revoke MCP access further when the upgrade is applied.

Template seed notes are copied into the member's room-local notes by default only when you instantiate a member through the **Add member** dialog, and are never overwritten during an upgrade. The legacy `@` summon path does not copy seed notes automatically.

### Removing a member

Removing a member tombstones that instance inside the room:

- Its threads are detached, pending handoffs and asks are cleared, in-flight runs and delegated tasks are stopped, and MCP access is revoked immediately.
- All historical messages from that member stay visible in the room timeline under the author snapshot recorded when they were posted.
- Adding the same template to the room again creates a brand-new member instance with fresh state. It never revives the removed instance's old handoffs, pending work, or notes.

## Orchestration

Open **Orchestration** in the room's **Context** panel to choose how turns are coordinated in the room.

### Router

Router coordinates work through mentions and explicit bot-to-bot handoffs.

- **Who replies.** Choose **Only @-mentioned bots** or **Every bot member** when you post a message.
- **Handoff limit.** Maximum consecutive bot-to-bot handoffs before the room pauses for human input.

### Group engine

Group engine runs bounded multi-turn discussion rounds whenever you post a message. Set **Max turns per round** to cap how many member turns execute in a single round, then pick a mode:

- **Free form.** Active room members respond within the round's turn budget.
- **Round robin.** Active room members take turns in sequence up to the turn budget.
- **Moderated.** Pick an active room member as **Moderator**. The moderator member must currently use a certified **Claude** provider (`claudeAgent`); other providers are rejected fail-closed. On each step, the moderator runs in an isolated reply-only session with all tools and MCP disabled, returning one of three decisions: select the next speaker (with an optional instruction), pause to ask you a question (**needs user**), or end the round with a conclusion summary. When the turn budget reaches zero, the moderator makes a final decision to either conclude with a summary or ask you for input rather than dispatching another speaker.

Changing orchestration, stopping the room, archiving, or deleting cancels any active round cleanly. Removing a member cancels an active round only when that member is the current moderator or the current speaker.

Heartbeats, router proposals (bot-proposed pins), and `room.ask`/`room.tell` handoffs are available only in **Router** mode and are unavailable or rejected while a room uses **Group engine** mode; only `room.ask` carries a reply deadline.

## Archive and delete

**Archive** marks the room as archived, stops the room and any active rounds, and moves it into the collapsed **Archived** section at the bottom of the room list. You can still read the timeline and open member threads, while posting new messages and running turns stay blocked until you restore it.

- **Restore** returns an archived room to the active list in a stopped state until you choose **Resume** or reply.
- Summoning a bot with `@` from a host-bound room's thread restores and resumes the room automatically.
- **Delete**, available on an archived room, stops any remaining runs and removes the room and its timeline permanently. Existing bot member threads (their instance threads in `room_instance_threads`) remain as history, but they are marked tombstoned in `room_deleted_tombstoned_threads`, the room access policy denies running turns on them, and their thread IDs cannot be bound to a room again. Your host thread is not tombstoned; it remains an ordinary thread that can still run turns and be bound to a room again.

## Status posts

Bots can post short status updates to the timeline, such as progress, a finding, or a blocker. They appear as a quiet line under the bot's name, wake nobody, and expect no reply. To request an answer a bot asks; to pass work on it hands off. Bots can post status updates while a room is stopped, but not while it is archived.

## Heartbeat and member health

Each active member in the member list shows its health: **idle**, **working**, **waiting** (shown in the UI as **Needs attention**), **stalled** (no activity for a while during a run), or **crashed** (the last run failed). Stalled and crashed members show their last active time; open the member's thread to inspect what happened.

A **heartbeat** lets a member check in on the room on a schedule. Heartbeats apply only in **Router** orchestration mode (they are unavailable in **Group engine** mode). Configure a heartbeat under **Heartbeat** in the **Context** panel by picking an interval (every 4 hours, every 2 hours, twice a day, or every morning), whether it runs on weekdays only, and optionally what to check first. Members with a heartbeat show a heart icon with the next check-in time on hover.

- Heartbeats follow the server's clock and are configured per member.
- A check-in runs only while the room is running and the member is free. Missed check-ins are skipped rather than queued.
- If nothing needs attention, the member stays quiet and posts nothing.

## Questions with a deadline

In **Router** mode, when one bot asks another a question with `room.ask`, the question carries a deadline (30 minutes by default unless the bot sets another with `deadlineMinutes`). `room.tell` is a handoff and has no deadline. Halfway to an ask's deadline, an unanswered bot receives a reminder. If the deadline expires, the timeline records it, the asking bot is told to continue or ask again, and late answers are dropped. `room.ask` is rejected in **Group engine** mode.

## Scheduled tasks in a room

A scheduled task can post its prompt into a room as you instead of into a single thread (select the room in **Settings -> Scheduled tasks**). The **Context** panel lists tasks targeting the room. Legacy rooms are not offered as new room targets, and runs for a legacy room are skipped with a bind hint. Runs that come due while the room is stopped, archived, or deleted are skipped rather than queued, and the room is not resumed automatically.

## Context panel

Choose **Context** in the room header to inspect and manage room state beside the timeline.

- **Project.** View the bound project, switch its access between **Read-only** and **Read-write**, or bind a legacy room to a project. Binding a running legacy room stops it first. Add, remove, and per-folder controls are not available because a room belongs to one project.
- **Orchestration.** Switch between **Router** and **Group engine**, edit their parameters, and set the **Room permission ceiling**. Legacy rooms show this section read-only with a bind prompt.
- **Rolling summary.** Four fixed sections: goal and status, settled conclusions, open questions, and current member activity. Structured handoff fields feed the conclusions deterministically.
- **Watermark.** Displays `Watermark: <lastMessageId>` for the last message covered by the stored summary.
- **Source.** Expand a conclusion or open question to inspect its excerpt and jump to **Open source message** in the timeline or member thread.
- **Pinned notes.** A shared room-level board visible to all members. People add and remove pins; in **Router** mode, bots can propose pins from handoffs (router proposals are not available in **Group engine** mode). Count and byte limits appear above the list.
- **Unfinished work.** Per-member ledger of owed answers, pending questions, and unanswered handoffs derived from routing state.
- **Member notes.** Server-managed notes stored per member instance inside this room and edited from the member's notes editor in the Context panel. People add, edit, and delete notes directly in the UI rather than having bots propose them through MCP tools. Adding a duplicate note (matching trimmed text) is idempotent and returns the existing note, and the web editor enforces a 2,000-character limit per note. The legacy `rooms.botNotes`, `addBotNote`, `updateBotNote`, and `removeBotNote` RPCs still address notes by `botId` or `noteId` rather than scoping to a room and member instance: reads span every room containing a matching instance, `addBotNote` appends only to the earliest-joined matching instance (which may be in any matching room), `updateBotNote` ignores `botId` and can edit or delete any note matching `noteId` in any room or member instance, and `removeBotNote` can delete a matching note in any room where an instance of `botId` lives. The member-notes RPCs behind the Context panel are scoped to `(roomId, instanceId)`.
- **Session rotation.** Use **Rotate session** on a member to start a fresh provider session while keeping the member's pinned template, overrides, unfinished work, pins, and instance notes.

## Permissions and MCP isolation

Room access is strictly room-scoped and member-scoped. There is no global admin bot setting, and a template file on disk (`bot.json`) cannot grant admin privileges.

- **3-state live MCP enforcement.** Non-room threads keep normal thread MCP rules. Active room members can only use MCP tools permitted by their member settings and within their allowed project folders and access modes; tools that spawn outside threads, mutate projects, or alter environment configuration are blocked. Removed (tombstoned) members, archived rooms, and members with MCP blocked or downgraded have active MCP sessions revoked immediately and fail closed with HTTP 403, paired with fenced stops of in-flight runs.
- **Environment management actions.** Creating, archiving, or deleting rooms, binding a legacy room or changing project access, adding, editing, upgrading, or removing members, and changing orchestration require environment management permission.
- **Read-only clients.** Connections with read-only scopes can view rooms and the context panel, but the server rejects write operations.
- **Guest links.** Guest links share a single thread over HTTP with no environment connection and cannot open rooms or call room actions.
- **Give bots Full access.** Set **Room permission ceiling** to **Full access**, or use **Allow Full access in this room** in the settings of a member the room holds back. The ceiling covers every bot in the room, plus worker tasks that have no member assigned, so set a lower **Runtime mode limit** on the members you trust less. Changing it stops the room's running worker tasks. Members that are working switch when their current work ends. After raising one bot, requests to it from bots with a lower permission wait for you to accept them.
- **Lower a whole room from its thread.** The permission mode of the thread that hosts the room also limits its bots. Lowering it there applies at once, without sending a message, and stops bots that are working with a higher permission. Raising it still waits for your next message. If the thread itself is working and cannot change yet, N9 says so.
- **No mode escalation.** Pins, notes, and handoffs never raise a member's runtime mode above its effective limit.

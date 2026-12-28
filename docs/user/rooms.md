# Rooms

Rooms are multi-agent group chats: you and several bots share one timeline, and each bot does its work in threads of its own. Enable **Settings → Labs → Rooms** to use them.

## The AgentBot mode

The switch in a thread's header changes what the thread's space shows: **Coding**, **AgentBot (ANC)** or **Canvas**. Each thread remembers its mode on this device. A running answer keeps going while you are in another mode, and a bar tells you when the agent needs your approval or an answer.

In AgentBot mode the sidebar keeps your projects and lists each project's rooms (`#`) and bots (`@`) in place of its threads. Pick a bot and choose **Start private chat** to talk to it alone. Each bot has one private chat per project. A project's **+** menu creates a room or opens **Manage bots**.

The Rooms page is always in AgentBot mode. Choosing **Coding** or **Canvas** there returns to your last thread.

## Start a room

There are two ways in, and neither needs an existing thread.

- **New room.** Choose **New room** on the Rooms page or in the command palette. Give it a name, pick its **Home folder**, and optionally add **More folders**. N9 creates a thread for the room in the home folder; that thread is where your messages to the room come from, and it appears in the folder's thread list under the room's name. Then add bots from the room.
- **Summon from a thread.** In any of your own threads, start a message with `@` and a bot's name, for example `@reviewer check the parser change`. Bots appear under **Bots** in the `@` suggestions. Instead of starting a turn in your thread, N9 adds every bot you named to that thread's room (creating the room the first time), and posts your message there. The bots' replies show in the thread's **Bots** panel. Summoning works from your threads only, not from a bot's thread.

To send a bot away, remove it from the room. **Stop** pauses the whole room until you reply.

## Archive and delete

**Archive** puts a room away when its work is done. The room stops, moves into the collapsed **Archived** section at the bottom of the Rooms page, and becomes read-only: you can still read its timeline and open its threads, but nobody can post, add members or folders, or accept proposals until you restore it.

- **Restore** brings an archived room back to the list. It stays stopped until you choose **Resume** or reply.
- Summoning a bot with `@` from the room's own thread restores and resumes the room automatically.
- **Delete**, available on an archived room, removes the room and its timeline for good. Your thread and the bots' threads are kept as ordinary threads.

## Folders

A room manages one or more project folders.

- The **Home** folder is where the room's own thread lives. It cannot be removed.
- **Add folder** lets the room's bots work in another project folder; **Remove folder** takes it away again. Removal is refused while work for that folder is still queued: stop the room or wait for the bots to finish first.
- A bot chooses the folder for each request: when one bot asks or hands off to another, it can name the folder the other bot should work in, by name or id. A bot can also hand work to itself with a different folder to continue there.
- Each bot keeps one thread per folder it has worked in and reuses it the next time. In a room with more than one folder, the member list shows where each bot **Works in**, and the member's menu has **Open thread in** each of its folders.
- Removing a folder keeps the bots' threads there, so their history stays readable, and adding the folder again picks them back up.

## Admin bots

By default a bot may only work in the folders of the room it is in. Turn on **Admin: may work in any folder** for a bot to let it work in every project folder of this environment, whichever room it is in. Admin bots carry an **Admin** badge. Turn the switch off to take the permission back. That is refused while work for the bot is still queued in a folder outside its room's folders: stop the room or wait for the bot to finish first.

Only a person sets admin, from the bot's settings. A bot's files on disk (`bot.json`) cannot make it an admin.

## Manage bots

**Manage bots** shows every bot on this machine in one place: its name, persona, model and mode limit, its notes, the skills and MCP servers it may use, and its heartbeat and scheduled tasks.

- Turn a bot **off** to pause it in every room. Turns already running or lined up still run one after another, and no new one starts after them. Messages sent to it wait and arrive in order when you turn it back on, up to 200 per room; later ones reach only the other bots; heartbeats and timed tasks due meanwhile are skipped. A skipped task says so in its list, with **Run now** next to it. Other agents cannot message a paused bot, but a message you write in one of its threads yourself still gets an answer.
- A lower mode limit applies from the bot's next turn, whoever starts it, also in threads it already has and in threads forked or delegated from them. Raising the limit does not raise those threads.
- A skill or MCP server you switch for a bot changes in all its threads from their next turn. Switches you set yourself in a thread for other skills and servers stay as they are.
- Only a person changes these settings. A bot's files on disk cannot resume it, raise its limit or switch its tools.

## Status posts

Bots can post short status updates to the timeline, such as progress, a finding, or a blocker they are still working on. They show as a quiet line under the bot's name. A status wakes nobody and expects no reply; to get an answer a bot asks, and to pass work on it hands off. Bots can post while the room is stopped, but not in an archived room.

## Heartbeat and member health

Each bot in the member list shows how it is doing: **idle**, **working**, **stalled** (a run has shown no activity for a while), or **crashed** (its last run failed). Stalled and crashed bots also show when they were last active. Open the bot's thread to see what happened.

A **heartbeat** has a bot check in on the room on its own during the day. Turn it on for a bot under **Heartbeat** in the room's **Context** panel, then pick how often (every 4 hours, every 2 hours, twice a day, or every morning), whether it runs on weekdays only, and optionally what the bot should look at first. Bots with a heartbeat show a heart icon in the member list; hover it to see the next check-in.

- Heartbeats follow the server's clock, and each bot has its own setting.
- A check-in only happens while the room is running and the bot is free. A missed check-in is skipped, not made up later.
- When a bot finds nothing that needs attention, it stays quiet and nothing is posted.

## Questions with a deadline

When one bot asks another a question, the question has a deadline, 30 minutes unless the bot sets another. Halfway there, a bot that has not answered gets a reminder. If the deadline passes, the question expires: the timeline notes it, the asking bot is told to continue without the answer or ask again, and a late answer is not passed on.

## Scheduled tasks in a room

A scheduled task can post its prompt into a room as you, on its schedule, instead of into a thread (choose the room when you set up the task in **Settings → Scheduled tasks**). The room's **Context** panel lists the tasks that post to it; choose one to edit it. A run that comes due while the room is stopped or archived is skipped, not queued, and the task's last run shows why; so is a run for a room that was deleted. The room is not resumed for it.

## Context panel

Choose **Context** in the room header to see what the bots are working from. It stays open beside the timeline and refreshes while the room is open.

- **Rolling summary** — four fixed sections: goal and status, settled conclusions, open questions, and what each member is doing. A handoff's structured fields feed the conclusions, so they do not depend on reading prose.
- **Watermark** — the summary names the message count and the last message it covers. A summary is assembled deterministically as messages accumulate; opening the panel reads the stored summary, not the whole history.
- **Source** — expand any conclusion or open question to read the excerpt, then choose **Open source message**. The room scrolls to that message when it is loaded; otherwise the member thread that wrote it opens.
- **Pinned notes** — a small room-level board every member sees. Humans add and remove pins; a bot can propose one from a handoff. The board has a count and byte limit, shown above the list.
- **Unfinished work** — per member: answers they owe, answers they are waiting for, and handoffs they received but have not answered or passed on. It is derived from the routing state, so it matches the member threads.
- **Bot notes** — each bot's server-managed memory, kept per bot in this environment and shared by every room that bot joins. You can add, edit, or delete notes; a bot can only propose them. A bot holds at most one note per trimmed text: adding the same text again keeps the existing note, and an edit is what the bot receives on its next wake-up. Each note is stored trimmed and capped at 2,000 characters (a longer note is truncated, not rejected).
- **Session rotation** — when a bot starts a fresh provider session, one line at the top of the panel says so. Rotation keeps the bot's identity, unfinished work, pins, and notes; only the provider session is replaced.

## Permissions

- A **read-only client** (for example a connection made with a read token) can open the room and the context panel, but cannot create rooms, summon bots, change folders, or edit pins and notes; the server rejects those writes for its token.
- A **guest link** cannot open a room at all. Guest links serve one shared thread page over HTTP and deliberately have no environment connection, so rooms, their context panel, and the room RPCs are not reachable from that page.
- Pins and notes never raise a member's runtime mode.

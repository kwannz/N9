# Rooms

Rooms are multi-agent group chats: you and several bots share one timeline, and each bot keeps its own thread. Enable **Settings → Labs → Rooms**, then open a room from the command palette.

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

- A **read-only client** (for example a connection made with a read token) can open the room and the context panel, but the pin and note controls are unavailable, and the server rejects those writes for its token.
- A **guest link** cannot open a room at all. Guest links serve one shared thread page over HTTP and deliberately have no environment connection, so rooms, their context panel, and the room RPCs are not reachable from that page.
- Pins and notes never raise a member's runtime mode.

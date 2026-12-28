# Canvas

Canvas mode turns a thread into a board for images and video: arrange pictures and clips, put them in order on a timeline, and talk to the thread's agent beside it. Choose **Canvas** in the thread's header.

## Images and videos

Import files with **Import**, or drop them on the board. Each one gets a card and a place at the end of the timeline.

Files stay in the browser you imported them in. They are not uploaded, so another browser or device shows the card without its file, or not at all. Every thread in a project shares the project's assets, and each thread has its own board. A file can be up to 500 MB and 64 megapixels.

Removing a card keeps its file. Deleting an asset frees its space and cannot be undone; boards that used it show a missing file.

## The board and the timeline

Drag cards to arrange them. With the keyboard, `Tab` picks a card, the arrow keys move it, `F2` renames it, and `Delete` removes it. `Ctrl+Z` (`Cmd+Z` on macOS) undoes.

Drag clips on the timeline to reorder them, and type a clip's length in seconds. A video clip cannot be longer than its file.

**Export clip list** saves the order, times and file details as JSON. N9 cannot join the clips into an MP4 yet.

## Ask the agent

With the canvas open, ask for changes in the chat: "make scene 02 four seconds long", or "put the outro first". The agent can change lengths, order, names and positions, and add or remove cards. A notice says how many things it changed, with **Undo** to take back everything from that turn. If you change something yourself in between, what the agent did before and after are separate steps.

- The agent sees names, sizes and lengths, not the pictures. Those go to the agent's provider, as your messages do.
- It cannot import or delete files.
- It cannot reach the canvas while it is closed, and asks you to open it. It changes nothing in plan mode.
- With the same thread open in two windows, it uses the one you used last.
- Claude and Codex find the canvas whenever you open it. Other agents may find it only in a thread that started with the canvas open.

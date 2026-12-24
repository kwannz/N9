# Updating N9

N9 clients and servers can run on different machines and must share a compatible orchestration protocol. When a server or provider is behind, the sidebar update button and **Settings → Environments** handle updates.

## Update everything at once

Click the **Update** button at the bottom of the sidebar (web or desktop) to update outdated providers, behind servers, and the desktop app in one step.

- Hover to preview what will update; click while running to view per-machine progress or retry failures.
- Confirmation dialogs show which machines are skipped (offline or manual-only) and how many active threads will pause/resume.
- Choose **Later** on the desktop restart countdown to restart when ready.

## Automatic desktop updates

The desktop app downloads new versions in the background and installs them when you quit it. It never restarts on its own, so running agents are not interrupted. Click the **Update** button to restart and install right away.

- Turn this off in **Settings → About → Automatic updates**. N9 then waits for you to download and install.
- On a managed machine, updates install only when you ask for them.
- If your Mac build isn't signed with an Apple Developer ID, macOS won't let it replace itself. The button opens the download page instead.
- The `.deb` package downloads in the background, but installs only from the button because Linux asks for your password.

## Switch between Stable and Nightly

In the desktop app, change **Settings → About → Update track** to switch connected machines together.

- Moving a background service to an older Stable release requires running `n9 update --channel stable --allow-downgrade` on that host.
- A switch is blocked if the machine's database has schema changes the target track doesn't support yet. macOS desktop apps must switch on that Mac.

## Continue threads after restarts

**Settings → Maintenance → Continue threads after restarts** is enabled by default. After an update, crash, or reboot (once N9 starts again), supported active threads automatically resume—and threads waiting on subagents or monitors are woken and notified that background work stopped.

- Threads waiting for your approval/answer/secret—or archived, snoozed, or settled—are not auto-resumed.
- After 3 consecutive crash recoveries of an unfinished turn, the thread waits for your next message.
- Updating from V1? Read [Threads from older N9 versions](./thread-migration.md).

## Update a connected server manually

| Situation                           | Action                                                                                                |
| ----------------------------------- | ----------------------------------------------------------------------------------------------------- |
| Background service / desktop server | Click **Update server** in **Settings → Environments** (desktop hosts relaunch automatically).        |
| Installed `n9` CLI                  | Run `n9 update <version>` on the host (then `n9 service restart` if you declined the restart prompt). |
| `npx` server                        | Stop the server and relaunch with `npx n9@<version>` and your usual flags.                            |
| Package manager (Nix, AUR)          | Update via your package manager.                                                                      |

Each server checks npm/Homebrew/pnpm using its own local registry and proxy settings.

## Update providers

Open **Settings → Providers** and click **Update now** on individual providers or **Update all** across connected environments. Running chats keep using their current CLI until they end; new sessions and model catalogs refresh automatically. (Provider update checks in **Settings → Maintenance** must be enabled to fetch model catalog updates.)

To skip the clicking, turn on **Settings → Maintenance → Update providers automatically** for an environment. It is off by default.

- N9 installs an update only while no thread on that machine is queued, running, or waiting for you. A thread you start during an install may wait for it to finish.
- Versions marked incompatible, and providers without one-click updates, are left alone.
- A failed update shows on the provider and is tried again after a day. **Update now** works at any time.

## Mobile updates

- Update connected environments and providers from **Settings → Environments** on mobile.
- Update the mobile app via the App Store or Google Play (background over-the-air updates apply on next app switch and preserve drafts/queued messages).

## Troubleshooting

- **Version mismatch**: Update whichever side (app or server) the connection notice names.
- **Failed update**: Retry once; confirm you updated the host machine (not just the client) and that only one server owns the N9 home directory.
- **macOS Alpha → Beta**: Open `/Applications/N9.app` manually and re-pin it to the Dock.
- **Desktop won't start?** If the recovery window reports an incompatible migration history, use the build that last wrote to the database or install a compatible update. Select **Update** if available or **Copy details** for a bug report.

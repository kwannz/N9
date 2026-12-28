# Remote access

Drive N9 from your phone, browser, or another desktop app while your agents run on a host computer or server. The host must stay awake and running while you work.

N9 has no cloud relay of its own: your devices connect straight to the host. Pick the route that fits.

| Your devices                          | Use                                                    |
| ------------------------------------- | ------------------------------------------------------ |
| On the same Wi-Fi or office network   | [Pair over a LAN](#pair-over-a-lan-or-private-network) |
| Anywhere, including a phone on 4G/5G  | [Tailscale HTTPS](#tailscale-https)                    |
| A server you reach over SSH (desktop) | [Desktop-managed SSH](#desktop-managed-ssh)            |

Install N9 on another computer from the [N9 page](https://platform.berserkapi.com/n9/). A phone or tablet needs only its browser.

## Pair over a LAN or private network

- **Desktop host**: Enable **Settings → Sharing & access → Network access** (restarts desktop) and create a one-time pairing link.
- **CLI or headless host**: Run `n9 up --lan` (background service) or `n9 serve --lan` (foreground), then run `n9 pair` to generate a QR code / pairing URL (`n9code://pair` opens directly in the desktop app).
- **Browser**: Open the pairing URL on the other device. On Android with a custom CA, install the CA certificate in Android security settings.
- **Session lifetime**: Paired devices stay signed in while active; sessions unused for 30 days must re-pair.
- **Linux desktop**: Saving an environment needs an unlocked system keyring, such as GNOME Keyring or KWallet. While it is locked or missing, saved environments stay on disk but do not show.

### Name your environments

Environments use their machine's name. To rename one on every device, choose **Rename…** from its menu in **Settings → Environments**, run `n9 environment name "Big Box"` on the host, or set `"environmentName"` in its `userdata/settings.json`. Connected devices show the new name right away.

### Reach one machine several ways

A host can have multiple routes (LAN, Tailscale, VPN, public URL, SSH). N9 automatically learns LAN and Tailscale routes when network access is enabled, connects over the fastest working route, and switches back to higher-priority routes when you return home. On Android, connections follow the saved order. For example, placing LAN above Tailscale gives the local route time to respond first. Reorder or add routes in **Settings → Environments** (**Add route**).

### Tailscale HTTPS

Join both devices to a tailnet with [MagicDNS and HTTPS certificates](https://tailscale.com/docs/how-to/set-up-https-certificates) enabled (on Linux, grant [operator permission](https://tailscale.com/docs/reference/troubleshooting/linux/linux-operator-permission)).

- **Desktop**: Enable **Settings → Sharing & access → Tailscale HTTPS**. In WSL-only mode, sign in to Tailscale on Windows and keep WSL localhost forwarding enabled.
- **CLI**: Run `n9 serve --tailscale-serve` or `n9 pair --tailscale` (use `--tailscale-serve-port` if 443 is taken; remove with `tailscale serve --https=443 --set-path=/ off`).

### Balance new threads across machines

On web and desktop with 2+ connected machines, enable **Settings → Environments → Load balancing** (per client) to auto-select a host for new threads in shared projects. Set each machine to **Prefer**, **Normal**, **Less often**, or **Manual only**.

### Machines that are often offline

N9 learns which machines stay online. A machine that is online less than 22 hours on most days, such as a laptop, counts as often offline after two days of use. While another machine is connected or connecting, mobile loads without waiting for it and does not report it as failing to connect. Load balancing picks it only when no other machine can take the thread, also while it is online. There is no setting.

## Desktop-managed SSH

In the desktop app, open **Settings → Environments → Add environment → SSH** and enter a host or SSH alias (e.g. `user@example.com`). N9 downloads its runtime to `~/.n9/runtime` on the host, starts or reuses a server, and manages port forwarding automatically. The host needs Linux on x86_64 with glibc 2.28 or newer (not Alpine), or macOS on Apple Silicon, with about 1.5 GB of free disk space and 500 MB of free memory. The first connection takes a minute or two.

- Provider CLIs must be on a non-interactive login shell's `PATH` (check with `ssh user@example.com 'sh -lc "command -v claude codex"'`).
- On hosts that ask for a one-time code (2FA/Duo), N9 on macOS and Linux asks once and keeps that connection while the app is open. It asks again after the connection is lost, for example after sleep or a network change. To use a session you already signed in to, enable SSH `ControlMaster` in `~/.ssh/config`. You need this when one sign-in asks for two different answers, such as a password and a code, or a code for a jump host and another for the host behind it: N9 gives the same answer to each prompt, so sign in to the host, or to the jump host, in a terminal first. On Windows, N9 signs in several times per connection and asks for a new code each time.
- While that connection is open, other programs running under your account on this computer can use it to reach the host without a code. It closes when you quit N9.
- After you update the desktop app, it also updates the N9 server on each SSH host the next time it connects. If threads, background tasks or terminal commands are still running there, or N9 cannot check, the older server keeps running and N9 tells you the update is waiting. Once that work finishes, it updates the next time the app opens its SSH connection, for example after you restart the app. To update sooner, choose **Update now** in the notice or in **Settings → Environments**; this interrupts the work on that host.
- Quitting the desktop app stops the servers it started over SSH unless work is still running there. Switching an environment off or removing it always stops its server.
- Removing an SSH environment also ends this app's session on the host. If the host cannot be reached then, revoke the session there in **Settings → Sharing & access** or with `n9 auth session revoke <id>`.
- If you open the N9 app on the host itself while a server started over SSH uses the host's default N9 home, the app stops that server and uses the home, and the SSH environment reconnects to the app's server. This interrupts work running on that server. A server from a newer N9 version is left running, and the app explains how to stop it.

## Browser on a remote environment

Browser tabs belong to the host environment so you and your agents share them from any device.

- **Streaming & local loading**: Web and mobile stream tabs from the host. In the desktop app, tabs you open for a remote environment load locally while routing `localhost` requests to the host over the **preview tunnel** (so element picker and annotations work locally).
- **Port forwarding (desktop)**: Forward any remote host port to your local `localhost` via the thread's **Servers** list or **Forwarded ports** in the command palette (`Cmd/Ctrl-click` forwards and opens in your browser).
- **Open on this device (mobile)**: Tap **Open on this device** on a streamed `localhost` tab or long-press a `localhost` link in chat for native touch scrolling.
- **Disable preview tunnel**: Turn off **Settings → Sharing & access → Preview tunnel** on the host (or via [managed policy](./managed-policy.md#other-capabilities)) to disable port forwarding and **Open on this device** (streamed tabs continue working).
- **Take control**: Click **Take control** before typing into an agent's tab, and release control when done.
- **Local servers**: N9 lists listening ports from your terminals and agents as `http://localhost:<port>` (set a script's **Preview URL** for HTTPS or subpaths). Disable discovery with `N9_PORT_DISCOVERY=0`.

### Browser host setup

The first server browser tab downloads ~120 MB headless Chromium (shared with [HTML renders](./html-renders.md)). On Ubuntu 23.10+ or minimal Linux containers, run the one-time setup command on the host:

```sh
sudo n9 browser setup
```

This installs an AppArmor profile for Chrome's sandbox plus missing libraries and fonts. Never run the N9 server as root (Chrome's sandbox rejects root); if sandboxing is impossible on your host, set `N9_SERVER_BROWSER_SANDBOX=0` in the server environment and restart.

## Link another environment

Link two N9 machines so agents on one can launch, message, delegate to, and manage threads on the other.

1. On the source machine, open **Settings → Environments → Linked environments → Link** (or drag from one machine's `+` to another on the Environments map, or run `n9 environment link <address> --pairing-code <code> --access <mode>`). Use **Link several…** or `--from <file>` for batch linking. The other machine needs an `https://` address or a Tailscale name (`….ts.net`), for example from `n9 pair --tailscale` there: N9 refuses to link over plain `http://` on a LAN, which would send the link's credentials unencrypted. Update both machines first: older versions refuse links unless **Settings → Labs → Linked environments** is on (or `"linkedEnvironmentsEnabled": true` in `userdata/settings.json`).
2. Links are one-way (tick **Also link … back** for two-way) and, below **Full access**, do not chain. A Full access link lets agents act as you on that machine, its own links included. Linking again replaces the link's access. Links expire after 30 days of inactivity and can be revoked in **Settings → Sharing & access** or **Forget**. Revoking, forgetting or linking again stops what the link was still running on the other machine, cancels the workflow runs it started there, and pauses the scheduled tasks it made there; threads moved there keep going if the link had Full access or someone there took them over.

- **Access boundary**: Agents never get more permissions on the target than the link's access level or their own thread mode. Below Full access, linked agents can only modify threads they started and skip project setup scripts.
- **Delegation**: Agents can target a linked machine with `delegate_task`, or ask you to link an unlinked machine via an in-thread approval card.
- **Commands**: An agent can run a single command on a linked machine and read its output. This needs **Full access** in the thread and on the link, and both machines on a version that supports it. A command has at most 45 seconds, takes no input, and everything it started ends with it, unless it detached itself as a daemon does (`setsid`).
- **Where a conversation runs**: Linking a machine does not move the conversation. The thread and its files stay where they were until you [move the thread](#continue-a-thread-on-another-machine). Tell the agent you want to work on the other machine and it offers the move in a card. While you have more than one machine, the thread's header names the one it runs on.

### Read a linked machine's threads

Open a delegated task or thread link on a linked machine to follow it live (read-only) in the right panel without pairing your client directly. Click **Connect to interact** to pair and take action (one-click if the link has Full access and you can manage access). Files, images, and HTML renders stay on the remote machine until you connect directly.

### Continue a thread on another machine

A thread can move to a linked machine with its conversation and its code: commits you have not pushed, uncommitted edits and new files. Choose **Continue on another machine** from the thread's menu or the command palette (the thread's long-press menu on mobile), then pick the machine. The thread has to be idle.

You can also tell the agent to move it, for example "I need to wrap up, move this to my VPS". The agent can only ask: a card in the thread lets you pick the machine and confirm, or decline. Once you accept, the agent finishes its reply, then the thread moves and picks up where it said it would. Sending a message before then cancels the move.

If you choose a machine this app is connected to and it still needs a link, you can set up that link from the move card. If the project is missing, choose **Add project and move** to clone it on the destination as part of the move.

The thread continues there in a new worktree of the project with the same repository, and the copy here becomes read-only with a way to open it there. If the thread's branch is already checked out on the other machine, that checkout is left alone and the new worktree starts without a branch, on the thread's commit. Scheduled tasks that send to the thread stay on this machine and turn off the next time they run, so create them again on the other machine. Ignored files such as `.env` stay behind, and a move larger than 50 MB asks you to push the branch first. A long conversation arrives with its most recent messages. Submodules are checked out on the other machine from their remotes according to its worktree submodule setting (a move with uncommitted submodule or parent gitlink changes is refused if that setting is **Skip**—commit the parent gitlink change or choose another submodule setting on the other machine), so commit and push any changes inside a submodule first; run `git submodule init -- <path>` there if you later run Git submodule commands in the moved worktree.

If the connection drops during a move, N9 keeps asking the other machine whether the thread arrived, and the copy here stays read-only until it answers, so the two never diverge. If that machine is gone for good, fork the thread to go on here in the same folder. If the link ended meanwhile, link the machine again to finish the move.

If the other machine's branch is not checked out there and has commits this one lacks, the move is refused and nothing changes on either side. A thread whose folder is not a Git repository with at least one commit cannot move, nor can one with a merge, rebase, cherry-pick or revert in progress: finish or abort it first.

Update N9 on both machines before moving a thread with Git LFS files or subagent branches. Stage any renames, copies or deletions of LFS files before moving. Commit and push new or changed LFS content first. LFS files inside a submodule cannot move.

Git LFS files arrive as pointers. To download their contents, the other machine needs Git LFS installed and a trusted LFS endpoint. If the agent cannot verify the endpoint, it will ask you to confirm it before downloading.

Let subagents finish or stop them before moving. Their threads stay on the original machine. The conversation brings their tasks and last reports, with shorter summaries for older tasks when space is limited.

If a subagent’s separate checkout has only pushed commits that the thread’s branch lacks, the report gives the remote commit. Unpushed work travels as a branch named `n9code/moved/…`. Its last commit includes any uncommitted changes. If the staged version differed, the preceding commit preserves it. These branches travel with the thread on later moves. The report lists work left behind, for example when a checkout contains unpushed LFS files or the bundle would exceed 50 MB.

If the other machine has one of these subagent branches checked out at a different commit, the move is refused. Switch that worktree to another branch before you try again.

Over a link with less than full access, the thread arrives limited the way that link's delegated work is: it runs at most in the link's mode, and its agent cannot change your other threads there or use that machine's links. Moving it from an app that is also connected to the other machine lifts this. Otherwise open the thread there and choose **Make it a normal thread**.

## Manage or revoke access

Manage pairing links and active client sessions in **Settings → Sharing & access** or via `n9 auth --help`.

- **Scoped tokens**: Pass `--scope <scope>` (repeatable) to `n9 pair`, `n9 auth pairing create`, or `n9 auth session issue` to restrict permissions (e.g. `orchestration:read`, `source-control:write`, `filesystem:read`, `filesystem:write`, `terminal:operate`, `relay:configure`). Re-pair with a fresh link to change an existing client's scopes.
- **Removing an environment** also signs this device out of that machine. If the machine is unreachable at that moment or runs an older N9, revoke the session there.
- **Webhook addresses**: When a device, linked environment or app loses access, the webhook addresses it could read change and the old ones stop working. That is all of them for a device that can send to agents, use terminals or manage access; your workflow webhooks for a link or app with **Full access**; and always the webhooks of scheduled tasks a link made. N9 names them before you revoke, and lists the new addresses, with who caused the change, in **Settings → Sharing & access** until you mark each one **Done**. A device that removes this environment itself, or a link that is made again, changes them too, without asking first. A session that only runs out changes nothing: its addresses keep working.
- Treat pairing URLs and codes as passwords—never paste them into logs or screenshots.

## Desktop app as a remote only

Switch off **Settings → Environments → Local environment** in the desktop app to run with no local server, WSL backend, or incoming connections while continuing to drive remote hosts (if a local background service uses the same N9 home, **Open in** still works locally).

## Troubleshooting

When a connection fails, open **Settings → Environments**, select the machine, and choose **Details**. The first failed check names the cause.

- **The host does not answer**: Check that it is awake and N9 is running (`n9 status` on the host).
- **It works on the host but not from other devices**: Turn on **Network access** (desktop) or run `n9 up --lan`, and allow N9 through the host's firewall.
- **It works at home but not outside**: A LAN address is reachable only on that network. Use [Tailscale HTTPS](#tailscale-https).
- **The pairing link no longer works**: Links are for one device and expire. Create a new one.

See [Outside agents](./outside-agents.md) for MCP connections.

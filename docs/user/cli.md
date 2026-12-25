# CLI reference (`n9`)

The `n9` command runs and manages N9 servers, background services, remote access, threads, workflows, and diagnostics. Run `n9 --help` or `n9 <command> --help` for full flags.

See [Install N9](./install.md#command-line) for installation (`curl -fsSL https://raw.githubusercontent.com/kwannz/N9/main/scripts/install.sh | sh`, `irm https://raw.githubusercontent.com/kwannz/N9/main/scripts/install.ps1 | iex`, or `npx n9@latest`).

## Running and connecting

| Command                  | Description                                                                                                                      |
| ------------------------ | -------------------------------------------------------------------------------------------------------------------------------- |
| `n9 [path]` / `n9 start` | Start a foreground server and open the web app (optionally in a project directory).                                              |
| `n9 serve`               | Start the server without opening a browser (`--lan`, `--tailscale-serve`, `--host`, `--port`, `--base-dir`).                     |
| `n9 app [path]`          | Open a directory as a project/thread in the running desktop app.                                                                 |
| `n9 up`                  | Interactive setup for remote access (N9 Connect and/or LAN) plus background service (`--connect`, `--lan`, `--no-lan`, `--yes`). |
| `n9 connect`             | Manage N9 Connect (`n9 connect`, `--for <email>`, `request`, `status`, `login`, `logout`, `link`, `unlink`).                     |
| `n9 status`              | Show how other devices can reach this host (`--json`).                                                                           |
| `n9 pair`                | Generate a one-time pairing URL / QR code (`--tailscale`, `--scope <scope>`).                                                    |

## Background service and updates

| Command               | Description                                                                                                                                         |
| --------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `n9 service`          | Manage the background service (`install`, `status`, `restart`, `uninstall`, `protect [--undo]`). See [Background service](./background-service.md). |
| `n9 update [version]` | Update `n9` and the service (`--channel nightly`, `--allow-downgrade`, `--yes`).                                                                    |
| `n9 install`          | Install this version as the `n9` command. To install the background service, run `n9 service install`.                                              |
| `n9 uninstall`        | Remove the launcher, background service, and downloaded versions (keeps `~/.n9/userdata` and `service.env`).                                        |

## Threads, projects, and workflows

| Command       | Description                                                                                                                                                                                                                |
| ------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `n9 thread`   | Script threads on the host (`start`, `send`, `show`, `configure`, `list`; supports `--wait`, `--json`, `--worktree`, `--provider`, `--model`, `--option`). See [Host scripts](./outside-agents.md#host-scripts-n9-thread). |
| `n9 project`  | Manage projects on the host (e.g. `n9 project add <path> --track <folder>`).                                                                                                                                               |
| `n9 workflow` | Start and steer durable workflows (`start`, `list`, `show`, `resume`, `cancel`, `questions`, `signal`, `withdraw`, `hooks`, `store`). See [Workflows](./workflows.md).                                                     |

## Environments, auth, themes, and policy

| Command          | Description                                                                                                                                                                           |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `n9 environment` | Name this environment on every device (`n9 environment name "Big Box"`, `--reset`), or link peer environments (`link <addr> --pairing-code <code> --access <mode>`, `--from <file>`). |
| `n9 auth`        | Manage pairing codes, sessions, and N9 Connect device approvals (`pairing create`, `session list/revoke/issue`, `connect-device list/approve/revoke`).                                |
| `n9 theme`       | Manage server-published themes (`set <id>`, `clear`, `show`). See [Appearance](./appearance.md#environment-themes).                                                                   |
| `n9 policy`      | Validate, inspect, and generate MDM/GPO templates for [managed policies](./managed-policy.md) (`check`, `show`, `settings`, `templates`).                                             |

## Diagnostics and maintenance

| Command            | Description                                                                                                |
| ------------------ | ---------------------------------------------------------------------------------------------------------- |
| `n9 doctor`        | Inspect database size and reclaim disk space (`--dry-run`, `--fix`); names a settings file it cannot read. |
| `n9 browser setup` | One-time Linux host setup (AppArmor sandbox profile, libraries, fonts) for the headless preview browser.   |
| `n9 trace summary` | Summarize local server trace latency and errors (`--since 30m`, `--limit 50`).                             |
| `n9 triage`        | Launch Claude Code, Codex, or Antigravity in your terminal with the N9 triage playbook.                    |
| `n9 feedback`      | Send or inspect agent feedback reports (`list [--json]`, `--kind`, `--subject`, `--expected`, `--actual`). |

# CLI reference (`t4`)

The `t4` command runs and manages N9 servers, background services, remote access, threads, workflows, and diagnostics. Run `t4 --help` or `t4 <command> --help` for full flags.

See [Install N9](./install.md#command-line) for installation (`curl -fsSL https://t4.codes/install.sh | sh`, `irm https://t4.codes/install.ps1 | iex`, or `npx t4@latest`).

## Running and connecting

| Command                  | Description                                                                                                                      |
| ------------------------ | -------------------------------------------------------------------------------------------------------------------------------- |
| `t4 [path]` / `t4 start` | Start a foreground server and open the web app (optionally in a project directory).                                              |
| `t4 serve`               | Start the server without opening a browser (`--lan`, `--tailscale-serve`, `--host`, `--port`, `--base-dir`).                     |
| `t4 app [path]`          | Open a directory as a project/thread in the running desktop app.                                                                 |
| `t4 up`                  | Interactive setup for remote access (N9 Connect and/or LAN) plus background service (`--connect`, `--lan`, `--no-lan`, `--yes`). |
| `t4 connect`             | Manage N9 Connect (`t4 connect`, `--for <email>`, `request`, `status`, `login`, `logout`, `link`, `unlink`).                     |
| `t4 status`              | Show how other devices can reach this host (`--json`).                                                                           |
| `t4 pair`                | Generate a one-time pairing URL / QR code (`--tailscale`, `--scope <scope>`).                                                    |

## Background service and updates

| Command               | Description                                                                                                                                         |
| --------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `t4 service`          | Manage the background service (`install`, `status`, `restart`, `uninstall`, `protect [--undo]`). See [Background service](./background-service.md). |
| `t4 update [version]` | Update `t4` and the service (`--channel nightly`, `--allow-downgrade`, `--yes`).                                                                    |
| `t4 install`          | Install this version as the `t4` command. To install the background service, run `t4 service install`.                                              |
| `t4 uninstall`        | Remove the launcher, background service, and downloaded versions (keeps `~/.t4/userdata` and `service.env`).                                        |

## Threads, projects, and workflows

| Command       | Description                                                                                                                                                                                                                |
| ------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `t4 thread`   | Script threads on the host (`start`, `send`, `show`, `configure`, `list`; supports `--wait`, `--json`, `--worktree`, `--provider`, `--model`, `--option`). See [Host scripts](./outside-agents.md#host-scripts-t4-thread). |
| `t4 project`  | Manage projects on the host (e.g. `t4 project add <path> --track <folder>`).                                                                                                                                               |
| `t4 workflow` | Start and steer durable workflows (`start`, `list`, `show`, `resume`, `cancel`, `questions`, `signal`, `withdraw`, `hooks`, `store`). See [Workflows](./workflows.md).                                                     |

## Environments, auth, themes, and policy

| Command          | Description                                                                                                                                                                           |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `t4 environment` | Name this environment on every device (`t4 environment name "Big Box"`, `--reset`), or link peer environments (`link <addr> --pairing-code <code> --access <mode>`, `--from <file>`). |
| `t4 auth`        | Manage pairing codes, sessions, and N9 Connect device approvals (`pairing create`, `session list/revoke/issue`, `connect-device list/approve/revoke`).                                |
| `t4 theme`       | Manage server-published themes (`set <id>`, `clear`, `show`). See [Appearance](./appearance.md#environment-themes).                                                                   |
| `t4 policy`      | Validate, inspect, and generate MDM/GPO templates for [managed policies](./managed-policy.md) (`check`, `show`, `settings`, `templates`).                                             |

## Diagnostics and maintenance

| Command            | Description                                                                                                |
| ------------------ | ---------------------------------------------------------------------------------------------------------- |
| `t4 doctor`        | Inspect database size and reclaim disk space (`--dry-run`, `--fix`); names a settings file it cannot read. |
| `t4 browser setup` | One-time Linux host setup (AppArmor sandbox profile, libraries, fonts) for the headless preview browser.   |
| `t4 trace summary` | Summarize local server trace latency and errors (`--since 30m`, `--limit 50`).                             |
| `t4 triage`        | Launch Claude Code, Codex, or Antigravity in your terminal with the N9 triage playbook.                    |
| `t4 feedback`      | Send or inspect agent feedback reports (`list [--json]`, `--kind`, `--subject`, `--expected`, `--actual`). |

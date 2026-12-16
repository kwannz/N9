<p align="center"><img src="./assets/prod/logo.svg" width="96" height="96" alt="N9" /></p>

<h1 align="center">N9 — personal build</h1>

<p align="center">A private, local-only build of N9.</p>

This checkout is a personal fork, not an official release. It carries no license files or
third-party notices, no product analytics or telemetry, no N9 Connect relay, and no update
checks. The CLI is `n9` (`t4` still works), and an existing `~/.t4` profile keeps being used.

N9 runs the coding agents on your machine and gives them one fast interface. It works with
Claude Code, Codex, OpenCode, Grok Build, Antigravity, Kiro, Pi, Muse Code, fx, and any
[ACP](./docs/user/providers-acp.md) agent. If an agent is set up on your computer, N9 can
control it.

## What you get

- **Your subscriptions.** N9 does not resell tokens. It drives the agents you are already signed in to.
- **Every agent in one place.** Change models in the middle of a thread. Let Claude hand a task to Codex.
- **Desktop, web, and phone.** One server, and every client shows the same threads. The mobile clients connect directly; there is no hosted relay.
- **Git built in.** Each thread can work in its own worktree. Review the diff, then commit, push, and open a pull request with one button.
- **Fast.** Performance is a feature here. We measure it, and we treat a dropped frame as a bug.
- **Open.** All the code is here. If you don't like something, change it.

## Install

This build is built from source; there are no hosted installers, package-manager taps, or store
listings.

### Desktop app

```bash
pnpm install
pnpm run build:desktop
```

`pnpm run dist:desktop:dmg` (or the `linux`/`win` variants) packages an artifact locally.

### Command line

```bash
pnpm install
pnpm run dev
```

That starts the local server and opens the web app. The binary built from this checkout (`t4`)
is the CLI; the launchers that install it answer to `n9` as well.

### Sign in to an agent

N9 needs one agent that is installed and signed in. For example, install [Claude Code](https://claude.com/product/claude-code) and run `claude auth login`, or install [Codex CLI](https://developers.openai.com/codex/cli) and run `codex login`.

[Provider setup](./docs/user/install.md#providers) has the steps for each agent. [Install N9](./docs/user/install.md) covers nightly builds, AppImage, WSL, and NixOS.

## Documentation

- [Install and first run](./docs/user/install.md)
- [Remote access from a phone or another machine](./docs/user/remote-access.md)
- [Permission modes](./docs/user/permission-modes.md)
- [Source control](./docs/user/source-control.md)
- [Connect outside agents over MCP](./docs/user/outside-agents.md)
- [FAQ](./docs/user/faq.md)

[All docs](./docs/README.md) has the full list.

## Contributing

This is a private personal project, so there is no contribution process. Build it, change it, keep
your own notes.

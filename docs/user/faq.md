# FAQ

## Is N9 a harness?

No. A harness turns an LLM into an agent (tools, execution loop, and results)—like Claude Code's Agent SDK or Codex App Server. N9 drives those harnesses through one fast interface; it does not work without at least one installed agent.

Bring your own: Claude Code, Codex, Grok Build, OpenCode, Google Antigravity, Kiro, Pi, Muse Code, fx, or any [ACP agent](./providers-acp.md). See [Provider setup](./install.md#providers).

## Why use N9 instead of Claude Code or the Codex app?

- **Bring your own subscription, or use Berserk**: Use Claude, Codex, and every other agent you already have installed in one place, or [sign in to Berserk](./berserk.md) for prepaid models.
- **Remote-first**: Run `n9 up` on any box and drive it from anywhere.
- **Native mobile app**: Approve steps, review PRs, and steer threads from iOS and Android.
- **Open source (MIT)**: Fork the source code under your own branding if you ever want something different.

## Can I use N9 with my Claude Code subscription?

Yes.

## How much does N9 cost?

N9 itself is free. You pay your own model/agent providers, or top up a prepaid [Berserk](./berserk.md) account (or a [NOEXP](./noexp.md) one). Connecting your own devices is free, with no limit on machines.

## Can I fork or redistribute N9?

This is a private personal build of the source, so it carries no license file or trademark notices.

## Why is my Claude 5-hour limit draining so fast?

Since v0.1.7, Claude in N9 drains your 5-hour limit at the same rate as Claude Code directly (an earlier Anthropic Agent SDK discrepancy has been resolved). If you still see it, [update N9](./updating.md) on the machine running your agents.

## How do I use N9 remotely?

Your agents run wherever the N9 server runs (desktop, server, or VPS). Run `n9 up` on that machine and connect via LAN or Tailscale. See [Remote access](./remote-access.md).

## How do I use N9 on my phone?

This build is not on the App Store or Google Play: build the iOS or Android app from source ([Mobile app](./install.md#mobile-app)) and connect it to your computer with a pairing link. A phone browser works too, without an app. The phone is a remote control—your host computer runs the agents and must stay on. See [Remote access](./remote-access.md).

## Why does my connection keep dropping?

Open **Settings → Environments**, select the machine, and choose **Details**: the first failed check names the cause. See [Troubleshooting](./remote-access.md#troubleshooting).

## Will I get banned for using my subscription?

No. N9 stays within the TOS of Claude Code, Codex, Google Antigravity, Grok Build, and official ACP bindings.

## Can I add a bunch of accounts for one provider?

N9 intentionally does not include an automatic multi-account switcher to avoid risking provider TOS bans. Adding a separate work/personal account is supported ([Codex](./providers-codex.md#use-multiple-accounts), [Claude](./providers-claude.md#multiple-accounts-and-presets)). For larger pools managed externally (e.g. via [CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI)), N9 can display pooled limits under Usage ([Connect a hub](./usage.md#connect-a-cliproxyapi-hub)).

## What if I don't have a subscription?

[Sign in to Berserk](./berserk.md) in **Settings → Providers** and top up on [Berserk's purchase page](https://platform.berserkapi.com/purchase). N9 sets up Claude Code on Berserk and uses Berserk for new threads. [NOEXP](./noexp.md) is an alternative you can sign in to next to it.

## Can I use an API key or OpenRouter instead of a subscription?

Yes. Add another provider instance in **Settings → Providers** with its own environment variables and endpoint (your subscription setup stays untouched). See [OpenRouter for Claude](./providers-claude.md#openrouter-and-local-routers) and [Providers](./install.md#providers).

## Does N9 support local models?

No. N9 focuses on frontier coding agents.

## Does my code go to N9 servers?

No. Code and prompts go directly from your machine to your chosen provider. When you use N9 from another device, that device connects straight to your machine.

N9 sends usage data to the Berserk gateway you are signed in to: version, OS, feature names, durations, error kinds and request ids, linked to your account. It never sends prompts, replies, code, file paths or repository names. It is on by default, starts only after you have answered a notice, and stops with **Share usage data** in Settings or `n9 telemetry off`. N9 sends no crash reports or connection traces. See [Data and telemetry](./telemetry.md).

## Worktrees are eating my disk. How do I clean them up?

Enable automatic cleanup or run **Delete now** in **Settings → Worktrees → Cleanup**. See [Storage cleanup](./project-settings.md#storage-cleanup).

## Is there voice input?

Yes—on-device speech on iOS, Android, and macOS 26+ desktop, or via a paired environment on web/desktop/mobile. See [Voice input](./voice-input.md).

## Does it work on Windows, Mac, and Linux?

Yes, all three (desktop app and CLI). Note: there are no Intel Mac builds (run a server from source there), and Windows users can also run agents inside WSL. See [Install](./install.md).

## Why is my provider not showing up?

Usually the provider CLI is not installed, not signed in, or not on the `PATH` of the **server machine** (especially with version managers). Authenticate on the server machine first (e.g. `codex login` or `claude auth login`) and set **Binary path** in **Settings → Providers** if needed.

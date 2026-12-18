# FAQ

## Is N9 a harness?

No. A harness turns an LLM into an agent (tools, execution loop, and results)—like Claude Code's Agent SDK or Codex App Server. N9 drives those harnesses through one fast interface; it does not work without at least one installed agent.

Bring your own: Claude Code, Codex, Grok Build, OpenCode, Google Antigravity, Kiro, Pi, Muse Code, fx, or any [ACP agent](./providers-acp.md). See [Provider setup](./install.md#providers). (Longer read: [What is a harness?](https://n9.gg/blog/post/what-is-a-harness))

## Why use N9 instead of Claude Code or the Codex app?

- **Bring your own subscription, or use Berserk**: Use Claude, Codex, and every other agent you already have installed in one place, or [sign in to Berserk](./berserk.md) for prepaid models.
- **Remote-first**: Run `n9 up` on any box and drive it from anywhere.
- **Native mobile app**: Approve steps, review PRs, and steer threads from iOS and Android.
- **Open source (MIT)**: Fork the source code under your own branding if you ever want something different.

## Can I use N9 with my Claude Code subscription?

Yes.

## How much does N9 cost?

N9 itself is free. You pay your own model/agent providers, or top up a prepaid [Berserk](./berserk.md) account (or a [NOEXP](./noexp.md) one). N9 Connect is free for up to 3 connected host machines per account (phones and browsers don't count). You can also self-host or use LAN/Tailscale.

## Can I fork or redistribute N9?

This is a private personal build of the source, so it carries no license file or trademark notices.

## Can I connect more than 3 machines with N9 Connect?

Yes. Link a paid N9 Chat account from your account menu → **N9 Chat → Link N9 Chat**: N9 Chat Pro raises the limit to 10 machines, and Premier raises it to 100. See [More machines with N9 Chat](./remote-access.md#more-machines-with-n9-chat).

## Why is my Claude 5-hour limit draining so fast?

Since v0.1.7, Claude in N9 drains your 5-hour limit at the same rate as Claude Code directly (an earlier Anthropic Agent SDK discrepancy has been resolved). If you still see it, [update N9](./updating.md) on the machine running your agents.

## How do I use N9 remotely?

Your agents run wherever the N9 server runs (desktop, server, or VPS). Run `n9 up` on that machine and connect via N9 Connect, LAN, Tailscale, or [app.n9.codes](https://app.n9.codes). See [Remote access](./remote-access.md).

## How do I use N9 on my phone?

Install the [iOS](https://apps.apple.com/us/app/n9-code-remote-claude-more/id6787819824) or [Android](https://play.google.com/store/apps/details?id=com.n9tools.n9code) app and connect it to your computer with N9 Connect or a pairing link. The phone is a remote control—your host computer runs the agents and must stay on. See [Mobile app](./install.md#mobile-app) and [Remote access](./remote-access.md).

## Why does N9 Connect keep disconnecting?

Open **Settings → Environments**, select the machine, and choose **Details**—the first failed check identifies the cause. See [N9 Connect troubleshooting](./n9-connect-troubleshooting.md). Tailscale also works great as a direct fallback.

## Will I get banned for using my subscription?

No. N9 stays within the TOS of Claude Code, Codex, Google Antigravity, Grok Build, and official ACP bindings.

## Can I add a bunch of accounts for one provider?

N9 intentionally does not include an automatic multi-account switcher to avoid risking provider TOS bans. Adding a separate work/personal account is supported ([Codex](./providers-codex.md#use-multiple-accounts), [Claude](./providers-claude.md#multiple-accounts-and-presets)). For larger pools managed externally (e.g. via [CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI)), N9 can display pooled limits under Usage ([Connect a hub](./usage.md#connect-a-cliproxyapi-hub)).

## What if I don't have a subscription?

[Sign in to Berserk](./berserk.md) in **Settings → Providers** and top up on [Berserk's top-up page](https://api.berserkapi.com:20898/orders). N9 sets up Claude Code, Codex, and N9 Harness for each of your Berserk groups and uses Berserk for new threads. [NOEXP](./noexp.md) is an alternative that works the same way.

## Can I use an API key or OpenRouter instead of a subscription?

Yes. Add another provider instance in **Settings → Providers** with its own environment variables and endpoint (your subscription setup stays untouched). See [OpenRouter for Claude](./providers-claude.md#openrouter-and-local-routers) and [Providers](./install.md#providers).

## Does N9 support local models?

No. N9 focuses on frontier coding agents.

## Does my code go to N9 servers?

No. Code and prompts go directly from your machine to your chosen provider. With N9 Connect, traffic travels over a Cloudflare tunnel (`cloudflared` on your machine); N9's relay coordinates the link without proxying your HTTP/WebSocket sessions.

N9 sends no crash reports or connection traces. Anonymous usage events (never prompts, code, file paths, or repository names) are sent only if you turn on **Share usage data** in Settings; it is off by default. See [Data and telemetry](./telemetry.md).

## Worktrees are eating my disk. How do I clean them up?

Enable automatic cleanup or run **Delete now** in **Settings → Worktrees → Cleanup**. See [Storage cleanup](./project-settings.md#storage-cleanup).

## Is there voice input?

Yes—on-device speech on iOS, Android, and macOS 26+ desktop, or via a paired environment on web/desktop/mobile. See [Voice input](./voice-input.md).

## Does it work on Windows, Mac, and Linux?

Yes, all three (desktop app and CLI). Note: there is no standalone `n9` binary for Intel Macs (use the desktop app there), and Windows users can also run agents inside WSL. See [Install](./install.md).

## Why is my provider not showing up?

Usually the provider CLI is not installed, not signed in, or not on the `PATH` of the **server machine** (especially with version managers). Authenticate on the server machine first (e.g. `codex login` or `claude auth login`) and set **Binary path** in **Settings → Providers** if needed.

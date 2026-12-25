# ACP providers

N9 can run any coding agent from the official [ACP Registry](https://agentclientprotocol.com/get-started/registry) or any local ACP-compatible command. Enable built-in providers such as Codex, Claude, Grok Build, OpenCode, Pi, and Antigravity directly in **Settings → Providers**.

N9 negotiates ACP v2 preview when supported and falls back to ACP v1 automatically. For `claude-agent-acp`, set `CLAUDE_AGENT_ACP_EXPERIMENTAL_V2=0` in the instance's environment overrides if you need ACP v1.

## Add an agent

- **From the ACP Registry**: Open **Settings → Providers → Add provider → Show more**, search for an agent compatible with your server, click **Add**, and complete sign-in. Registry agents are third-party code—review an agent's source and license before adding it.
- **Local ACP command**: Under **Show more → Local ACP command**, enter the executable path/name, literal arguments (one per row—no shell expansion; e.g., `dsh` with `--profile` and `acp`), and a display name.

## WorkBuddy (CodeBuddy)

Use your WorkBuddy account through Tencent's CodeBuddy CLI. The WorkBuddy desktop app alone is not enough.

1. Add the CLI in **Settings → Providers**, either way:
   - **Let N9 install it** (needs npm on the server): Open **Add provider → Show more**, search for `WorkBuddy`, and click **Add** next to **Codebuddy Code**.
   - **Use your own install** (macOS and Linux): Run `npm install -g @tencent-ai/codebuddy-code` or `curl -fsSL https://www.codebuddy.cn/cli/install.sh | bash` on the server, refresh the providers, and add **WorkBuddy (CodeBuddy)** from the agents found there.
2. Click **Sign in** and choose **Login with WeChat** for the China edition or **Login with Google/Github** for the international edition.

To use an API key instead, add these in the instance's **Environment** settings:

| Edition       | Variables                                                          |
| ------------- | ------------------------------------------------------------------ |
| China         | `CODEBUDDY_API_KEY` and `CODEBUDDY_INTERNET_ENVIRONMENT=internal`  |
| International | `CODEBUDDY_API_KEY` (leave `CODEBUDDY_INTERNET_ENVIRONMENT` unset) |

### Use both editions

Run each edition as its own instance. If the registry already shows **Codebuddy Code** as **Added**, choose **Enter manually** and use `codebuddy-code` as the **Registry agent ID**.

Give each instance its own API key variables. A browser sign-in is shared by every WorkBuddy instance on the same server, even when each has a different `CODEBUDDY_CONFIG_DIR`, so it cannot keep two accounts apart.

### If a message waits for you

With [Process mode](./dynamic-workflows.md#process-mode) on, WorkBuddy can ask for approval before it starts. Click **waiting for you** in the thread header to approve it, or turn Process mode off for the thread.

## Installation and updates

Registry agents run on your N9 server (including when accessed remotely) and install under `<n9-home>/tools/<agent-id>/<version>/` with SHA-256 verification when provided. N9 checks for Registry updates in the background and installs them on the next provider refresh. Set **Executable override** to use your own local binary instead.

## Sign in

Open the agent's account section in **Settings → Providers** and click **Sign in** (choose an auth method if multiple are offered).

- **Browser sign-in**: Opens the auth URL on your device while the agent runs on the server.
- **Terminal sign-in**: Runs in an in-app terminal on the server (or uses a response field on mobile).
- **API keys**: Add required variables in the instance's **Environment** settings.

Credentials stay in the agent's own store; changing a shared login stops running threads for that agent on the server while keeping history.

## Models, commands, and native sessions

- **Models & options**: Reported automatically by the agent in the model picker. Add unlisted model IDs under **Custom models**.
- **Commands & skills**: Agent slash commands appear under **Provider** in `/`; `$`-prefixed commands appear in the `$` skill menu.
- **Native sessions**: When supported by the agent, expand its provider card, choose a project, and select **List sessions** to import existing sessions into N9 threads.
- **Text generation**: Select an ACP model in **Settings → Threads → Text generation model** to generate titles, commit messages, and PR descriptions.

## Permissions and terminals

Registry agents enforce their own sandbox and approval rules (switchable via their mode picker in model options). When an agent asks for approval, N9 answers according to the thread's [permission mode](./permission-modes.md):

- **Supervised**: Shows approval requests in chat.
- **Auto-accept edits**: Auto-approves edits inside the thread's folders; asks for everything else.
- **Auto** and **Full access**: Approves automatically.

File reads and searches never wait for approval. Devin runs commands in N9 terminals; other agents run their own terminals and report output/exit status.

## Checkpoints

Checkpoint rollback restores workspace files as usual. Because ACP agents cannot rewind their own conversation, the next turn starts a fresh session with the kept conversation history.

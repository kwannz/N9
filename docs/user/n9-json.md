# Project configuration (`n9.json`) and actions

Check an `n9.json` file into your repository root to share project actions (setup, dev, test, and cleanup scripts), worktree defaults, icons, and multi-repo settings with everyone opening the repo in N9.

## Inheritance order

Settings that `n9.json` can declare resolve in this order (first non-inherited value wins):

1. **Project override** in Settings
2. **Environment setting** in Settings
3. **`n9.json`** in the repository
4. **Built-in default**

## Schema reference

Add `"$schema": "https://raw.githubusercontent.com/kwannz/N9/main/n9.schema.json"` for editor autocomplete and validation:

```json
{
  "$schema": "https://raw.githubusercontent.com/kwannz/N9/main/n9.schema.json",
  "iconPath": "assets/logo.svg",
  "defaultThreadEnvMode": "worktree",
  "worktreeSubmodules": "top-level",
  "worktreeSparsePatternsPath": ".n9/sparse-checkout",
  "ignoreRepositories": ["vendor/big"],
  "scripts": [
    {
      "name": "Setup",
      "command": "pnpm install",
      "icon": "configure",
      "runOnWorktreeCreate": true,
      "async": false
    },
    {
      "name": "Dev",
      "command": "pnpm dev",
      "icon": "play",
      "previewUrl": "http://localhost:3000",
      "autoOpenPreview": true,
      "stopOnSettle": true
    },
    {
      "name": "Clean",
      "command": "cargo clean",
      "icon": "build",
      "runOnSettle": true
    },
    {
      "name": "Test",
      "command": "pnpm test",
      "icon": "test",
      "runOnTurnEnd": true
    }
  ]
}
```

### Top-level fields

| Field                        | Values / Description                                                                                                                                                                          |
| ---------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `iconPath`                   | Workspace-relative path to a project icon (checked before auto-detected icons).                                                                                                               |
| `defaultThreadEnvMode`       | `"local"` or `"worktree"` — default workspace mode for new threads.                                                                                                                           |
| `worktreeSubmodules`         | `"recursive"` (default), `"top-level"`, or `"none"`.                                                                                                                                          |
| `worktreeSparsePatternsPath` | Repo-relative path to a Git sparse-checkout pattern file (non-cone syntax; Git 2.35+).                                                                                                        |
| `ignoreRepositories`         | Repo-relative paths to exclude in [multi-repo projects](./multi-repo-projects.md).                                                                                                            |
| `worktreeLayout`             | Custom `{ "create": "...", "remove": "..." }` commands for multi-repo or custom worktrees (requires approval; see [Custom worktree layout](./multi-repo-projects.md#custom-worktree-layout)). |
| `scripts`                    | Up to 50 project actions (see below).                                                                                                                                                         |

## Project actions (`scripts`)

Import `n9.json` scripts or define local actions in **Settings → Projects → Actions** (run them from the thread details panel, command palette, or [keybindings](./keybindings.md) via `script.<id>.run`).

| Field                 | Description                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| --------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `name`                | Display name in the actions menu.                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `command`             | Shell command run in an N9 terminal at the project root.                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `icon`                | `"play"` (default), `"test"`, `"lint"`, `"configure"`, `"build"`, or `"debug"`.                                                                                                                                                                                                                                                                                                                                                                                               |
| `runOnWorktreeCreate` | Runs automatically when a new worktree is created. Skipped for agent-initiated worktrees below **Full access**.                                                                                                                                                                                                                                                                                                                                                               |
| `async`               | For `runOnWorktreeCreate` only: `true` (default) starts the agent immediately; `false` waits for the script to finish first.                                                                                                                                                                                                                                                                                                                                                  |
| `stopOnSettle`        | Stops this action's terminal and child processes when its thread settles.                                                                                                                                                                                                                                                                                                                                                                                                     |
| `runOnSettle`         | Runs in the thread's worktree whenever the thread settles (skipped in main checkouts). If other open threads share the worktree, including a room's bots, the script waits until the last of them settles. Settle scripts run one at a time across the server. Terminal closes on success, stays open on failure.                                                                                                                                                             |
| `runOnTurnEnd`        | Runs the action with this exact name and command as an acceptance gate after each agent turn. The command comes from the action saved in the project, never from this file's text; an edited or renamed entry is not run. Only **Full access** threads run it; other threads skip it and show a status row. A non-zero exit sends the last 4096 bytes of output back to the agent as a follow-up message, at most three times; a fourth failure stops and asks you to fix it. |
| `previewUrl`          | Opens this URL in the in-app browser when the script runs (desktop only).                                                                                                                                                                                                                                                                                                                                                                                                     |
| `autoOpenPreview`     | Automatically opens the browser panel at `previewUrl` on script start.                                                                                                                                                                                                                                                                                                                                                                                                        |

> Note: In multi-repo projects, only the project folder's `n9.json` is read—nested repo `n9.json` files are ignored.

A `runOnTurnEnd` entry only names which saved action is the gate: import or save the same action (same name and command) in Settings → Projects → Actions first. Editing the file cannot change the command that runs; a renamed or edited entry is skipped.

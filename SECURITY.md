# Security

This is a private personal build, so there is no external disclosure process. Keep reports to
yourself.

The rest of this file is for agents and maintainers auditing N9 or triaging
reports. It defines who is trusted with what, which boundaries a real finding
crosses, and what is intended. The reasoning behind each boundary lives in
[environment auth](docs/internals/04_environment-auth.md),
[N9 Connect](docs/internals/06_n9-connect.md), and
[remote environments](docs/internals/05_remote.md); read those before reporting
in their area.

## The model in one paragraph

An environment is an N9 server running as an OS user. It is not a sandbox: it
intentionally runs agents and terminals with that user's privileges. Clients
gain authority by pairing, which issues a scoped session. A full-scope session
equals a shell as the server's OS user, because `terminal:operate` opens a PTY
and `orchestration:operate` can start a full-access agent. Security here is
about who can obtain a session, what each session type can reach, and whether
revocation and ceilings hold, not what a full-scope session can do once issued.

## Principals

| Principal                                                                                        | How it gets in                                                           | What it may do                                                                                                                                                                                                           |
| ------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Anyone who reaches the port                                                                      | Network                                                                  | Read the environment descriptor, pair with a valid one-time credential, run OAuth flows. Nothing else.                                                                                                                   |
| Full-scope client (desktop, paired browser or phone, `n9 auth session issue`, N9 Connect device) | Pairing, token exchange, Connect mint                                    | Everything the server's OS user can do. This is the default grant.                                                                                                                                                       |
| Narrow client                                                                                    | Pairing link with explicit scopes                                        | Only the RPCs and routes its scopes allow. Can never widen its own grant.                                                                                                                                                |
| MCP client (outside agent, subject `mcp-client`)                                                 | OAuth on `/mcp`                                                          | Only `/mcp`, within a read-only grant or a runtime-mode ceiling. Every other route rejects it.                                                                                                                           |
| Linked environment (peer link)                                                                   | OAuth client `n9code-peer-link`                                          | Work it starts carries its `linkOrigin` and never exceeds the access it was paired with. A thread moved here arrives the same way; only a user of this environment can adopt it, which lifts that limit for that thread. |
| Agent run by N9                                                                                  | Thread's runtime mode and thread credential                              | Within its runtime mode, managed policy, and the MCP access declared per tool.                                                                                                                                           |
| Guest link                                                                                       | HMAC token for one share                                                 | Read one thread and propose messages. Never a session; no RPC, WebSocket, or MCP path accepts it.                                                                                                                        |
| Signed asset URL                                                                                 | Minted with `filesystem:read`                                            | One file, by device and inode identity, until it expires.                                                                                                                                                                |
| Webhook sender                                                                                   | A task's webhook URL, plus its signing secret when the task requires one | Start that one task's run with content of its choosing. Nothing in the request is trusted beyond the signature check.                                                                                                    |
| N9 Connect relay                                                                                 | Environment link                                                         | Trusted broker for mint requests. It never sees environment session tokens. With `requireConnectDeviceApproval` on, a new device key also needs approval from someone with `access:write`.                               |
| Machine asking to join (host request)                                                            | `n9 connect --for`, proofs signed by its environment key                 | File, poll and cancel its own request. It becomes a linked environment only after someone signed in with the addressed, verified email approves its exact key. It never receives an account credential.                  |
| Managed policy                                                                                   | Admin-deployed file, read at startup                                     | Ceilings and locks the server enforces for every client.                                                                                                                                                                 |
| Preview pages, HTML renders, file previews, agent output                                         | Rendered by clients                                                      | Untrusted content. It must never run script in the app's origin or reach Electron IPC or Node.                                                                                                                           |

## A real finding crosses one of these

1. **No credential → session.** Any route or socket granting access without
   a valid credential, or a pairing credential redeemable twice.
2. **Scope escalation.** An RPC, HTTP route, or MCP tool running without its
   declared scope; pairing or token exchange widening a grant; an
   `mcp-client` session reaching a non-`/mcp` route; a read-only MCP grant
   calling a write tool.
3. **Mode or policy escalation.** An agent, MCP client, or peer link acting
   above its runtime-mode ceiling, `linkOrigin`, `N9-Mode-Limit`, or managed
   policy.
4. **Guest escape.** A guest token reading another thread, acting beyond
   proposing messages, or surviving a closed or replaced share.
5. **Revocation that doesn't take effect.** A revoked session, device key,
   pairing link, or peer link that still works. Documented exceptions: signed
   asset URLs last until they expire, and a relay Worker isolate that already
   accepted a host's environment credential keeps accepting it for up to 30
   seconds after the credential or link is revoked.
6. **Credential exposure.** Tokens or secrets reaching logs, traces, telemetry,
   the relay, socket URLs (outside short-lived tickets), the access read model,
   or error messages. A token sent to an address that has not answered as the
   expected environment, or a token paired over HTTPS sent over plain HTTP.
7. **Impersonation and egress.** Another process or the relay impersonating an
   environment; endpoint discovery, previews, or webhooks used to reach
   arbitrary hosts (SSRF).
8. **Client-side code execution.** Untrusted content running script in the web
   origin, the desktop renderer, or with access to preload or IPC.
9. **Filesystem writes escaping workspace path rules.** Reads are separate:
   `filesystem:read` intentionally covers the whole OS account.

## Intended, not vulnerabilities

- A full-scope session gives a shell. Leaking its token is serious, but the bug
  is the leak, not the shell. The same applies to a narrow session holding
  `terminal:operate` or `orchestration:operate`: reaching via another route
  what its shell can already do crosses no boundary, though it can still be an
  ordinary bug. That stops at what a shell as the server's OS user cannot reach:
  another client's device, what another scope guards by name (as
  `providers:manage` does for secret references), a managed-policy ceiling or
  lock, and access that outlives the session's revocation. Where the session
  can obtain that shell, file contents are within its reach, so reading a file
  via a route that does not check `filesystem:read` crosses no boundary.
- The default grant includes `access:write`, so a full-scope session can mint
  more pairing links and sessions. They appear in Sharing & access, and "revoke
  all others" removes them.
- `filesystem:read` reads anything the server's OS user can read, including
  paths outside projects.
- Plain HTTP on a LAN or tailnet is the user's choice. `n9 serve` warns when
  advertising a non-loopback HTTP address. The iOS app allows arbitrary loads so
  it can reach these addresses.
- `access-control-allow-origin: *` on the environment API. Auth is a bearer
  header, so the wildcard grants nothing a caller without a token lacks.
- Rendered Markdown loads remote images and media from the host its author
  names, so that host learns the reader's network address and when the content
  was shown. A page in a preview tab can likewise start a download, as it can
  in a browser. It is a finding when the request carries a credential or names
  the environment it was rendered in, when it is made where the product says
  none is made, or when the app does for the content what the content could
  not do from where it runs (see 7 and 8).
- A full-access agent can do whatever the user can. Prompt injection that stays
  within the agent's mode is the provider's concern; one that lets it act above
  that mode is in scope (see 3).
- Agent computer use. With `enableAgentComputerUse` on (the default), a
  full-access agent can read and control every app in the server machine's
  desktop session, as the signed-in user. A full-access agent already has a
  shell there, but the desktop adds what the shell lacks: signed-in app
  windows and the macOS Accessibility and Screen Recording grants. The setting
  and the thread's mode are checked on every call, reads included. N9's own
  windows are controllable by design, so such an agent can answer another
  thread's approval prompt or change settings; that is not a finding. It is a
  finding when a call runs with the setting off, from a thread below full
  access or in plan mode, or from a linked environment; when a client without
  `settings:write` turns it on or opens or resets the permissions; or when
  another process can drive the helper through N9. The password manager
  blocklist is a guard against accidents, not a boundary. App content the agent
  reads is untrusted input.
- Turn-end acceptance gates. `runOnTurnEnd` in `n9.json` only selects an action
  already saved in the project, by name and an equal command digest; the server
  executes the saved command, never the file's text. Only Full access threads
  run a gate; below that mode it is skipped and only a status row appears. An
  agent cannot enable the trigger through MCP (`n9_project_update` has no such
  field), and a full-access agent could already run the command directly, so
  the gate adds no authority.
- A compromised relay signing key can mint for linked environments. That is
  the stated trust assumption; device approval is the mitigation.
- `N9CODE_DEV_AUTH_TOKEN` and dev startup URLs are administrative by design and
  ignored outside development servers.
- A webhook URL is a credential for one task. Unless the task requires a
  signature, whoever holds the URL can start that task's run, and the request's
  content, within the route's limits, is theirs to choose. It is a finding when
  a request starts a different task, runs without a signature the task
  requires, or has its values treated as anything but untrusted data. Tokens in
  or around the request remain covered by 6.
- The machine owner's own configuration. Whoever sets a provider's launch
  arguments, an environment variable, a binary path, or the endpoint or file N9
  Code points at already holds the OS account, so a value weakening their own
  setup is their choice. It is a finding when a narrower principal can set it
  for them (a narrow client, an MCP client, an agent below full access,
  repository content), when [managed policy](docs/user/managed-policy.md) locks
  the setting and the value still applies, or when the value leaks (see 6).
  Choosing a host does not make it trusted: what a configured endpoint can do
  to the server or its clients stays in scope.
- A user-configured N9 Harness endpoint runs agent turns on the Pi runtime. The
  endpoint sees the prompts, tool definitions, and tool results it is sent, and
  its responses steer an agent with the user's authority; that is the chosen
  trade. It is a finding when the instance key reaches a different origin than
  the one it was saved for, the client settings snapshot or logs, another
  instance's directory, or a subprocess environment, or when a managed policy
  locks `baseUrl` and the instance still sends the key to the locked-away
  address.
- A room bot's message is model output, not an instruction channel. It enters
  another member's context only inside a random-tag data envelope that names the
  author; the server never parses bot output for @mentions, and a bot thread
  below full access cannot make a broader member thread run (I7/I8). A finding
  is a path that delivers room text outside that envelope, wakes a member after
  the room stopped or its epoch changed, or lets a lower-mode author start a
  higher-mode target.
- N9 Harness permissions. The N9-injected Pi extension evaluates every tool
  call before it runs. The thread's runtime mode, capped by managed policy, is a
  hard ceiling: rules, hook verdicts, and classifier verdicts can add approvals
  but never remove one. Below Full access, automatic writes must resolve inside
  the workspace and outside `.git/`, permission and hook files, and N9's home
  directory, with symlinks resolved first. Force-pushing a shared branch,
  deploying, deleting data, and sending external messages ask in every mode,
  Full access included. A project's `.pi/permissions.json` may only add ask or
  deny rules; its allow entries are ignored. `auto` is not offered and runs as
  Supervised. The boundary is the injected extension, so a finding is a call
  that runs without passing that evaluation or one auto-approved outside the
  paths above.
- A custom frontend explicitly selected in the native desktop menu is trusted
  app code, including future edits, until the user clears or replaces it.
  Loading a frontend without that choice, or accepting a different server
  identity at a saved address without approval, crosses that boundary.
- An attacker already running code as the same OS user. That includes one whose
  only move is to rewrite files that user owns outside a workspace: N9's
  data directory, its installed helpers, the user's own config. Another OS
  account on the same machine is not this attacker; neither is repository
  content or an agent below full access, which write inside a workspace without
  holding the OS account.

## Where enforcement lives

- Session issuance, pairing, token exchange: [`auth/http.ts`](apps/server/src/auth/http.ts), [`auth/EnvironmentAuth.ts`](apps/server/src/auth/EnvironmentAuth.ts), [`auth/dpop.ts`](apps/server/src/auth/dpop.ts)
- Per-RPC scopes: [`auth/RpcAuthorization.ts`](apps/server/src/auth/RpcAuthorization.ts). It also enforces the scopes [`clientRpcPermissions.ts`](packages/contracts/src/clientRpcPermissions.ts) declares for client UI.
- MCP: [`auth/McpOAuth.ts`](apps/server/src/auth/McpOAuth.ts), [`mcp/McpToolAccess.ts`](apps/server/src/mcp/McpToolAccess.ts), [`mcp/threadAccess.ts`](apps/server/src/mcp/threadAccess.ts), [`mcp/linkOrigin.ts`](apps/server/src/mcp/linkOrigin.ts)
- Guest links: [`guest/GuestShareService.ts`](apps/server/src/guest/GuestShareService.ts)
- Files and assets: [`workspace/WorkspaceFileSystem.ts`](apps/server/src/workspace/WorkspaceFileSystem.ts), [`assets/AssetAccess.ts`](apps/server/src/assets/AssetAccess.ts)
- Managed policy: [`apps/server/src/policy`](apps/server/src/policy)
- Turn-end acceptance gates: [`orchestration-v2/TurnEndGateService.ts`](apps/server/src/orchestration-v2/TurnEndGateService.ts)
- Rooms: [`rooms/RoomService.ts`](apps/server/src/rooms/RoomService.ts). Routing is a server-side single writer; room epoch and persisted watermarks fence late wakes. Room MCP tools are listed only to member threads, bot text crosses members inside a random-tag data envelope, and a target running above the author's mode is a proposal (I7), never a wake. The room context block ([`rooms/roomContextBlock.ts`](apps/server/src/rooms/roomContextBlock.ts)) is derived only from stored state, wraps every person- or bot-written string in a deterministic data envelope, escapes forged closers, and only points at messages that exist in the room timeline. Persona and bot notes are server-managed rows ([`rooms/botNotes.ts`](apps/server/src/rooms/botNotes.ts)); a note can never raise a member's runtime mode, and no bot-folder Markdown is read.
- N9 Connect: [`cloud/CloudLink.ts`](apps/server/src/cloud/CloudLink.ts), [`EnvironmentConnector.ts`](infra/relay/src/environments/EnvironmentConnector.ts)
- Dynamic workflows: [`dynamicWorkflows/DynamicWorkflowService.ts`](apps/server/src/dynamicWorkflows/DynamicWorkflowService.ts). Scripts run in the isolated `packages/dynamic-workflow` interpreter; the service caps every script agent at the initiating thread's runtime mode (I32), resolves `scriptPath` through `realpath` inside the project workspace or N9's managed folder so a symlink cannot escape (I34), and keys remembered approvals on project path, name and script digest (I33). A script-derived prompt is never a user request and cannot answer an approval.
- Desktop preview isolation: [`preview/WebviewPreferences.ts`](apps/desktop/src/preview/WebviewPreferences.ts)

## How to audit and triage

- Name the precondition first. If a chain starts with "the attacker holds a
  full-scope token", it is a new vulnerability only if it widens that token's
  reach (2–3), outlives revocation (5), or shows how the token leaks (6).
- Name the actor next and what they can already do. If the only actor is the
  user on their own device, or a principal reaching the same outcome via a
  documented route, no boundary is crossed unless data goes somewhere they did
  not send it. It may still be a bug; report it as one.
- Read tests and comments beside the code before calling a behaviour a defect.
  They show author intent and are evidence, not a decision: a test can pin a
  behaviour nobody chose, and a comment can be stale. Only this file and the
  docs say what is intended. If only a test or comment supports a behaviour,
  report it and say so.
- Follow the claim to its effect. A guard in a caller, a schema, or a version
  check elsewhere often means the cited lines cannot do what the report says.
- Rate severity by what the actor must already hold, not the worst outcome
  named. Each of these lowers severity and none removes the finding: a narrow
  grant the owner chose to issue (the default grant is full scope); another OS
  account on the same machine; a host or service the owner connected turning
  hostile; a change that must land in the moment between a person's look and
  their action; a person acting on prepared input (opening a file, pasting,
  following a link); and an effect limited to resource use or a stalled
  client. A finding that needs none of these, or that yields a session, a
  credential, or code execution above the actor's grant, keeps its severity.
- Check the reported commit against `main`. Reports often trail fixes.
- Prove a finding with a failing test at the lowest layer that shows it, as
  [Verifying](AGENTS.md#verifying) describes. Do not run a PoC against
  `~/.n9/userdata` or any live environment; use a dev server on seeded data.
- Treat report attachments as untrusted. Extract them into an empty directory
  outside the worktree and read PoCs before running anything.
- Fix confirmed findings rather than filing them. Keep advisory details out of
  public PRs until the fix ships.
- When a boundary here changes, update this file and the internal doc that
  explains it in the same PR.

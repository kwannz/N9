# Remote architecture

Each connection joins a client to one environment over HTTP and WebSocket. Direct access, Tailscale,
SSH, and N9 Connect change how the client reaches the server; they do not introduce a different
execution model.

## Identity is independent of the route

- An environment keeps its ID across restarts and endpoint changes. Repository identity can
  correlate clones across environments (preferring `upstream` for PR features, grouping forks by
  `origin`), but work never silently crosses environments.
- [Environment ID initialization](../../apps/server/src/environment/ServerEnvironment.ts) publishes
  atomically and retains repair state so concurrent initializers choose the same winner; do not
  sweep that recovery state as temp cleanup.
- **Routes are untrusted hints.** Only the connecting client can prove reachability. Never fall back
  to loopback when a shareable endpoint is unavailable (loopback names the client's own machine).
  Verify a direct or learned route answers as the expected environment before sending credentials,
  and never let a token paired over HTTPS downgrade to plain HTTP.
- Pull request routing trust covers the saved route set: adding or changing a route revokes trust;
  reordering does not.

## Peer links

A [peer link](../../apps/server/src/peer/PeerLinks.ts) lets one environment's agents work in another
by signing in to the target's `/mcp` as an ordinary OAuth client (`n9code-peer-link`). The receiving
side lists and revokes it in Sharing & access like any other session, and owns its expiry/renewal.

- **Mode ceilings always narrow.** Forwarded calls carry the calling agent's modes in
  `N9-Mode-Limit`, which the receiving `/mcp` can only intersect downward with the link's approved
  access.
- **Non-full-access links are fenced by `linkOrigin`.** Threads launched by a peer link (and their
  derived forks, subagents, and spawned threads) carry an immutable `linkOrigin` stamp enforced in
  shared access rules ([`mcp/linkOrigin.ts`](../../apps/server/src/mcp/linkOrigin.ts)). Below full
  access, linked work can mutate only threads with the same origin, cannot touch projects, settings,
  scheduled tasks, or further links, and skips project setup scripts and worktree layout commands
  (in a project that declares a layout, a worktree launch or handoff for such a thread fails;
  restoring a missing folder brings back plain checkouts). Full-access links are not fenced because
  their agents already run as the receiving OS user. Being unfenced only answers who asked: a
  layout command still runs only with a person's approval of its text, and for an agent only from
  a thread in Full access, both checked in
  [`TaskFolders`](../../apps/server/src/workspace/TaskFolders.ts) at every run.
- **Commands need full access on both sides.** `n9_terminal_run` has no mode of its own once a
  process starts, so the sending side checks its thread and the receiving side checks the link and
  `N9-Mode-Limit` again before it spawns. The receiving side serves it to linked callers only.
- **Revoking a link ends its work.** Every end of the link's session that is not an expiry stops the
  threads carrying that `linkOrigin`, also when it was revoked while the server was down. A person's
  message after the revocation, or an unfenced move, makes a thread this environment's own.
  Commands from an outside client, or from an agent in a thread a link started, check that link in
  the transaction that commits them; keep that check there, not earlier. A scheduled task keeps the
  link that made it, runs only while that link stands, and becomes this environment's own when a
  person here saves it or turns it on again.
  A workflow run keeps the link that started it and hands it to the runs and agents it starts; a
  dynamic workflow run goes by its thread. Both are cancelled for good.
- **A webhook address changes with the access that could read it.** A paired device that acts as the
  user here (sends to agents, types in terminals or manages access) reads every address, itself or
  through an agent. Full access as a link or app reads every workflow hook; a scheduled task's address
  is told only to the link that made it, whoever has the task now. The transaction that ends the
  session replaces those addresses, and the transaction that stores a delivery checks the address
  again. A new tool or subscription that returns an address must fit this rule, check after reading
  it that the session still stands, or
  [`TriggerAddresses`](../../apps/server/src/persistence/TriggerAddresses.ts) must learn of it.
- **A client that ends its own session changes the addresses too.** Whoever holds a lost phone could
  otherwise remove the environment and leave nothing here to revoke. Two cases change nothing: a
  process that made its session and never let the token out, such as a CLI command, and a client that
  replaces its session by proving the old one (a browser's cookie, the desktop app's own bootstrap)
  and still reads as much. Never take a label, user agent or IP address as that proof. Linking again
  ends the old link from the other side, so it counts as leaving, whatever access the new one has.
- **Namespace idempotency keys.** All callers on the linking side share one session on the receiving
  side, so idempotency keys must be hashed with the caller's namespace before forwarding.
- **Clients read linked threads as standard thread streams.**
  [`PeerThreadRelay`](../../apps/server/src/peer/PeerThreadRelay.ts) proxies the same stream format
  read-only so there is no second transcript schema to maintain.

## Hosted web is a client

The hosted web app stores its connection catalog in the browser and connects directly to each
environment without proxying traffic. A [hosted pairing URL](../../apps/web/src/hostedPairing.ts)
puts the backend target in the query and the pairing secret in the URL fragment so the secret never
reaches the hosted origin, then strips it from history.

## Desktop previews tunnel loopback

A desktop webview for a remote environment keeps `localhost` URLs and tunnels loopback connections
through `/api/preview/tunnel` on the environment's own origin:

- **Fixed SOCKS5 proxy, not PAC.** Chromium ignores PAC scripts for loopback hosts. Use a fixed
  proxy that routes only loopback through the tunnel (excluding link-local addresses) and never
  falls back directly—a failed or disabled tunnel must error rather than silently load the
  reviewer's own localhost.
- **Media tickets and local-owner check.** Desktop main holds no environment credentials, so the
  renderer supplies a media ticket per connection (also tracking route switches). Because Chromium
  cannot authenticate to SOCKS5 and a forwarded port is a plain local port, on Linux and macOS both
  listeners serve only connections the system attributes to the current OS user (`/proc/net/tcp`
  on Linux, `lsof` on macOS), and a connection whose owner cannot be read is refused. On Windows
  the listeners do not check the owner.

## Access and process ownership are separate

- Tailscale supplies an endpoint for normal pairing; auth remains the environment's responsibility.
- [SSH cleanup](../../packages/ssh/src/tunnel.ts) stops a remote server only if the launcher started
  it; a server discovered already running must survive client disconnect.
- SSH launches replace an older server only once it is known to be idle, and a quit stops one only
  then, because a downloaded app update installs on quit. The new version's `__ssh-helper` reads the
  old server's database and process table, so servers too old to be asked still get an answer, and
  no answer counts as busy. Change its query only in ways older databases accept. While an update
  waits, the launch record keeps the running server's own runner: that difference is what makes the
  next connect try again, and pairing needs that version because a newer CLI refuses a database a
  running server owns when it has migrations to add.
- An SSH replacement has no trial or rollback. If the new version does not start, the old one stays
  down and the next connect tries the new one again. Starting the old one instead would need the
  [database rollback](./07_server-updates.md#commit-boundary-and-database-rollback) that only
  background services have.
- Remote servers outlive client releases. Clients negotiate features via advertised capabilities
  rather than assuming version parity. Process replacement uses the
  [update protocol](./07_server-updates.md).

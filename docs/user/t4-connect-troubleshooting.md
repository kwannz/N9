# T4 Connect troubleshooting

A T4 Connect connection passes through four stages:

1. **This device** reaches T4 Connect over the internet.
2. **T4 Connect** verifies your sign-in and host link.
3. **The host's tunnel** (`cloudflared`) forwards the request to the host.
4. **T4 on the host** answers.

When a connection fails, open **Settings → Environments**, select the environment, and choose **Details**—the first failed stage identifies the cause below. On the host itself, run `t4 connect status` or check **Settings → Sharing & access**.

## The host's tunnel is offline

T4 Connect could not reach the host's tunnel (host is asleep/offline, T4 isn't running, or outbound port 7844 is blocked).

1. Confirm the host is awake and running T4.
2. Run `t4 connect status` on the host.
3. If the host was offline for 7+ days on an older version, start and update T4 on the host to recreate its tunnel.

## Port 7844 is blocked on the host

`cloudflared` connects outbound to Cloudflare on **TCP and UDP port 7844** (normal web traffic still works when 7844 is blocked).

- **Tailscale exit node**: Run `tailscale set --exit-node=` on the host or allow outbound 7844 on the exit node.
- **Work VPN / firewall**: Allow outbound TCP/UDP 7844, or bypass T4 Connect by adding a direct Tailscale route ([Reach one machine several ways](./remote-access.md#reach-one-machine-several-ways)).

## The tunnel works, but T4 does not answer

The tunnel is up, but T4 didn't respond on `127.0.0.1` (crashed, starting up, port changed, or `T4CODE_HOST` bound only a non-loopback IP).

Restart T4 on the host (`t4 service restart` for a background service) and run `t4 connect status`.

## The T4 Connect address does not resolve or answer

The host's T4 Connect address failed DNS, TLS, connection, or timed out.

1. Confirm the host is online and run `t4 connect status`.
2. If only the host fails, check DNS/VPN/proxy (stale DNS caches clear in ~30 minutes).
3. If the address no longer points to this host, re-link it: toggle **T4 Connect** off and on in **Settings → Sharing & access**, or run `t4 connect link` and restart the server.

## This device can't reach T4 Connect

The issue is on the client device's network:

1. Check for captive portals or dead Wi-Fi.
2. Temporarily disable VPNs, firewalls, ad blockers, or DNS filters (on iPhone, test turning off Wi-Fi **Connectivity Assist**).
3. Try another network or add a direct Tailscale route ([Reach one machine several ways](./remote-access.md#reach-one-machine-several-ways)).

## Sign-in, account, or link problems

- **Different account**: Sign in to the same T4 Connect account on both sides (on host: `t4 connect logout && t4 connect`).
- **T4 Connect disabled on host**: Turn on **Settings → Sharing & access → T4 Connect** or run `t4 connect`.
- **Link not yet applied**: Restart T4 on the host (`t4 service restart` or restart desktop app).
- **Expired session**: Sign out of T4 Connect and sign back in.
- **Waiting for device approval**: Approve the displayed code from an existing device or run `t4 auth connect-device approve <code>` on the host ([Approve new devices](./remote-access.md#approve-new-devices)).
- **Machine limit reached**: Deregister an unused host or [link a paid T4 Chat account](./remote-access.md#more-machines-with-t4-chat), then restart the host.

## The clock is off

T4 Connect uses short-lived signed proofs. Enable automatic date and time on both the host and client device, then retry.

## The host runs an older T4

Update T4 on the host machine ([Updating T4](./updating.md)).

## T4 Connect returned an error

| Error                                            | Fix                                                                                                                           |
| ------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------- |
| `environment_link_limit_exceeded` / tunnel limit | Deregister an unused host or link a paid T4 Chat account, then restart the host.                                              |
| `auth_invalid` / `invalid_bearer`                | Run `t4 connect login` (or `t4 connect logout && t4 connect`), then restart the server.                                       |
| Expired or invalid link proof                    | Sync system clock, update T4, and restart.                                                                                    |
| HTTP 403 (unrecognized)                          | If device approval is on, update the client and approve it; otherwise check proxies/firewalls and save any Cloudflare Ray ID. |
| HTTP 408, 429, or 5xx                            | Temporary—wait a few minutes for automatic retry.                                                                             |

After fixing a permanent error, restart the host (`t4 service restart` or restart `t4 serve`). If T4 stops when SSH disconnects, see [background-service troubleshooting](./background-service.md#troubleshooting).

## Report a problem

Open an issue on [GitHub](https://github.com/pingdotgg/t4code/issues) with:

- **Copy diagnostics** from the environment's **Details**
- Output of `t4 connect status` on the host
- Trace ID (if shown)
- `~/.t4/userdata/logs/relay-client.ndjson` (tunnel tokens are already stripped)

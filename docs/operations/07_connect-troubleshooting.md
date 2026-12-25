# N9 Connect troubleshooting

> For builds that run their own N9 Connect relay ([setup](./02_connect-setup.md)). The released N9 builds have it switched off.

An N9 Connect connection passes through four stages:

1. **This device** reaches N9 Connect over the internet.
2. **N9 Connect** verifies your sign-in and host link.
3. **The host's tunnel** (`cloudflared`) forwards the request to the host.
4. **N9 on the host** answers.

When a connection fails, open **Settings → Environments**, select the environment, and choose **Details**—the first failed stage identifies the cause below. On the host itself, run `n9 connect status` or check **Settings → Sharing & access**.

## The host's tunnel is offline

N9 Connect could not reach the host's tunnel (host is asleep/offline, N9 isn't running, or outbound port 7844 is blocked).

1. Confirm the host is awake and running N9.
2. Run `n9 connect status` on the host.
3. If the host was offline for 7+ days on an older version, start and update N9 on the host to recreate its tunnel.

## Port 7844 is blocked on the host

`cloudflared` connects outbound to Cloudflare on **TCP and UDP port 7844** (normal web traffic still works when 7844 is blocked).

- **Tailscale exit node**: Run `tailscale set --exit-node=` on the host or allow outbound 7844 on the exit node.
- **Work VPN / firewall**: Allow outbound TCP/UDP 7844, or bypass N9 Connect by adding a direct Tailscale route ([Reach one machine several ways](../user/remote-access.md#reach-one-machine-several-ways)).

## The tunnel works, but N9 does not answer

The tunnel is up, but N9 didn't respond on `127.0.0.1` (crashed, starting up, port changed, or `N9_HOST` bound only a non-loopback IP).

Restart N9 on the host (`n9 service restart` for a background service) and run `n9 connect status`.

## The N9 Connect address does not resolve or answer

The host's N9 Connect address failed DNS, TLS, connection, or timed out.

1. Confirm the host is online and run `n9 connect status`.
2. If only the host fails, check DNS/VPN/proxy (stale DNS caches clear in ~30 minutes).
3. If the address no longer points to this host, re-link it: toggle **N9 Connect** off and on in **Settings → Sharing & access**, or run `n9 connect link` and restart the server.

## This device can't reach N9 Connect

The issue is on the client device's network:

1. Check for captive portals or dead Wi-Fi.
2. Temporarily disable VPNs, firewalls, ad blockers, or DNS filters (on iPhone, test turning off Wi-Fi **Connectivity Assist**).
3. Try another network or add a direct Tailscale route ([Reach one machine several ways](../user/remote-access.md#reach-one-machine-several-ways)).

## Sign-in, account, or link problems

- **Different account**: Sign in to the same N9 Connect account on both sides (on host: `n9 connect logout && n9 connect`).
- **N9 Connect disabled on host**: Turn on **Settings → Sharing & access → N9 Connect** or run `n9 connect`.
- **Link not yet applied**: Restart N9 on the host (`n9 service restart` or restart desktop app).
- **Expired session**: Sign out of N9 Connect and sign back in.
- **Waiting for device approval**: Approve the displayed code from an existing device or run `n9 auth connect-device approve <code>` on the host ([Approve new devices](./02_connect-setup.md)).
- **Machine limit reached**: Deregister an unused host, then restart the host.

## The clock is off

N9 Connect uses short-lived signed proofs. Enable automatic date and time on both the host and client device, then retry.

## The host runs an older N9

Update N9 on the host machine ([Updating N9](../user/updating.md)).

## N9 Connect returned an error

| Error                                            | Fix                                                                                                                           |
| ------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------- |
| `environment_link_limit_exceeded` / tunnel limit | Deregister an unused host or link a paid N9 Chat account, then restart the host.                                              |
| `auth_invalid` / `invalid_bearer`                | Run `n9 connect login` (or `n9 connect logout && n9 connect`), then restart the server.                                       |
| Expired or invalid link proof                    | Sync system clock, update N9, and restart.                                                                                    |
| HTTP 403 (unrecognized)                          | If device approval is on, update the client and approve it; otherwise check proxies/firewalls and save any Cloudflare Ray ID. |
| HTTP 408, 429, or 5xx                            | Temporary—wait a few minutes for automatic retry.                                                                             |

After fixing a permanent error, restart the host (`n9 service restart` or restart `n9 serve`). If N9 stops when SSH disconnects, see [background-service troubleshooting](../user/background-service.md#troubleshooting).

## Report a problem

Open an issue on [GitHub](https://github.com/kwannz/N9/issues) with:

- **Copy diagnostics** from the environment's **Details**
- Output of `n9 connect status` on the host
- Trace ID (if shown)
- `~/.n9/userdata/logs/relay-client.ndjson` (tunnel tokens are already stripped)

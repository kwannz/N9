# Data and telemetry

N9 sends usage data to the Berserk gateway you are signed in to. It is on by default, and nothing is
sent until you have answered the notice that says so. The data is sent with your own API key, so it
is linked to your Berserk account; it is not anonymous.

## Turn it off

Any one of these is enough:

- **Turn off** in the notice.
- **Share usage data** in Settings.
- `n9 telemetry off` in a terminal. `n9 telemetry` shows the current state.
- `DO_NOT_TRACK=1`, `OTEL_SDK_DISABLED=true`, `N9CODE_OTEL_SDK_DISABLED=1` or
  `N9CODE_TELEMETRY_ENABLED=false` in the server's environment. N9 then does not show the notice
  either, and Settings hides **Share usage data** for that server. Older servers that do not report
  this capability keep the switch visible so you can still turn it off. CI runs are off by default.
- A [managed policy](./managed-policy.md#other-capabilities) with `telemetry: false`.

The desktop app, the `n9` command and the web app share one switch per N9 data directory. Turning it
off drops whatever is waiting to be sent, and it stays off after a restart. If several N9 processes
use the same data directory, the others stop at their next batch.

If you turned **Share usage data** off in a version where it was off by default, N9 could not tell
that apart from never having touched it. The notice asks everyone once.

## What is sent

| Field                                 | Values                                                                                                                                                                                                                        |
| ------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `service.version`                     | N9's version, three numbers                                                                                                                                                                                                   |
| `n9.channel`                          | `stable`, `nightly`, `preview`, `dev` or `other`                                                                                                                                                                              |
| `os.type`                             | `macos`, `windows`, `linux` or `other`                                                                                                                                                                                        |
| `n9.feature`                          | What was used, from a fixed list: `chat`, `boot`, `tool`, `delegated_task`, `guest_share`, `project`, `provider`, `pull_request`, `queue`, `repository`, `run`, `scheduled_task`, `terminal`, `thread`, `worktree` or `other` |
| `n9.outcome`                          | `success`, `failure`, `interrupted` or `other`                                                                                                                                                                                |
| `n9.error_code`                       | The kind of a failure, from a fixed list such as `rate_limited` or `network_error`                                                                                                                                            |
| `n9.duration_ms`, `n9.first_token_ms` | How long a chat or tool call took, and how long until the first output                                                                                                                                                        |
| `n9.request_id`                       | The gateway's own id for a failed request, so its log line can be found                                                                                                                                                       |

Chats are reported only when they run on your Berserk account. The list is
`apps/server/src/telemetry/telemetryFields.ts`; nothing outside it can be sent.

## What is never sent

Prompts, replies, code, file contents or paths, repository or project names, branch names, commands,
environment variables, user or computer names, email addresses, API keys, model names, and the text
of error messages. Crash reports, agent feedback and connection traces are not uploaded.

## Where it goes

Only to the address of the enabled Berserk account in Settings → Providers, at `/v1/logs`. Without a
Berserk key, or on another gateway, nothing is sent. A batch goes out every two minutes while there
is something to send. A batch that cannot be sent is dropped rather than retried, and at most 200
events are held.

Like any network request, it reaches the gateway from your IP address. The address is not written into
the usage data.

## How long it is kept

The gateway deletes usage data on its own when its time is up:

- Records linked to your account (daily activity, kinds of failure and request ids): 30 days.
- Hourly totals without an account: 90 days.

There is no separate way to delete it earlier. Only the gateway's administrators can see it.

## Your own OpenTelemetry collector

N9 can also export its full traces, metrics and logs to a collector you run, through
`OTEL_EXPORTER_OTLP_ENDPOINT` or the observability settings. That is off unless you configure it.
Those records do contain paths, commands and host names, so N9 never sends them to Berserk, even
when the endpoint points there.

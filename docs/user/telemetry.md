# Data and telemetry

N9 sends no usage data unless you turn it on. Usage data is off by default on every install.

## Share usage data

Turn on **Share usage data** in Settings to send anonymous usage events that help improve N9. The
switch belongs to the environment you have selected, so each machine running N9 has its own. Turning it off stops sending
right away and discards any events that were still waiting to be sent.

When it is on, N9 sends:

- Which features and providers you use, and whether provider requests completed.
- Counts such as how many projects and threads exist when the server starts.
- The app version, release channel, operating system and CPU architecture, and whether N9 runs as
  the desktop app or the `n9` CLI.
- A random install id kept in N9's state directory, so events from one install can be counted
  together. It is not derived from any account.

N9 never sends prompts, agent output, code, file contents, file paths, repository or project names,
or anything you type.

## Where it goes

Events go to the analytics project of whoever built your copy of N9, configured when the app is
built. A build made without an analytics project sends nothing, even with the setting on.

Settings hides the switch for a server that cannot send: one built without an analytics project, or
one with `DO_NOT_TRACK=1` or `N9CODE_TELEMETRY_ENABLED=false` in its environment. An older server
that does not report this always shows the switch.

## Turning it off for everyone

These always win over the setting:

- `DO_NOT_TRACK=1` in the server's environment.
- `N9CODE_TELEMETRY_ENABLED=false` in the server's environment.
- A [managed policy](./managed-policy.md#other-capabilities) with `telemetry: false`. Settings then
  shows the switch disabled.

## What is never sent

Crash reports, connection traces, agent feedback, and OTLP traces, metrics, and logs are not
uploaded. Logs and span files are written locally so you can debug your own runs: **Settings →
Maintenance → Diagnostics** shows them for the selected environment, and nothing there uploads
anything.

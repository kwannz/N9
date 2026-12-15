# Data and telemetry

This is a personal build with no telemetry. Nothing is collected and nothing leaves the machine:

- No product usage events are queued, buffered, or sent.
- No crash reports, connection traces, or agent feedback are uploaded.
- No OTLP export: traces, metrics, and logs stay in the local files under the server's state
  directory.
- No update checks, release lookups, or N9-hosted relay connections.

The only outbound connections are the ones you start: your coding agents' provider APIs and any
Git remotes you use.

## Local diagnostics

Logs and span files are still written locally so you can debug your own runs. **Settings →
Maintenance → Diagnostics** shows them for the selected environment. Nothing there uploads
anything.

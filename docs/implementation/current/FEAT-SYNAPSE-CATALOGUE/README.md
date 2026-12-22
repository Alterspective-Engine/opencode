# Synapse model refresh

[Issue #340](https://github.com/Alterspective-Engine/opencode/issues/340)

OpenCodeAlt reads the Synapse model list on startup and periodically while the provider is running. Opening another picker on the same provider uses the shared list. A new eligible chat model appears without restarting. Selecting it remains a user decision. The background check never rewrites a session pin.

A successful snapshot with zero eligible models removes the previous dynamic choices immediately. This includes a local-only profile receiving only cloud choices. Built-in choices remain. A session that selected a withdrawn ID shows the unavailable ID and keeps its selection until you change it or the model returns. Malformed snapshots and transport failures keep the last good list for this connection and trigger backoff.

The normal refresh interval is five minutes. Set `OPENCODE_SYNAPSE_CATALOG_INTERVAL_SECONDS` before starting the server to change it. Values from 30 to 3600 seconds are supported. Zero disables polling while keeping the startup read. After a failed read the interval doubles up to one hour. A successful read restores the normal interval.

If the provider shows **catalogue offline**, the last available list can be stale. When it shows **sign in to refresh**, reconnect the provider. A credential switch clears the previous account’s model list. An offline list supplies no upgrade approvals.

This increment parses the optional successor metadata and tests consent, expiry, withdrawal and reversal in isolation. Manual refresh and persistent per-session upgrade controls are still tracked in #340. A family name from discovery cannot be used as a model ID until the gateway accepts it.

Each poll reads the active credential again. Renewing a device sign-in updates chat and discovery together. Each running provider holds its last good list in memory. An offline restart uses the configured and built-in choices. Switching accounts, renewing the token or closing the provider invalidates the list and outstanding reads. Zero disables the timer only. Startup discovery still runs.

Run `bun run test:fast` in the repository root for mapped tests. In a browser, leave a model search open, introduce a second chat model at the test endpoint and verify it appears. Return HTTP 401 on the next read. The provider should ask for sign-in while the previously visible model stays in the picker.

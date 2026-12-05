# Paseo A2A

Paseo A2A is a Paseo plugin that exposes its configured agent provider through A2A 1.0. The plugin serves the Agent Card, JSON-RPC, HTTP+JSON, and SSE directly from its backend process. Paseo owns the agent sessions and shows them in the app.

![Paseo A2A settings showing the connection status, listener configuration, agent defaults, and device tokens](assets/settings.png)

## Install

Use Node 22.13+ and Paseo 0.19.1+ on the daemon host. Enable plugins in Paseo, then install this repository from a local checkout or an authenticated Git source.

```sh
paseo plugin install /absolute/path/to/paseo-a2a
paseo plugin ls paseo-a2a
```

Open **Settings → Plugins → Paseo A2A → Settings** in a compatible Paseo client connected to that daemon. Set the listening port, client access URL, workspace, provider, model, and permission mode. Changes to agent defaults apply to new sessions.

The listener defaults to `0.0.0.0:18765`. Enter the origin reachable by clients in **Client access URL**, including the mapped port when applicable. Find the Agent Card at `/.well-known/agent-card.json`. Generate an individual token for each client in the settings page and send it as `Authorization: Bearer <token>`. The plugin displays a token only at issuance and stores its SHA-256 digest. Rotation or revocation takes effect on the next request.

The settings and SQLite state live at `$PASEO_HOME/paseo-a2a/state.db`, using `~/.paseo` when `PASEO_HOME` is unset. Set `PASEO_A2A_DB` to override the database path. The plugin connects to `ws://127.0.0.1:6767/ws` via the Paseo SDK. Set `PASEO_A2A_PASEO_URL` and `PASEO_A2A_PASSWORD_FILE` in the daemon environment when using a different listen address or password file. The default password path is `~/.config/paseo/daemon-password`.

Paseo daemon access grants access to plugin settings and device-token management. Keep the daemon access limited to administrators of this plugin. The A2A listener uses plain HTTP. Any authenticated device can submit tasks under the configured provider's mode, so use the listener on a network suitable for that access.

## Migrate from a2a-serve

Run the migration against a copy of the old database or after draining the old service. Supply the member devices whose credentials should carry over.

```sh
npm ci
npm run migrate -- /absolute/path/to/old/server.db device-name
```

The migration copies device-token digests and context mappings. Existing Paseo agents are reused, and older Codex threads import into Paseo on the first follow-up. Historical A2A task records remain available in the old database. After testing on a temporary port, release the production port, configure the plugin, and map the network entry directly to the plugin's port.

## Develop

```sh
npm ci
npm run typecheck
npm test
```

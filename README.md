# Paseo A2A

Paseo A2A is a Paseo plugin that exposes its configured agent provider through A2A 1.0. The plugin serves the Agent Card, JSON-RPC, HTTP+JSON, and SSE directly from its backend process. Paseo owns the agent sessions and shows them in the app.

![Paseo A2A 0.1.1 settings showing the disabled listener, loopback binding, TLS options, and default agent permissions](assets/settings.png)

## Install

Use Node 22.13+ and Paseo 0.19.1+ on the daemon host. Enable plugins in Paseo, then install this repository from a local checkout or an authenticated Git source.

```sh
paseo plugin install /absolute/path/to/paseo-a2a
paseo plugin ls paseo-a2a
```

Open **Settings → Plugins → Paseo A2A → Settings** in a compatible Paseo client connected to that daemon. Choose a workspace, provider, model, and permission mode, then turn on **Enable listener** and save. The listener starts disabled. With an empty **Client access URL**, enabling it serves HTTP on `127.0.0.1:18765` by default.

Codex uses **Default Permissions** (`auto`) with Codex's approval flow. Select **Full Access** in **Permissions** if you intend to run with that mode. A2A applies the selected mode to turns for the configured provider, including follow-ups. Existing sessions on a different provider use a restricted mode from that provider's catalog when available.

Find the Agent Card at `/.well-known/agent-card.json`. Generate an individual token for each client in the settings page and send it as `Authorization: Bearer <token>`. The plugin displays a token only at issuance and stores its SHA-256 digest. Rotation or revocation takes effect on the next request.

The settings and SQLite state live at `$PASEO_HOME/paseo-a2a/state.db`, using `~/.paseo` when `PASEO_HOME` is unset. Set `PASEO_A2A_DB` to override the database path. The plugin connects to `ws://127.0.0.1:6767/ws` via the Paseo SDK. Set `PASEO_A2A_PASEO_URL` and `PASEO_A2A_PASSWORD_FILE` in the daemon environment when using a different listen address or password file. The default password path is `~/.config/paseo/daemon-password`.

Paseo daemon access grants access to plugin settings and device-token management. Any authenticated A2A device can submit tasks under the configured permission mode.

## Remote access over TLS

In the plugin's **Listener** settings, select **Bind address** `0.0.0.0` to listen on all IPv4 interfaces. The default `127.0.0.1` accepts connections on the Paseo host.

- Set **Client access URL** to the HTTPS origin reachable by your clients, such as `https://a2a.example.com:18765`. The Agent Card advertises this origin.
- Under **TLS PEM**, use **Upload PEM** in Paseo Web to select a file containing the server certificate, any intermediates, and one matching unencrypted private key. **Generate PEM** creates a self-signed certificate valid for one year for the hostname or IP in **Client access URL**. Generation requires OpenSSL on the Paseo host.
- Enable the listener and save. Use **Download certificate** in Paseo Web to export the public certificate chain currently loaded by the listener, or the saved certificate chain while the listener is stopped. Use this file to configure clients that need to trust a self-signed certificate.

Previously saved certificate and key paths remain usable. Uploading or generating a PEM replaces the saved paths with a credential managed by the plugin.

After upgrading from a version with an enabled-by-default listener, review **Client access URL** and **Permissions**, then enable and save the listener again. The upgrade resets the saved listener to disabled and clears the old access URL. It also resets Codex to **Default Permissions** and requires a permission selection for other providers.

## Migrate from a2a-serve

Run the migration against a copy of the old database or after draining the old service. Supply the member devices whose credentials should carry over.

```sh
npm ci
npm run migrate -- /absolute/path/to/old/server.db device-name
```

The migration copies device-token digests and context mappings. Existing Paseo agents are reused, and older Codex threads import into Paseo on the first follow-up. Historical A2A task records remain available in the old database. After testing on a temporary port, release the production port and configure the plugin using the TLS settings above for remote clients.

## Develop

```sh
npm ci
npm run typecheck
npm test
```

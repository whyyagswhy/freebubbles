# Connect an MCP client

Model Context Protocol (MCP) lets an assistant call freebubbles tools. Start with a [read-only demo on this computer](#local-terminal-client). For [ChatGPT or Claude](#connect-to-live-messages-over-https), you'll also need a secure connection to the computer running freebubbles. No assistant is required for [messaging in Terminal](../README.md#connect-on-linux). This guide is for the person who runs the server. For a short overview, read [Connect an assistant](../README.md#connect-an-assistant).

## Local terminal client

These examples use only made-up messages, even after sign-in. To use a [local archive](usage.md), replace `--mode demo` with `--mode offline` in every command. For live messages, finish [Linux setup](../README.md#connect-on-linux) and replace `--mode demo` with `--mode live`. A reader can see real chats and contacts. `--allow-write` lets a writer queue proposals, not approve them.

Keep the local server on the same machine as your client. Starting it creates a private access token. In the first terminal, run:

```sh
freebubbles --mode demo serve --port 7331
```

Leave that window open. In a second terminal under the same account, run:

```sh
freebubbles --mode demo probe --port 7331
freebubbles --mode demo probe --modern --port 7331
freebubbles --mode demo client-config --port 7331
```

Expect `http://127.0.0.1:7331/mcp`, the tool names and `live: false` for the demo. Check for `live: true` only if you chose live mode. The SDK probe calls `get_status` over 2025-11-25 by default and 2026-07-28 with `--modern`. A plain request without authorization gets HTTP 401. `probe` uses a local token, not OAuth.

`probe` opens the selected store but never creates a token. `no_token` means there is no local token for the selected mode and scope. Check the account and `FREEBUBBLES_HOME` before starting `serve`. `probe_unauthorized` means the server rejected an existing token. Check for a different mode, a rotated token or mismatched `--allow-write`. For `probe_unreachable`, check the server and port. Choose a free port rather than stopping someone else's service. Use Ctrl+C to stop your foreground server.

If your client accepts `mcpServers` JSON with HTTP headers, save a new private config file:

```sh
umask 077
freebubbles --mode demo client-config --output "$HOME/freebubbles-client.json"
```

Use the file locally in a client that supports this format. Never paste it into chat. It contains a reusable bearer token. The command refuses to overwrite files. Other clients need their own secret store and a `Bearer` authorization header. Tokens are in the selected mode directory as `read.token` and, when enabled, `write.token`. To rotate them, stop the service, move those files to private storage and regenerate the client config. Restart and verify with `probe`.

For practice only, add `--allow-write` to the demo `serve`, `probe` and `client-config` commands. A reader cannot propose actions. A writer can request review, never grant it. Keep the agent on the MCP side. Do not give an untrusted agent shell access to the owner's account.

In demo and live modes, `get_request` shows the state and expiry of a known request ID. It never returns a draft or its destination, even to a writer. To inspect the full proposal in a private terminal, use the mode that created it: `freebubbles --mode demo request --request-id ID` or `freebubbles --mode live request --request-id ID`.

For repeated reads, use the tools on the running MCP server rather than starting a CLI process for each page.

## Connect to live messages over HTTPS

**A reader can copy your entire history and contacts.** Use the [synthetic demo](#temporary-remote-test) first. Get permission for the hostname, proxy, client, data, and scope. Never put a tunnel in front of the local bearer server.

### Choose who can reach the server

| Client | Route | What you need |
| --- | --- | --- |
| Claude Code or another client on your own network | [Tailscale Serve](https://tailscale.com/docs/features/tailscale-serve) | Private tailnet access, MagicDNS, and HTTPS. Use `tailscale serve http://127.0.0.1:7332`. |
| ChatGPT or a Claude remote connector | [Tailscale Funnel](https://tailscale.com/docs/features/tailscale-funnel) | A public `*.ts.net` hostname, HTTPS, MagicDNS, and permission to enable Funnel. Use `tailscale funnel http://127.0.0.1:7332`. |
| Cloud clients with your own domain | [Named Cloudflare Tunnel](https://developers.cloudflare.com/tunnel/get-started/) | A Cloudflare account and a domain on Cloudflare. Route a dedicated hostname to `http://127.0.0.1:7332`. Cloudflare terminates HTTPS and can see the traffic. |

`freebubbles tunnel` checks for both programs and prints instructions. It never runs them. Check existing routes first. Enabling Funnel can change tailnet policy and make a private service public. Do not reuse another service's port or hostname. Use public HTTPS port 443 for Claude. Claude Desktop's **remote** connectors run through Anthropic's cloud, even if your laptop is on the tailnet.

### Start the listener before connecting the proxy

1. Set `origin` to the exact HTTPS origin you control, with no path or trailing slash. Use the full MagicDNS name for Tailscale. Preview the client settings and start the read-only server:

   ```sh
   origin=https://messages.example.com
   freebubbles --mode live client-config --origin "$origin"
   freebubbles --mode live serve --port 7332 --origin "$origin"
   ```

   The server still binds only to `127.0.0.1`. Both `--mode live` and `--origin` are deliberate. An old archive command must not silently switch to live data after setup.
2. In another terminal, set the same `origin` and run `freebubbles --mode live doctor --origin "$origin" --port 7332`. Expect `remote.state: challenge_ok`. This checks the local OAuth challenge, not the tunnel. Keep doctor output private.
3. Start the chosen proxy only after approval. Route the **whole hostname**, including discovery and OAuth paths. Preserve `Host`. Require HTTPS at the proxy. Disable caching and logging of headers, bodies, and query strings. Do not put another login page in front of discovery.
4. From a client that should have access, verify `/mcp` returns HTTP 401 with `WWW-Authenticate`. Check `resource` equals `$origin/mcp` and `issuer` equals `$origin`:

   ```sh
   curl -si "$origin/mcp"
   curl -fsS "$origin/.well-known/oauth-protected-resource/mcp"
   curl -fsS "$origin/.well-known/oauth-authorization-server"
   ```

   Stop if you see a proxy login, a different host, or an unauthenticated tool response. The server rejects a mismatched `Host` or browser `Origin`. It ignores forwarded host and protocol claims.

### Link a client with OAuth

Use the full URL ending in `/mcp`. Request `messages:read`. Dynamic client registration (DCR) is the default with `--origin`.

- **[ChatGPT on the web](https://developers.openai.com/api/docs/guides/custom-mcp-server):** In Plugins, select **+**, then **Add custom MCP server**. Choose **OAuth** and DCR. For ChatGPT alone, you can instead start `serve` with `--chatgpt` and choose **Client ID Metadata Document** (CIMD). Check the [stable callback](https://developers.openai.com/plugins/build/auth) `https://chatgpt.com/connector_platform_oauth_redirect`. Review the warning, create the plugin, and install it. ChatGPT does not accept custom API keys here.
- **[Claude web or Desktop](https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp):** In Connectors, choose **Add**, **Custom**, then **Web**. Select **OAuth** and **Automatic registration (DCR)**. Check `https://claude.ai/api/mcp/auth_callback`. For a predefined public client instead, start `serve` with `--callback https://claude.ai/api/mcp/auth_callback` and select **Your own OAuth client**. Use client ID `freebubbles` with no secret.
- **[Claude Code](https://code.claude.com/docs/en/mcp):** Run `claude mcp add --transport http freebubbles "$origin/mcp"`, then connect with `/mcp`. Use DCR for a browser callback on `http://localhost:PORT/callback` or `http://127.0.0.1:PORT/callback`. Only approve a loopback callback for a client you started on that computer.

When the browser asks for review, leave it open. In your own interactive terminal on the Linux host, use the same account, `FREEBUBBLES_HOME`, and `origin` as `serve`:

```sh
freebubbles review --mode live --origin "$origin"
```

Compare the client ID, exact callback, origin, data, and permissions. Registration does not prove the client's identity. Enter the browser request ID only at the hidden prompt. Choose **Continue after terminal approval** in that browser within five minutes. Verify `get_status` reports `live: true` and `writable: false`. Adding `--status` or `--json` to `review` never approves anything. Live review needs no second `setup`.

For proposals, restart with `--allow-write` and reconnect requesting both `messages:read` and `messages:write`. Each text still needs [separate local approval](live.md) within five minutes. An MCP client cannot approve a send. Reuse the same `request_id` and exact payload for retries.

### Use a key instead of browser review

Use this only in clients that can store headers securely. A key bypasses OAuth review and remains valid until rotated. Do not share a key with a workspace unless everyone there should have the same access.

1. Add `--api-key` to the `serve` command. OAuth stays available.
2. Write a new private client file. The command never prints the secret:

   ```sh
   freebubbles --mode live client-config --origin "$origin" --api-key --output "$HOME/freebubbles-remote.json"
   ```

3. Use the file with a compatible client. For a secret store, configure **one** header: `Authorization: Bearer <key>` or `X-API-Key: <key>`. In Claude's API key settings, **Authorization: Bearer** adds the prefix for you. Do not use a URL parameter, command-line secret, or chat. Add `--allow-write` to both commands only for a proposal key.
4. To disable keys, restart without `--api-key`. To rotate one, stop the server, move the indicated `key_file` and old configs to private storage, and generate a new file. Restart and replace the client secret. OAuth revocation does not revoke keys. Local tokens never work remotely.

Disable the proxy route **before** stopping or repurposing the listener. [Revoke OAuth grants](#restart-revoke-and-recover) with `--mode live`. A stop or restart alone is not revocation.

### Do I need a relay or an identity provider?

No. Your server stores grants and checks credentials. Tailscale supplies a hostname, or you can use a domain you already own with Cloudflare. No Worker, shared relay, Clerk, WorkOS, or Google sign-in is required. Email or Google sign-in alone would not decide who owns the message store.

Apple traffic stays between the local engine and Apple. Tool calls still send arguments, including searches and proposed texts. Results can contain messages, addresses, and contacts twice, as JSON text and structured content. In a synthetic test, 20 messages of 80 ASCII characters each produced a 14,223-byte response body before HTTP headers and TLS. Use small pages. Reading does not send messages.

## Prepare owner review

These setup steps apply **only to demo and offline**. For live messages, use [live review](#link-a-client-with-oauth).

The setup agent runs these steps as the service owner. Keep `HOME` stable. Set `FREEBUBBLES_HOME` to the service data directory, not the source folder. The owner does not need to export it again. `setup` writes a standalone, dependency-free Node reviewer and a mode-specific locator under `~/.local/share/freebubbles`. It does not start the service, create credentials or grant access. Use a private home directory.

For an approved temporary demo, set `origin` to the exact HTTPS origin. Set `deadline` to the original absolute review cutoff, including its time zone. Do not extend it for retries.

```sh
freebubbles setup --mode demo --origin "$origin" --until "$deadline" --json
freebubbles review --mode demo --status --json
```

For an approved permanent archive, use `--mode offline` with its own origin and omit `--until`. The same setup is safe to repeat. A different active setup is not overwritten. The optional deadline stops owner review only. It does not stop a public service, revoke a grant or replace an independent cleanup timer.

- `review_conflict`: the installed `~/.local/share/freebubbles/review.mjs` differs from `src/review.mjs`. Stop and have the owner verify both files and their provenance. The reviewer is shared by both modes. When neither has a pending review or active session and the owner approves the upgrade, have them move **only** the old reviewer to a private backup outside that directory. Rerun the original setup from trusted source. Check status for each configured mode. Do not change permissions to bypass a refusal.
- `setup_conflict`: verify the original account, mode, origin, data directory and deadline. Reuse the exact active settings or wait until the temporary setup expires. To retire a permanent setup, the owner must first end the old service, address its grants and confirm no pending reviews. Only then may the owner move that mode's `review-demo.json` or `review-offline.json` to a private backup and authorize a new setup. Do not move the store, reset the deadline or switch modes to work around a conflict.

The agent checks status. Only the owner runs interactive review, in a separate terminal on the service host:

```sh
node ~/.local/share/freebubbles/review.mjs --mode demo
```

The command is independent of the service's temporary directory. For a private archive, change the mode to `offline`. The owner compares the exact origin, resource, client, callback, data and permissions with the browser. Type the request ID only in the hidden terminal prompt. Multiple requests require selection before confirmation. Press Enter to cancel. Never share the ID with an agent or type it into a shell command.

### Recover a delayed connection

| Status | Next action |
| --- | --- |
| `not_configured` or `wrong_mode` | Verify the service account and the mode printed in the browser. Have the agent check that mode's setup. |
| `wrong_service` | Compare the exact public origin and active data directory. Do not approve a different client. |
| `no_request` | Start the client connection. Leave the review page open. Check status again. |
| `pending` | Review the request in the owner terminal. Neither `--status` nor `--json` can approve it. |
| `expired` or `expired_or_changed` | Start a fresh connection in the client. Reloading the same browser page cannot extend the original five minutes. |
| `service_absent` or `window_closed` | Verify the service and original deadline. A closed demo needs a new approved window. Never reuse its old link. |
| `approved` | Choose **Continue after terminal approval** in the original browser. Verify the connection by calling `get_status` there. |

## Temporary remote test

Before a ChatGPT test, confirm that the signed-in owner can see **Add custom MCP server** in [Plugins](https://chatgpt.com/plugins). Leave trust unchecked. Confirm authorization for the hostname, selected data, signing keys, tokens, scope and time limit. Use only a fresh, isolated, read-only demo for a temporary public test.

Arm an independent shutdown and cleanup deadline before exposure. Keep the original absolute cutoff across retries. A running proxy is not proof of public DNS or HTTPS readiness. Check both from outside the host, then verify the 401 challenge, issuer, audience and metadata described below. Do not create a consent request as a health check. The owner alone accepts trust and starts the connection. Check `get_status` in the actual client. Stop the route by the cutoff even on failure. Have the owner revoke test access and verify shutdown and cleanup.

## Remote HTTPS with a named Cloudflare Tunnel

**External step, not part of local setup.** A remote client, its model provider and intermediaries can receive private content. Read access covers the entire selected store. Start with demo data. Obtain explicit permission before creating credentials or a public route. The steps below are deployment guidance, not a claim of a live ChatGPT tool call.

1. Check the [OpenAI connection guide](https://developers.openai.com/plugins/deploy/connect-chatgpt/) and [OAuth settings](https://developers.openai.com/plugins/build/auth) on your own device. For ChatGPT choose Client ID Metadata Document (CIMD) registration. This server uses the stable ChatGPT callback, issuer identification and a public client with PKCE S256. It does not use a client password.
2. Use a dedicated hostname for your named tunnel. Set `origin` to its HTTPS origin without a path or trailing slash. Preview the configuration. Compare the exact metadata document URL and redirect with your client settings. They must be `https://chatgpt.com/oauth/client.json` and `https://chatgpt.com/connector_platform_oauth_redirect`. If they differ, stop. Start the OAuth service on a separate local port. Do not route a tunnel to a local bearer service.

```sh
freebubbles --mode demo client-config --origin "$origin" --chatgpt
freebubbles --mode demo serve --port 7332 --origin "$origin" --chatgpt
```

3. After approval, configure the [named tunnel](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/do-more-with-tunnels/local-management/configuration-file/) to route the whole hostname to `http://127.0.0.1:7332`. Preserve the public [Host header](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/configure-tunnels/origin-parameters/#httphostheader). Leave other hostnames unrouted. Require HTTPS, disable caching, limit request rates and avoid logging request bodies, authorization headers or query strings. Do not add a second interactive login in front of MCP discovery.
4. Check access from outside the host. Expect 401 with `WWW-Authenticate` for `/mcp`. At `/.well-known/oauth-protected-resource/mcp`, verify the resource is the exact public URL ending in `/mcp`. At `/.well-known/oauth-authorization-server`, verify the issuer matches `origin` and the provider advertises `S256`.

5. Check for `client_id_metadata_document_supported: true`, a refresh grant and a revocation endpoint. [Prepare owner review](#prepare-owner-review). Add the verified MCP URL to ChatGPT with OAuth and CIMD. Request `messages:read`. The owner reviews the risk warning and starts the connection in their browser. Follow the review page in a private terminal. Finish within five minutes or before the service cutoff, whichever comes first.
6. List tools and call `get_status`. Expect demo mode and `live: false`. For practice writes only, restart with `--allow-write`, relink with both `messages:read` and `messages:write`, then use a `propose_*` tool. Each proposal still needs [a separate owner decision](usage.md#review-a-simulated-action).

To use an archive after a separate privacy decision, replace `--mode demo` with `--mode offline` and omit `--allow-write`. Use the offline mode in the terminal as well. Disable the public route before stopping the server or changing modes.

## Proxies without server-sent events

The normal server can return server-sent events (SSE), including for a 2025-11-25 client that only asks for a tool list. A [Cloudflare Quick Tunnel](https://developers.cloudflare.com/tunnel/get-started/quick-tunnels/) cannot relay SSE. For an explicitly approved **synthetic, read-only ChatGPT demo only**, select the JSON transport:

```sh
freebubbles --mode demo serve --port 7332 --origin "$origin" --chatgpt --json-only
```

This command listens on loopback. It does not start a tunnel or schedule cleanup. Use a new private `FREEBUBBLES_HOME` for the service and its `setup` command only. Set `origin` to the exact authorized HTTPS origin without a trailing slash. Preserve that Host at the proxy. The service rejects other hosts, and rejects this mode with archives, local bearer auth, other OAuth clients or `--allow-write`.

Expect `json_only: true` and `write: false`. The SDK warns about dropped mid-call notifications. The server rejects subscriptions and standalone streams in this mode. Standard discovery, tool lists, calls and tool errors use JSON. Notifications can return an empty 202. `--json` formats terminal output and does not change MCP transport.

Do not expose the service without a separate permission and independent cutoff. For a process-lifetime hostname, bind a private target that rejects all traffic until the proxy reports its hostname. Use only the hostname reported by the trusted process, never an incoming header. Verify the OAuth metadata and 401 challenge before linking. A new hostname needs a new link. At teardown, stop the route and service, revoke the test grant and remove the isolated test state. Do not change any shared tunnel configuration.

## Other OAuth clients

Use a predefined public client ID of `freebubbles`, authentication method `none`, PKCE S256 and the exact resource URL ending in `/mcp`. Set `callback` to the client's exact HTTPS redirect. Replace `--chatgpt` with `--callback "$callback"` on both `serve` and `client-config`. This configuration does not advertise CIMD or DCR. Without either flag, DCR accepts only the [listed callbacks](#link-a-client-with-oauth), one per registration.

## Restart, revoke and recover

Authorization covers automatic renewal for **up to 30 days**. Access tokens last at most one hour. The client must retain the latest refresh token. Each refresh replaces the previous one. Reuse of a consumed refresh token invalidates the grant. After expiry or revocation, authorize a new connection.

Restart with the same Linux account, data directory, mode, origin, client, callback and write setting. The client can use its existing grant without another browser visit. If you change any of these settings, treat it as a different connection. Revoke old grants before switching. Restarting alone **does not revoke access**.

List active grants in the selected mode. Set `grant_id` to the displayed ID. Run `revoke` yourself over interactive SSH. Review the details and type the ID again. Verify that the grant disappears and the client loses access.

```sh
freebubbles --mode demo grants
freebubbles --mode demo revoke "$grant_id"
freebubbles --mode demo grants
```

Clients can also use the provider's advertised revocation endpoint. All tokens for the revoked grant stop working. Other grants and local bearer tokens are separate. Protect the whole mode directory and any backups: SQLite contains signing keys and OAuth state alongside the messages. Restoring an old backup can restore a revoked grant. Keep the service private until you review and revoke old grants. This is a single-owner service, not a shared identity provider.

HTTP 403 can indicate a mismatched Host or browser Origin. Only the exact configured origin is accepted when an Origin header is present. Use a server-side MCP client, not cross-site browser JavaScript. If consent expires, restart the client authorization flow. If discovery fails, inspect the callback and public hostname first. Keep authorization enabled.

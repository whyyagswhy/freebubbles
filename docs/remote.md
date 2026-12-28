# Remote access for Claude, ChatGPT and Capy

An agent on the same machine does not need this. Use `freebubbles connect` there.

## Turn it on

```sh
freebubbles remote on
```

This gives your Linux machine a free public HTTPS address through [Tailscale Funnel](https://tailscale.com/docs/features/tailscale-funnel). Install Tailscale and sign in on this machine first. The command prints the address, a pairing code, a link for Claude and the clicks for ChatGPT.

Other addresses:

- `freebubbles remote on --host imessage.example.com` uses your own domain on Cloudflare. The first time, it gives you a link to sign in and pick the domain. Use one level under the domain, because Cloudflare's free certificate does not cover `a.b.example.com`.
- `freebubbles remote on --via cloudflare` is a trial without an account. It works until you press Ctrl+C, and the address changes each time.
- `freebubbles remote on --via https://imessage.example.com` uses your own HTTPS proxy. Forward the whole hostname to port 7332 and keep the Host header.

It comes back by itself after a restart of the machine. If it would stop when you log out, the command prints one line to run once.

## Add it to Claude

1. Open the Claude link that `freebubbles remote on` prints. The address is already filled in.
2. Choose **Continue**, **Add**, then **Connect**.
3. Type the pairing code and choose what Claude may do: read, ask or send.

The connector also offers the freebubbles skill. Claude loads it when it helps, and may ask you first. Nothing needs to be installed.

Claude Duet uses the same connector. The Free plan allows one custom connector and has no Duet. On Team and Enterprise, an owner first adds it under **Organization settings**, **Connectors**, **Add**, **Custom**, **Web**. Then each person chooses **Connect**.

## Add it to ChatGPT

1. Open [chatgpt.com/plugins](https://chatgpt.com/plugins) and choose **Add**, **Add custom MCP server**.
2. Name it, paste the address and choose OAuth.
3. Tick **I understand and want to continue**, choose **Create as a plugin**, then connect.
4. Type the pairing code and choose what ChatGPT may do: read, ask or send.
5. In a new chat, type `@` and pick it.

[OpenAI's help page](https://help.openai.com/en/articles/12584461) lists Business, Enterprise and Edu. On Business, only admins and owners can add it. The page is not clear about Plus and Pro.

## Add it to Capy

Capy needs freebubbles 0.6.5 or later. Release 0.6.4 shows "Not connected" before it asks for a code. [Update](install.md#other-install-methods) first. After an npm, Homebrew or archive update, also run `freebubbles update`, because it restarts the background service.

1. In [Settings, MCP & plugins](https://capy.ai/settings/mcp), add an MCP server and paste the address. Choose **Only you** as the owner, so that it works only in your threads. If someone else writes in one of those threads, Capy can still read your chats for them. The `ask` choice below holds back sending, not reading.
2. Keep **Streamable HTTP** and **Sign in**, then choose **Connect**.
3. Type the pairing code and choose what Capy may do: read, ask or send.

## Add it to another app

Release 0.6.4 accepts only the last row of this table. For the others, update as for Capy above.

1. Add the address as a remote MCP server in the app. Choose OAuth or sign in.
2. If the page that opens says that freebubbles does not know the app, run the `freebubbles remote approve NUMBER` that it shows, yourself, in a terminal on the Linux machine. Check the address, then answer y. You get a code for this app only. Some apps must connect again before the page asks for it.
3. Type the code and choose what the app may do.

freebubbles knows these apps, so they need no approval:

| App | freebubbles accepts it when the sign-in returns to |
| --- | --- |
| Antigravity | `antigravity.google` or `antigravity.google.com` |
| Grok Bot, Grok Build (was Cursor) | `www.cursor.com`, or this computer |
| Grok | `grok.com` or `console.x.ai` |
| VS Code | This computer. Sign-in through `vscode.dev` needs your approval |
| Copilot CLI, OpenCode, Zed, goose | This computer |
| Claude Code, Codex, and apps that register themselves and sign in on this computer, such as Gemini CLI | This computer |

These follow what each app publishes. They are tested with invented chats, not with a live account of each app. The sign-in page shows where you return to. Grok Bot and Grok Build share one identity, so freebubbles cannot tell them apart.

An app that is not in the table must use an HTTPS address or this computer for the way back, authorization code sign-in with PKCE (S256), and either register itself or have its own metadata address. freebubbles does not open an unknown metadata address. It shows the address to you instead. Apps that return through their own link type, such as `cursor://`, cannot sign in that way. If an app only takes a header, [use an API key](#use-an-api-key).

## The pairing code

A code connects one app and lasts 10 minutes. For another app, or if the code ran out, run `freebubbles remote on` again. An agent may run it for you, but its code allows at most what agents on that machine may do.

With `ask`, each text or file waits until you run `freebubbles approve` on the Linux machine.

## See, pause and remove access

```sh
freebubbles remote status
freebubbles remote pause claude
freebubbles remote resume claude
freebubbles remote remove claude
freebubbles remote off
```

`status` shows whether the address works, what to do if it does not, and every app and key with its name. Pause and remove work at once. `off` closes the address and keeps the apps and keys for the next `remote on`. An agent can pause, remove and turn off. Only you can resume.

## Use an API key

For an app that sends headers instead of signing in, run this yourself in a terminal:

```sh
freebubbles remote key
freebubbles remote key laptop --access read --expires 30d
```

The name, access and expiry are optional. Without them the key is named `key`, may ask to send, and lasts until you remove it. The key is shown once. Send it to the same address as `Authorization: Bearer KEY` or `X-API-Key: KEY`, not both. `pause`, `resume` and `remove` work on keys too. To replace a key, remove it and make a new one. ChatGPT has no field for a key.

Claude Code on another machine can sign in: run `claude mcp add --transport http freebubbles ADDRESS`, then `/mcp`.

## Photos and files

Ask "what is in the photo Sam sent?" and the app gets a smaller copy of the photo. Other files show only a name and size.

To look at a photo or keep the original, ask "show me the photo Sam sent" or "save the lease from Sam". A card shows a preview of a photo, or the name of another file. Press **Save original** or **Save file**, and the app opens its own save or download window. You get exactly the file that was sent, so an iPhone photo can be HEIC. A missing name becomes `file` with the ending of its type, and a very long one is cut.

- The app must show cards ([MCP Apps](https://modelcontextprotocol.io/extensions/apps/overview)) and let a card save files. Claude [documents this](https://claude.com/docs/connectors/building/mcp-apps/download-files), but not for every place where a card can appear. In an app without it, the card says so and has no button.
- Read access is enough. The limit is 25 MiB. A Live Photo is saved without its video.
- The assistant gets the name, size and sender, never the file or a link to it. freebubbles checks access and the message again for every part of the file, and stops if you pause or remove the app or if the file is unsent.
- Your machine keeps a private copy for the card and deletes it after 30 minutes without use.

To send one, ask "send Sam a photo". A card shows who gets it. Choose one photo or file of up to 25 MiB, add a message if you like, and press **Send**. It can also answer a message, or one photo of it, and the card says which. With `ask`, it then waits until you run `freebubbles approve` on the Linux machine.

- The app must be able to show cards ([MCP Apps](https://modelcontextprotocol.io/extensions/apps/overview)) and may not be limited to reading. Without cards, a remote app cannot send files.
- Press **Cancel** during upload to stop the send. If the app cancels or closes the card during upload, the card also stops. Once the card says **Sending**, closing it cannot recall the file. Check Messages before trying again.
- The file goes through the app to your machine. An interrupted upload continues where it stopped. An unfinished one is deleted after 30 minutes without activity. A finished one is deleted once the send went out, was denied or is `unconfirmed`. After a failed or expired try it stays for up to 30 minutes, so that you can try again.
- **Sent** means that it went out. The card says **Delivered** or **Read** only if [the other person's address reported it](reference.md#delivered-and-read) before the card checked. Ask the app to check again later.

The card to send is tested in Chromium, WebKit and Firefox, and the card to save in Chromium and WebKit. Both were tested with invented chats, not with a live account of an app or on a phone.

## Send a file from another machine

An agent with a shell can send a file that it has itself. Its machine needs the freebubbles command, with the same or a newer version than yours, but no setup, Mac or Apple ID. A container whose user ID has no account name works too. Both machines need release 0.6.6 or later.

First, once, on the machine that runs freebubbles:

1. Turn on [remote access](#turn-it-on).
2. Run `freebubbles remote key laptop` yourself in a terminal. With this key, each file waits for your approval. Add `--access send` only if the agent may send without asking.
3. Put the key into the environment of the agent as `FREEBUBBLES_KEY`, for example in the settings for its secrets. Do not put it into a chat or a command.

Then the agent runs, on its own machine:

```sh
freebubbles send "Sam Lee" "Here is the map" --file ./map.pdf --remote https://imessage.example.com
```

- `--file` is a path on the machine of the agent. Only the file and its name go to your machine, never the path. The file does not go through the model.
- One file of up to 25 MiB each time. The text is optional. `--reply-to`, `--reply-part`, `--sms` and `--title` work as usual.
- The states and errors are the same as for [`send`](reference.md#photos-and-files). `needs_approval` waits until you run `freebubbles approve` on the machine that runs freebubbles. An ambiguous name sends nothing and returns `candidates`.
- Pausing or removing the key stops a file that has not gone out yet.

### If a remote send stops or loses its connection

If the connection drops, let the command finish. It retries the same transfer for up to 90 seconds, even if it lost the reply to the send. `upload_interrupted` and `not_sent` mean that nothing went out.

If you get `unconfirmed`, do not send again. If you have a `request_id`, check it with `get_request` over MCP or `freebubbles request ID` on the machine that runs freebubbles.

The command can time out or be killed after it requests the send but before it prints a `request_id`. **Do not rerun the command while unsure.** Check the intended chat for the file and caption around the time of the send. Use `read_chat` over MCP or `freebubbles read CHAT` on the machine that runs freebubbles, or ask the owner to check Messages. The file may have gone out even if it does not appear in the chat.

Running the command again starts a new transfer. `--remote` does not accept `--request-id`. If freebubbles recognizes a repeat, you get the earlier state but not the original `request_id`. The JSON result says `repeated: true`. The check lasts 5 minutes and can last up to 24 hours longer for an `unconfirmed` send. After that, the same command can send a second copy.

## If it does not work

Run `freebubbles remote status`. It says what is wrong and what to run.

With your own domain on Cloudflare, remove any Access policy on that name and turn off Bot Fight Mode. Under **Security**, **Settings**, allow AI agents and training bots. **Security**, **Events** shows what was blocked.

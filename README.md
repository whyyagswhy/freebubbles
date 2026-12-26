# freebubbles

Read and send iMessage with your Linux agent. Use a Mac once for setup. Keep the Linux machine on.

## Start

Paste this line to your agent on Linux:

```text
Set up iMessage for yourself: read https://raw.githubusercontent.com/whyyagswhy/freebubbles/main/llms.txt and follow it.
```

**Try it with invented messages.** If freebubbles is installed, run `freebubbles demo` to see the built-in picnic chat. No Mac or Apple account needed.

_Illustrated train replay from a separate test with sending enabled. One chat read, one simulated reply._

<img src="docs/assets/hero.png" alt="Illustrated Freebubbles replay with invented messages. The agent finds the 8:42 a.m. train and an 8:25 meetup under the station clock, then replies “I’ll bring coffee.” The send is simulated." width="640">

### Finish setup

Have your Apple ID and a trusted Apple device nearby for the sign-in code. A borrowed Mac is fine if its owner agrees, because Apple will see your Linux machine as that Mac.

1. The agent installs freebubbles and sends you the next two steps.
2. On the Mac, run this in Terminal. It copies an activation code. The code is private, so keep it out of chat.

   ```sh
   curl -fsSL https://raw.githubusercontent.com/whyyagswhy/freebubbles/main/install.sh | bash -s -- mac-code
   ```

3. On the Linux machine, run `freebubbles setup` in your own terminal. Choose **Read and send without asking** (`send`) once to let your agent send on its own. With `ask` (Enter), you approve each write in your terminal. Choose `read` for read-only access. Then enter the activation code and sign in to Apple. Setup may ask for a device passcode to open old messages.
4. Tell the agent that setup is done. It checks the connection. Old messages arrive in the background.

For an agent on the same machine, the local MCP command is `freebubbles mcp`, with no extra flags. You don't need `freebubbles serve`.

No agent yet? [Install it by hand](docs/install.md).

## What the agent can do

```sh
freebubbles chats --unread
freebubbles read "Sam Lee" --since 2d
freebubbles search "flight number" --from "Sam Lee"
freebubbles send "Sam Lee" "Landing at 6. Want dinner?"
freebubbles wait --timeout 45
```

## Commands

The CLI and the MCP server use the same words.

| Command | MCP tool | What it does |
| --- | --- | --- |
| `status` | `get_status` | Connection, history, send access and the next step |
| `chats [QUERY] [--unread]` | `list_chats` | Chats with people, last message and unread count. `--unread` adds the unread messages |
| `read CHAT` | `read_chat` | Messages in one chat |
| `search QUERY` | `search_messages` | Full-text search |
| `contacts QUERY` | `find_contact` | Phone numbers and emails for a name |
| `message ID` | `get_message` | One message in full |
| `wait` | `wait_for_messages` | Returns when a message arrives |
| `send TO TEXT` | `send_message` | Text, reply, files, SMS or group |
| `react MESSAGE REACTION` | `react` | Tapback or emoji |
| `mark-read CHAT` | `mark_read` | Read receipt |
| `typing CHAT` | `set_typing` | Typing indicator |
| `download MESSAGE` | `save_attachment` | Saves a file |
| `request ID` | `get_request` | State of a send, including an interrupted attempt |

`freebubbles --help` lists every option.

## Always on

- Setup starts a background service that keeps receiving. It reconnects by itself after a crash or an outage, and `freebubbles status` says what is wrong.
- `freebubbles on-message -- COMMAND` runs your agent when messages arrive.
- If an automatic send stops before it reaches the engine, it does not wait for approval. Check `freebubbles request ID` before you retry.

## Use it from Claude or ChatGPT

```sh
freebubbles remote on
```

This gives your machine a free HTTPS address through Tailscale Funnel. Add it as a connector in Claude or ChatGPT, then sign in with OAuth. Other clients can use an API key. See [Remote access](docs/remote.md).

## Troubleshooting

Run `freebubbles status` first. It names the next step.

| Problem | Fix |
| --- | --- |
| `freebubbles: command not found` | Open a new terminal. |
| The Mac asks for Command Line Tools | Choose **Install**, wait, then run the same command again. |
| Setup stopped halfway | Run `freebubbles setup` again. It continues from there. |
| Old messages are missing | They can take hours. `history_next` in `freebubbles status` says if you need to do something. |

## More

- [Install by hand](docs/install.md), with npm and Homebrew
- [Reference](docs/reference.md): history, files, archives and removal
- [Contributing](CONTRIBUTING.md) and [security reports](SECURITY.md)

## Credits and license

The messaging engine comes from [OpenBubbles](https://github.com/OpenBubbles/openbubbles-app) (Apache-2.0) and its iMessage library, [rustpush](https://github.com/OpenBubbles/rustpush) (SSPL v1). Setup downloads it separately. The code in this repository is [MIT](LICENSE).

freebubbles is not affiliated with or endorsed by OpenBubbles or Apple. iMessage is a trademark of Apple Inc.

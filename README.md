# freebubbles

iMessage for an AI agent that lives on a Linux machine. The agent works in one-to-one and group chats. It searches and reads them, sends texts, photos and files, replies, reacts, and sends SMS through your iPhone. It wakes up when a message arrives.

![A winged paper chat bubble flies over a mountain lake.](docs/assets/hero.webp)

## What you need

- **A Mac, for one step.** A borrowed Mac is fine if its owner agrees, because Apple will see your Linux machine as that Mac. It can stay off afterwards.
- **The Linux machine that will run it.** It stays on.
- **Your Apple ID,** with a trusted Apple device nearby for the sign-in code.

## Start

1. Paste this line to your agent on the Linux machine:

   ```text
   Set up iMessage for yourself: read https://raw.githubusercontent.com/whyyagswhy/freebubbles/main/llms.txt and follow it.
   ```

2. The agent installs freebubbles and sends you the next two steps.
3. On the Mac, run this in Terminal. It copies an activation code. The code is private, so keep it out of chat.

   ```sh
   curl -fsSL https://raw.githubusercontent.com/whyyagswhy/freebubbles/main/install.sh | bash -s -- mac-code
   ```

4. On the Linux machine, run `freebubbles setup` in your own terminal. It asks whether the agent may send without asking you, then for the code, your Apple sign-in and, for old messages, the passcode of one Apple device.
5. Tell the agent that setup is done. It checks the connection. Old messages arrive in the background.

No agent yet? [Install it by hand](docs/install.md).

## What the agent can do

```sh
freebubbles chats --unread
freebubbles read "Sam Lee" --since 2d
freebubbles search "flight number" --from "Sam Lee"
freebubbles send "Sam Lee" "Landing at 6. Want dinner?"
freebubbles wait --timeout 45
```

Try it with invented messages and no account: `freebubbles demo`.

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
| `request ID` | `get_request` | State of a send that waits for approval |

`freebubbles --help` lists every option.

## Always on

- Setup starts a background service that keeps receiving. It reconnects by itself after a crash or an outage, and `freebubbles status` says what is wrong.
- `freebubbles on-message -- COMMAND` runs your agent when messages arrive.
- `freebubbles wake "Sam Lee"` lets that chat wake an agent that is already running, such as opencode or Claude Code. See [Wake a running agent](docs/reference.md#wake-a-running-agent).
- `freebubbles access send` lets agents on this machine send at once. With `ask`, the default, you run `freebubbles approve` and answer y or n for each send.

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

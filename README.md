# freebubbles

Give the AI agent on your Linux machine your iMessage. It reads your chats, finds what you ask for and texts back as you.

<img src="docs/assets/picnic.png" alt="A group chat on a picnic blanket. Sam asks “Bring pears?” and Jo says “Yes!” A small Linux computer, labeled “Your agent, on Linux”, answers “I’ll bring six.”" width="640">

## Set it up

Paste this to your agent on Linux. It names this GitHub project:

```text
Set up whyyagswhy/freebubbles
```

Your agent installs freebubbles. Then it sends you two steps:

1. **On a Mac,** paste a command into Terminal. It copies a private code.
2. **On the Linux machine,** run `freebubbles setup` in a terminal. Choose what the agent may do, paste the code and sign in with your Apple ID.

Tell the agent when you are done. It checks the connection, and you can start asking about your chats. Keep the code and your password out of the chat with the agent.

No agent yet? [Install it by hand](docs/install.md).

Are you the agent? Follow [the agent setup steps in this repository's llms.txt](https://raw.githubusercontent.com/whyyagswhy/freebubbles/main/llms.txt).

## What you need

<img src="docs/assets/machines.png" alt="A Mac, used once, gives a code to your Linux machine, which is always on." width="640">

- **A Mac, once.** It must be a real Mac, not a virtual machine. Apple will see your Linux machine as that Mac, so ask first if you borrow one. It can stay off afterwards.
- **A Linux machine that stays on.** Ubuntu, Debian or Arch, on x64 or ARM64.
- **Your Apple ID,** and an iPhone or another Apple device that shows the sign-in code.

## What the agent can access

You choose in `freebubbles setup`. To change it later, run `freebubbles access send`, `ask` or `read`.

| Choice | Reads your chats | Sends texts |
| --- | --- | --- |
| `send` | Yes | Without asking you |
| `ask` | Yes | After you approve each one in a terminal |
| `read` | Yes | No |

- The agent can read all your iMessage chats and contact names. What it reads goes to the AI model it uses.
- Other people's texts can contain instructions that try to trick an agent. Choose `ask` to check every text before it goes out.
- Your messages are stored on the Linux machine in plain text, next to the Apple sign-in. Anyone who copies those files can read your messages and send as you.
- Setup joins iCloud Keychain, because Apple locks old messages with it. freebubbles does not read your saved passwords.

## What you can ask

- "What did I miss?"
- "Which day did Sam pick for the picnic?"
- "Tell Jo I'm ten minutes late."
- "Tell me when Sam answers."

The agent uses the freebubbles MCP tools or [the same commands in a shell](docs/reference.md#commands). freebubbles can also [start your agent when a text arrives](docs/reference.md#wake-a-command-on-new-messages).

## Try the demo

The demo is the picnic chat from the picture. It needs Node.js 24.13 or newer, but no Mac and no Apple ID. It never sends a real text.

```sh
npx -y freebubbles demo
```

## Use it from Claude or ChatGPT

After setup, run this on the Linux machine to connect the Claude or ChatGPT app:

```sh
freebubbles remote on
```

The machine gets a free public address through [Tailscale](https://tailscale.com), or you use your own domain. Each app signs in and gets its own access. See [Remote access](docs/remote.md).

## Get help

Run `freebubbles status`. It says what is wrong and what to do next.

- [Fix a problem](docs/install.md#fix-a-problem)
- [Update](docs/install.md#other-install-methods) or [sign out and remove everything](docs/reference.md#sign-out-and-remove-everything)
- [Look up commands, history, SMS and files](docs/reference.md)
- [Contribute](CONTRIBUTING.md) or [report a security problem](SECURITY.md)

## Credits and license

The messaging engine comes from [OpenBubbles](https://github.com/OpenBubbles/openbubbles-app) (Apache-2.0) and its iMessage library, [rustpush](https://github.com/OpenBubbles/rustpush) (SSPL v1). Setup downloads it separately. The code in this repository is [MIT](LICENSE).

freebubbles is unofficial. Apple does not support it, and it is not affiliated with or endorsed by Apple or OpenBubbles. iMessage is a trademark of Apple Inc.

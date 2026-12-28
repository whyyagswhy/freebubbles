# freebubbles

Give your AI agent iMessage on Linux. It can read your chats, find old messages and send texts for you.

[![Greptile: The War on Bugs](https://www.greptile.com/badge.svg)](https://www.greptile.com/?utm_source=oss_badge&utm_medium=readme&utm_campaign=greptile_for_open_source)
![CodeRabbit Pull Request Reviews](https://img.shields.io/coderabbit/prs/github/whyyagswhy/freebubbles?utm_source=oss&utm_medium=github&utm_campaign=whyyagswhy%2Ffreebubbles&labelColor=171717&color=FF570A&link=https%3A%2F%2Fcoderabbit.ai&label=CodeRabbit+Reviews)

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/overview-dark.png">
  <img src="docs/assets/overview-light.png" alt="Your agent runs on a Linux machine that is always on. It reads and sends iMessages from there. A Mac is needed for one setup step." width="640">
</picture>

## Set it up

To set up this GitHub project, paste this to your agent:

```text
Set up whyyagswhy/freebubbles
```

Your agent checks which computer it is on and asks for what is missing. Then it installs freebubbles and sends you two steps:

1. **On a Mac,** paste a command into Terminal. It copies a code.
2. **On the Linux machine,** run `freebubbles setup`. Choose what the agent may do, paste the code and sign in with your Apple ID. To open old messages, it may ask for the passcode of your iPhone or another Apple device.

Keep the code private, and never put it or your password in a chat. If someone uses the code for spam, Apple can block that Mac.

Setup may ask for your Linux password to keep messages coming after you log out. If `freebubbles status` shows a `sudo loginctl enable-linger` command, ask an administrator to run it.

Agents: follow [`llms.txt`](https://raw.githubusercontent.com/whyyagswhy/freebubbles/main/llms.txt) in this repository. No agent? [Install it by hand](docs/install.md).

## What you need

- **A Linux machine that stays on.** Ubuntu, Debian or Arch, on x64 or ARM64. [What about Windows?](docs/install.md#windows)
- **A Mac for one step.** A real Mac, not a virtual machine. You can borrow one with permission. Your friend keeps using iMessage, and you sign in on Linux, not on their Mac. OpenBubbles, which makes the messaging engine, says [up to 20 people can share one Mac](https://openbubbles.app/docs/faq.html#what-if-i-do-not-have-access-to-a-mac).
- **Your Apple ID,** and an iPhone or another Apple device that shows the sign-in code.

## What your agent can do

Ask it things like these:

- "What did I miss?"
- "Find the address Sam sent me."
- "Find the PDF Jo sent last Saturday. What did she say next?"
- "Tell Jo I'm ten minutes late."
- "Tell me when Sam answers."

It works with groups, photos, files and reactions, and with SMS through your iPhone. It can also [start when a text arrives](docs/reference.md#wake-a-command-on-new-messages).

## You decide what it may send

Setup asks you to pick one:

| Choice | What the agent may do |
| --- | --- |
| `send` | Read and send without asking you |
| `ask` | Read, and send after you approve each text in a terminal |
| `read` | Only read |

With each choice, the agent can read all your iMessage chats, and what it reads goes to the AI model it uses. Your messages stay on the Linux machine in plain text, next to the Apple sign-in. Anyone who copies those files can read your messages and send as you. Setup also joins iCloud Keychain, which holds the key to old messages. freebubbles does not read your saved passwords. [More about your data](docs/reference.md#where-data-lives)

## More

- [Commands, history, SMS and files](docs/reference.md)
- [Connect Claude, ChatGPT or another app](docs/remote.md)
- [Fix a problem](docs/install.md#fix-a-problem), [update](docs/install.md#other-install-methods) or [remove everything](docs/reference.md#sign-out-and-remove-everything)
- [Contribute](CONTRIBUTING.md) or [report a security problem](SECURITY.md)

## Credits and license

The messaging engine comes from [OpenBubbles](https://github.com/OpenBubbles/openbubbles-app) (Apache-2.0) and its iMessage library, [rustpush](https://github.com/OpenBubbles/rustpush) (SSPL v1). Setup downloads it separately. The code in this repository is [MIT](LICENSE).

The idea of finding a file without a caption and then seeing what came next is from [Blip](https://github.com/nixfred/blip) by Fred Nix. The code here is our own.

freebubbles is unofficial. Apple does not support it. OpenBubbles says that, in extremely rare cases, [an account may be blocked](https://openbubbles.app/docs/faq.html#is-openbubbles-safe-to-use-x20). freebubbles is not affiliated with or endorsed by Apple or OpenBubbles. iMessage is a trademark of Apple Inc.

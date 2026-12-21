# freebubbles

Send and receive iMessages on Linux after one visit to a Mac.

![A winged paper chat bubble flies over a mountain lake.](docs/assets/hero.webp)

[Try the demo](#try-it-without-an-account) · [Get the code on a Mac](#get-the-code-on-a-mac) · [Connect on Linux](#connect-on-linux) · [Windows (experimental)](#on-windows-experimental) · [Get help](#troubleshooting)

You use freebubbles in a **terminal**, a window where you type commands instead of clicking buttons. You can search chats, save received attachments, and send texts, files and replies to one person or a group, including SMS relayed through your paired iPhone. One-to-one chats also take tapbacks, read receipts, and typing indicators.

**How it works:** freebubbles is a terminal app and assistant connector for the messaging engine from [OpenBubbles](https://github.com/OpenBubbles/openbubbles-app). A Mac lends its hardware identity once. After that, your Linux computer signs in to iMessage by itself and the Mac can stay off.

For real messages, you'll need:

- A Linux computer that stays awake to receive messages. It's tested on 64-bit Ubuntu, Debian, and Arch, on Intel, AMD, and ARM64 processors. Windows can run Ubuntu too, but [Windows support is experimental](#on-windows-experimental).
- Access to a real Mac once, with the owner's permission. A virtual machine won't work. Macs with Apple silicon are tested. Intel Macs aren't tested yet. The Mac needs Apple's free Command Line Tools for Python 3. [Troubleshooting](#troubleshooting) shows how to add them.
- Your Apple ID and a trusted device nearby for the six-digit sign-in code.

## Install freebubbles

Follow these steps on each computer where you'll use freebubbles. On Windows, [open Ubuntu first](#on-windows-experimental).

1. Open **Terminal**. On Linux, look in your apps. On Mac, press **Command + Space**, type `Terminal`, and press **Return**.
2. Copy the command below, paste it into Terminal, and press **Enter**. To paste, use **Ctrl + Shift + V** on Linux or **Command + V** on Mac.

   ```sh
   node --version
   ```

   Look for `v24.13.0` or newer. If the version is older or the command isn't found, [install Node.js](https://nodejs.org/en/download) with npm, its package installer. Choose the long-term support (LTS) version. In Ubuntu on Windows, choose **Linux**. Reopen Terminal and check again.

3. Install from GitHub. This downloads and runs the project's [installer](install.sh) for your user account. Copy this whole block:

   ```sh
   folder=$(mktemp -d) &&
   curl -fsSL https://raw.githubusercontent.com/whyyagswhy/freebubbles/main/install.sh -o "$folder/install.sh" &&
   bash "$folder/install.sh"
   ```

   Wait for **Installed freebubbles**, then open a new Terminal window. The installer puts freebubbles in `~/.freebubbles/cli` and the `freebubbles` command in `~/.local/bin`. If that folder isn't on your command path yet, the installer adds one line to your shell's startup file, such as `~/.bashrc` or `~/.zshrc`, and tells you which file it changed.

   You can also install with [npm, Homebrew, or the release archive](docs/live.md#install-the-cli). Choose just one method.

## Try it without an account

<img align="right" width="24%" src="docs/assets/terminal.webp" alt="A paper message takes flight from a terminal.">

After [installation](#install-freebubbles), this takes about 60 seconds. No Mac or Apple ID needed.

1. Run the demo. You'll see a made-up picnic chat.

   ```sh
   freebubbles demo
   ```

2. Search that chat:

   ```sh
   freebubbles --mode demo --json search --query pears
   ```

   Look for `Bring pears?` and `"mode": "demo"`. Nothing went to Apple. Keep `--mode demo` on practice commands even after you sign in.

<a id="start-on-mac"></a>

## Get the code on a Mac

First, a Mac creates an **activation code**. You'll paste it into Linux in the next section.

**Know what the code is before you start.** It contains this Mac's hardware identifiers, including its serial number, hardware UUID, and network (MAC) address. When you sign in on Linux, Apple sees your Linux computer as this Mac. If the Mac isn't yours, tell its owner what the code contains and get their OK first.

1. [Install freebubbles](#install-freebubbles) on the Mac. You won't need to enter your Apple ID on this computer.
2. Run this command in a private Terminal window:

   ```sh
   freebubbles setup --hardware-only
   ```

   You'll see one long activation code. It may wrap across several lines. Select just the code and copy it with **Command + C**.
3. Move the code to your Linux computer privately, for example with a password manager. Use it on one Linux computer only. Never send it in a chat or post a screenshot.

You're done with the Mac. To remove freebubbles from it, follow [Remove freebubbles from a Mac](#remove-freebubbles-from-a-mac).

<a id="start-on-linux"></a>

## Connect on Linux

1. [Install freebubbles](#install-freebubbles) on Linux. In a private terminal, run:

   ```sh
   freebubbles setup
   ```

   Wait for **Paste the activation code from your Mac**. If you don't have a code yet, [get one on a Mac](#get-the-code-on-a-mac) first and leave this window open.

2. Paste the entire activation code and press **Enter**. This long code is different from Apple's six-digit code. Keep both private.
3. Setup asks about contacts, then old messages. Press **Enter** twice to skip both for now. You can [import them later](docs/live.md#choose-what-to-import). Wait for the engine download to finish. It's about 230 MB.
4. Enter your Apple ID email, then your password. If Apple asks, approve your sign-in on your trusted device and enter the six digits in Terminal. **Your password and the six digits won't appear as you type.** Press **Enter** after each answer.
5. Check that you're connected:

   ```sh
   freebubbles status
   ```

   Look for `"live": true` and `"connected": true`. Keep the output private. It can include your addresses.
6. Keep receiving messages in the background:

   ```sh
   freebubbles service install
   freebubbles service status
   ```

   Look for `"active": true`. If you don't see it, [use a terminal instead](#troubleshooting).
7. Ask someone to send you an iMessage. Then run:

   ```sh
   freebubbles chats
   ```

   Your new conversation should appear. An empty list before the first message is normal if you skipped the import.

Next: [Send a text](docs/live.md#send-a-text-sms-or-group-message) · [Search and read chats](docs/live.md#keep-receiving-messages) · [Update freebubbles](docs/live.md#update-the-cli-and-engine)

<a id="on-windows"></a>

## On Windows (experimental)

Windows support is experimental. The project hasn't tested a full sign-in on Windows yet. Use Windows Subsystem for Linux version 2 (WSL2). It runs Ubuntu inside Windows.

1. If you don't have Ubuntu yet, open **PowerShell** as administrator and run:

   ```powershell
   wsl --install -d Ubuntu
   ```

   Restart if asked. Open **Ubuntu** from Start and create a Linux username and password when prompted. This isn't your Apple password.
2. In **PowerShell**, check the version:

   ```powershell
   wsl --list --verbose
   ```

   Look for `2` next to Ubuntu. If you see `1`, [switch to WSL2](#troubleshooting).
3. In **Ubuntu**, follow [Connect on Linux](#connect-on-linux). Run all Linux commands there, not in PowerShell.

Windows usually shuts Ubuntu down shortly after you close its last Ubuntu window. Background services, including `freebubbles service install`, stop with it. freebubbles can't receive messages while Ubuntu is shut down. To keep receiving, leave an Ubuntu window open and keep the computer awake.

## Troubleshooting

| What happened | What to do |
| --- | --- |
| `freebubbles: command not found` | Open a new terminal. If installation didn't print **Installed freebubbles**, check [install options](docs/live.md#install-the-cli). |
| `hardware_failed` on the Mac | freebubbles couldn't read this Mac. Use a real Mac, not a virtual machine. If Python 3 is missing, run `xcode-select --install` and click **Install**. Then run `freebubbles setup --hardware-only` again. |
| The activation code was rejected | Run `freebubbles setup --hardware-only` again on the Mac. Restart `freebubbles setup` on Linux and paste the whole new code. |
| No six-digit code, or Apple rejected it | Check that your trusted device is online and signed in to the same Apple ID. Run `freebubbles setup` again and use the newest code. Approve only a sign-in you started. |
| `history_locked` | You're still signed in. Old messages need Messages in iCloud and iCloud Keychain trust. Run `freebubbles history unlock` in a private terminal, then `freebubbles history import`. [Read more](docs/live.md#unlock-messages-in-icloud). |
| Windows shows WSL version 1 | Back up your Ubuntu files. In PowerShell run `wsl --set-version Ubuntu 2`, using the exact name from the list. [Microsoft's WSL guide](https://learn.microsoft.com/en-us/windows/wsl/basic-commands) covers conversion. |
| The service isn't running | Run `freebubbles service install` again. If Linux lacks systemd, the program that starts background services, leave `freebubbles watch --follow` open instead. It waits for new messages. Press **Ctrl + C** to stop. |

Still stuck? Run `freebubbles doctor` privately. When asking for help, share the error code, your install method, and the output of `freebubbles --version`, not the full doctor output. Version 0.5.0 doesn't have `--version`. There, [check the version another way](docs/live.md#install-the-cli). [Report a security issue privately](SECURITY.md).

## Sign out and remove everything

### Remove freebubbles from Linux

1. Stop any `freebubbles watch` or `freebubbles serve` windows with **Ctrl + C**. If you connected an assistant, [revoke its access](docs/connect.md#restart-revoke-and-recover).
2. If you turned on the background receiver or automatic updates, turn them off:

   ```sh
   freebubbles service uninstall
   freebubbles update --no-auto
   ```

3. Remove the app with the method you used to install it:
   - Shell installer: `bash ~/.freebubbles/cli/current/install.sh --uninstall`
   - npm: `npm uninstall -g freebubbles`
   - Homebrew: `brew uninstall freebubbles`
   - Release archive: inspect `~/.local/bin/freebubbles` with `ls -l`. Remove that link only if it points to your installation. Remove the extracted files in `~/.local/opt/freebubbles` only if they belong to this installation.
4. **Back up anything you want to keep.** Removing the saved session or message store cannot be undone. Preview the default locations first:

   ```sh
   ls -la ~/.freebubbles ~/.local/share/freebubbles
   ```

   Check inside each folder before removing anything. Leave unrelated files and anything you don't recognize alone. Use `rmdir` for empty folders.

   - Under `~/.freebubbles`, check `engine`, `locks`, `state`, and any remaining `cli` files.
   - `FREEBUBBLES_HOME` is a **parent** folder. The default is `~/.local/share/freebubbles`. Inspect `demo`, `offline`, and `openbubbles` inside it. They can contain `store.sqlite`, its `-wal` and `-shm` files, local access tokens, and `session.json`. Remove only the stores you mean to erase. Never delete the parent just because you configured it.
   - A custom `--state` path can be an existing private folder. It holds the messaging session, not the message store. Remove only files you can identify as belonging to that session. If unsure, leave them in place and revoke the device below.
   - If you set up assistant access, check the default data folder for `review.mjs` and `review-*.json`. Remove only your freebubbles reviewer and profiles. Check separately for client configuration files you saved elsewhere.
5. On Apple's side, sign in at [account.apple.com](https://account.apple.com), open **Devices**, and remove the entry for this sign-in if you see one. It may look like the Mac you used, because Apple sees Linux as that Mac. We haven't confirmed how it appears, so follow [Apple's guide to reviewing and removing devices](https://support.apple.com/en-us/102649). If you think someone copied your session or code, also [follow Apple's account security steps](https://support.apple.com/en-us/102560).

### Remove freebubbles from a Mac

The Mac step alone saves no account or message data. Uninstall the app as in step 3 above. If you also tried the demo or imported an archive, review step 4 before removing any data. If the installer added a `# freebubbles` line to your shell's startup file, you can delete that line and the `PATH` entry it added.

<a id="connect-to-chatgpt-or-claude"></a>

## Connect an assistant

This is optional. freebubbles works fine in Terminal with no assistant.

**What it is:** An assistant such as ChatGPT or Claude can use freebubbles as a tool. It can search your chats, read conversations, and look up contacts. If you allow it, it can also suggest a text. freebubbles uses the Model Context Protocol (MCP), an open standard that assistants use to talk to apps.

**The risk:** An assistant that can read can copy everything it sees, including your whole history and contacts. Cloud assistants send what they read to their company's servers. To reach ChatGPT or Claude on the web, your Linux computer also needs a secure public address, and a mistake there can expose your messages. An assistant can never send a text by itself. You approve each text in your own terminal within five minutes.

1. **Practice with made-up messages.** Follow [Local terminal client](docs/connect.md#local-terminal-client). freebubbles serves made-up messages on your computer only. If you connect a cloud assistant, it still sends what it reads to its company.
2. **Choose how the assistant reaches you.** For ChatGPT or a Claude web connector, you need a secure address, for example through Tailscale or Cloudflare. [Compare the options](docs/connect.md#choose-who-can-reach-the-server). Ask whoever runs the computer before you open anything to the internet.
3. **Connect, review, and approve.** Follow [Connect to live messages over HTTPS](docs/connect.md#connect-to-live-messages-over-https). You approve the connection in your own terminal. To end access later, [revoke it](docs/connect.md#restart-revoke-and-recover).

The [full connection guide](docs/connect.md) is written for the person who runs the server. It covers every option, error, and recovery step.

For help installing with a coding assistant, use [the setup instructions](llms.txt) or [the reusable skill](skills/freebubbles/SKILL.md). Type your password and codes yourself, never in chat.

## FAQ

<img align="right" width="24%" src="docs/assets/privacy.webp" alt="A chat bubble inside a warmly lit paper cabin.">

**Is my password stored?** The terminal app passes your password to the sign-in engine without saving it to disk. It reconnects using a saved session. Someone with a copy could send messages as you. Messages are stored as plain text. [Protect both folders](docs/live.md#protect-local-data).

**What leaves my computer?** Sign-in and messaging use Apple's services. Imports contact iCloud. Installation and updates download software. No assistant gets access by default. A connected assistant may send results to its provider.

**Do I need a Mac forever?** No. Linux reconnects using the saved session. A fresh setup without that session needs an activation code.

**What does it cost?** freebubbles is free. You pay for any hosting or assistant plan you choose.

**Can I read an old export without signing in?** Yes. [Open a local archive](docs/usage.md) without connecting to Apple.

## Contributing

Found a confusing step? Tell us where you got stuck, or suggest a fix. [Contributing](CONTRIBUTING.md) covers documentation, tests, and code. Follow the [code of conduct](CODE_OF_CONDUCT.md).

## License and credits

freebubbles is a terminal app and Model Context Protocol (MCP) server for the headless messaging engine from [OpenBubbles](https://github.com/OpenBubbles/openbubbles-app), plus our own Mac hardware reader. The freebubbles code in this repository uses the [MIT license](LICENSE).

Setup downloads OpenBubbles' Linux release separately. Its own licenses apply: the [OpenBubbles app](https://github.com/OpenBubbles/openbubbles-app) is Apache-2.0, and its iMessage library, [rustpush](https://github.com/OpenBubbles/rustpush), uses the Server Side Public License v1. The Mac step uses our own reader, written for freebubbles. No third-party program is downloaded or bundled for it.

freebubbles isn't affiliated with or endorsed by OpenBubbles or Apple. Apple may change or block access. iMessage is a trademark of Apple Inc.

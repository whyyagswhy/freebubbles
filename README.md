# freebubbles

Send and receive iMessages on Linux, including Ubuntu on Windows, after one visit to a Mac.

![A winged paper chat bubble flies over a mountain lake.](docs/assets/hero.webp)

[Try the demo](#try-it-without-an-account) · [Start on Linux](#start-on-linux) · [Start on Mac](#start-on-mac) · [On Windows](#on-windows) · [Get help](#troubleshooting)

You use freebubbles in a **terminal**, a window where you type commands instead of clicking buttons. You can search chats and send one-to-one texts. You can't send group messages, photos, reactions, or SMS.

For real messages, you'll need:

- A Linux computer that stays awake to receive messages. Use 64-bit Ubuntu, Debian, or Arch on Intel, AMD, or ARM64. [Windows can run Ubuntu too](#on-windows).
- Access to a real Mac once, with the owner's permission. A virtual machine won't work. Macs with Apple silicon are tested. Intel Macs aren't tested yet. The Mac needs Apple's free Command Line Tools for Python 3. [Troubleshooting](#troubleshooting) shows how to add them.
- Your Apple ID and a trusted device nearby for the six-digit sign-in code.

## Install freebubbles

Follow these steps on each computer where you'll use freebubbles. On Windows, [open Ubuntu first](#on-windows).

1. Open **Terminal**. On Linux, look in your apps. On Mac, press **Command + Space**, type `Terminal`, and press **Return**.
2. Copy the command below, paste it into Terminal, and press **Enter**. To paste, use **Ctrl + Shift + V** on Linux or **Command + V** on Mac.

   ```sh
   node --version
   ```

   Look for `v24.13.0` or newer. If the version is older or the command isn't found, [install Node.js](https://nodejs.org/en/download) with npm, its package installer. Choose the long-term support (LTS) version. In Ubuntu on Windows, choose **Linux**. Reopen Terminal and check again.

3. Install from GitHub. This downloads and runs the project's [installer](install.sh) for your user account.

   **If you see a Private badge next to the repository name**, use [the signed-in installer](docs/live.md#private-preview) instead. Otherwise, copy this whole block:

   ```sh
   folder=$(mktemp -d) &&
   curl -fsSL https://raw.githubusercontent.com/whyyagswhy/freebubbles/main/install.sh -o "$folder/install.sh" &&
   bash "$folder/install.sh"
   ```

   Wait for **Installed freebubbles**, then open a new Terminal window. If you already use [npm or Homebrew](docs/live.md#install-the-cli), choose just one install method.

## Try it without an account

<img align="right" width="24%" src="docs/assets/terminal.webp" alt="A paper message takes flight from a terminal.">

After [installation](#install-freebubbles), this takes about 60 seconds. No Mac or Apple ID needed.

1. Run the demo. You'll see a made-up picnic chat.

   ```sh
   freebubbles demo
   ```

2. Search that chat:

   ```sh
   freebubbles --mode demo search --query pears
   ```

   Look for `Bring pears?` and `"mode": "demo"`. Nothing went to Apple. Keep `--mode demo` on practice commands even after you sign in.

## Start on Linux

1. [Install freebubbles](#install-freebubbles) on Linux. In a private terminal, run:

   ```sh
   freebubbles setup
   ```

   Wait for **Paste the activation code from your Mac**. Leave this window open. If you need a code, follow [Start on Mac](#start-on-mac) instead of the longer command shown in Terminal.

2. Paste the entire activation code and press **Enter**. This long code is different from Apple's six-digit code. Keep both private.
3. Setup asks about contacts, then old messages. Press **Enter** twice to skip both for now. You can [import them later](docs/live.md#choose-what-to-import). Wait for the download to finish.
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

Next: [Send a text](docs/live.md#send-one-to-one-text) · [Search and read chats](docs/live.md#keep-receiving-messages) · [Update freebubbles](docs/live.md#update-the-cli-and-engine)

## Start on Mac

1. [Install freebubbles](#install-freebubbles) on the Mac. You won't need to enter your Apple ID on this computer.
2. Run this command in a private Terminal window:

   ```sh
   freebubbles setup --hardware-only
   ```

   You'll see one long activation code. It may wrap across several lines. Select just the code and copy it with **Command + C**. If you used a different command and see an offer to continue on the Mac, press **Ctrl + C**. Sign in only on Linux.
3. Return to [Linux setup](#start-on-linux). If setup is already waiting, continue at step 2. Transfer the code privately, for example with a password manager. Use it on one Linux computer only. Never send it in a chat or post a screenshot.

Once Linux connects, the Mac can stay off.

## On Windows

Use Windows Subsystem for Linux version 2 (WSL2). It runs Ubuntu inside Windows.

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
3. In **Ubuntu**, follow [Start on Linux](#start-on-linux). Run all Linux commands there, not in PowerShell. Keep Ubuntu running to receive messages.

## Troubleshooting

| What happened | What to do |
| --- | --- |
| `freebubbles: command not found` | Open a new terminal. If installation didn't print **Installed freebubbles**, check [install options](docs/live.md#install-the-cli). |
| `hardware_failed` on the Mac | freebubbles couldn't read this Mac. Use a real Mac, not a virtual machine. If Python 3 is missing, run `xcode-select --install` and click **Install**. Then run `freebubbles setup --hardware-only` again. |
| The activation code was rejected | Run `freebubbles setup --hardware-only` again on the Mac. Restart `freebubbles setup` on Linux and paste the whole new code. |
| No six-digit code, or Apple rejected it | Check that your trusted device is online and signed in to the same Apple ID. Run `freebubbles setup` again and use the newest code. Approve only a sign-in you started. |
| `history_locked` | You're still signed in. Old messages need Messages in iCloud and access to iCloud Keychain. [Check the requirements](docs/live.md#choose-what-to-import) or continue with new messages. |
| Windows shows WSL version 1 | Back up your Ubuntu files. In PowerShell run `wsl --set-version Ubuntu 2`, using the exact name from the list. [Microsoft's WSL guide](https://learn.microsoft.com/en-us/windows/wsl/basic-commands) covers conversion. |
| The service isn't running | Run `freebubbles service install` again. If Linux lacks systemd, the program that starts background services, leave `freebubbles watch --follow` open instead. It waits silently for new messages. Press **Ctrl + C** to stop. |

Still stuck? Run `freebubbles doctor` privately. When asking for help, share the error code, not the full output. [Report a security issue privately](SECURITY.md).

## Connect to ChatGPT or Claude

This is optional. Model Context Protocol (MCP) lets an assistant use freebubbles. Even a read-only assistant can copy your messages and contacts. [Try the local demo first](docs/connect.md#local-terminal-client), then [connect ChatGPT or Claude](docs/connect.md#connect-to-live-messages-over-https). You approve each proposed text in your own terminal.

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

The freebubbles command-line app and MCP server use the [MIT license](LICENSE). Setup downloads a separate engine built on the open-source OpenBubbles project. Its own licenses apply. The Mac step uses our own hardware reader, written for freebubbles. No third-party program is downloaded or bundled for it. Apple doesn't sponsor or support freebubbles and may change or block access. iMessage is a trademark of Apple Inc.

# Use live messages on Linux

You need Node.js 24.13 or later on Linux x64 or ARM64. On Windows, use Ubuntu inside WSL2. Run all commands in that Linux shell. Native Windows is not supported. `freebubbles doctor` reports the detected platform, architecture, and `wsl2` flag.

The project has tested signed-in sessions on Linux x64 and ARM64. Tests simulate WSL detection. A full Windows sign-in is still unverified.

For a first sign-in, follow [Start on Linux](../README.md#start-on-linux) or [Start on Mac](../README.md#start-on-mac). This guide covers other installation methods, optional imports, and everyday commands.

## Install the CLI

The CLI is the `freebubbles` command. Install it once per computer. Choose one method. For a private repository, use [private preview](#private-preview). The public installer, npm package, and Homebrew tap each require a separate release step.

### Private preview

Use a GitHub account with access to this repository. Install the [GitHub CLI](https://cli.github.com/) and sign in with `gh auth login` if needed. Choose GitHub.com and sign in through your browser. Never put a token in a URL.

Download the installer into a new temporary folder. Check the script before running it. Press **q** to close the preview.

```sh
folder=$(mktemp -d) &&
gh api repos/whyyagswhy/freebubbles/contents/install.sh -H 'Accept: application/vnd.github.raw+json' > "$folder/install.sh" &&
less "$folder/install.sh"
```

If the download succeeded and you trust the script, run this in the same window:

```sh
bash "$folder/install.sh"
```

Wait for **Installed freebubbles**. Open a new terminal and run `freebubbles demo`. If GitHub says `404`, check that the signed-in account can open the repository. Don't install an unrelated package as a workaround.

### npm

Once the project announces the npm release, use `npm install -g --ignore-scripts freebubbles@latest`. Repeat to upgrade the CLI. Then run `freebubbles update` on Linux to refresh the engine.

### Shell installer

Once the repository is public, use [the README installer](../README.md#install-freebubbles) or download the script for inspection:

```sh
folder=$(mktemp -d) &&
curl -fsSL https://raw.githubusercontent.com/whyyagswhy/freebubbles/main/install.sh -o "$folder/install.sh" &&
less "$folder/install.sh"
```

Press **q** to exit. If you trust the script, run `bash "$folder/install.sh"`. Both this method and the private preview install the `main` branch, not a numbered release.

The installer uses `~/.freebubbles/cli` and links `freebubbles` in `~/.local/bin`. Open a new shell or run `export PATH="$HOME/.local/bin:$PATH"` in this one. Check with `freebubbles --help`.

To remove the shell install, stop any foreground commands. If you enabled the timer or receiver, run `freebubbles update --no-auto` or `freebubbles service uninstall` respectively. Then run `bash ~/.freebubbles/cli/current/install.sh --uninstall`. This keeps your data, the Linux engine, and the shared `~/.local/bin` PATH entry.

### Homebrew

Once the project announces its Homebrew tap, run `brew install --formula whyyagswhy/tap/freebubbles`. Use `brew upgrade freebubbles` to upgrade. On Linux, run `freebubbles update` afterwards to refresh the engine.

## Update the CLI and engine

`freebubbles update` downloads and verifies the pinned engine again on Linux. If you used the shell installer, it also refreshes the CLI from the tracked branch, `main` by default. It does not change your session or message store. Restart any foreground `serve` or `watch` commands after an update.

The shell installer supports an optional daily update check on Linux with systemd. Run `freebubbles update --auto` to enable it, or `freebubbles update --no-auto` to remove the timer. The check needs GitHub access from the user service. It skips the download if the installed revision already matches the tracked branch. No automatic checks run by default.

## Choose a setup path

Setup checks for a saved account in the selected state directory. The default is `~/.freebubbles/state`. If there is no account on Linux, the CLI opens its first-time sign-in wizard. Keep account details, passwords, verification codes, and the output of `freebubbles setup --hardware-only` out of chat, shell history, and logs.

### Get an activation code on a Mac

`freebubbles setup --hardware-only` reads this Mac's hardware details and prints the activation code. On a Mac without a saved account, `freebubbles setup` prints the same code first. Paste the code into `freebubbles setup` on one Linux machine.

The reader is freebubbles' own code in `src/mac-hardware.mjs`. It runs on the Mac and makes no network requests. No third-party program is downloaded or bundled for it. It needs:

- A real Mac, not a virtual machine. Apple silicon is tested. Intel Macs are untested.
- Node.js 24.13 or later.
- `/usr/bin/python3`, which comes with Apple's Command Line Tools. Run `xcode-select --install` to add them. Without Python, setup returns `hardware_failed`.

The code identifies this Mac's hardware. Treat it like a password.

### Resume an existing Linux session

1. Run `freebubbles status`. Look for `"live": true` and `"connected": true`. `freebubbles handles` lists registered addresses. Keep this output private.
2. To reconnect without imports, run `freebubbles setup --no-contacts --no-history`. A saved session does not need another password. If you used a custom state directory, pass the same path with `--state`. If you see a sign-in prompt instead, stop and check the path.

Setup downloads a checksum-verified desktop release to `~/.freebubbles/engine` and installs the included adapter. It uses the bundled Java runtime. You don't need a system Java or Kotlin installation.

After setup, live mode is the default. Use `--mode offline` for archives. `freebubbles demo` still uses fictional data.

### Choose what to import

- **Contacts:** The default is no. `--contacts` imports names and addresses from iCloud Contacts through the engine's CardDAV client. Rerunning the import replaces the imported names. `--no-contacts` skips the import without erasing existing names. The local list also includes participants seen in messages.
- **History:** Answer yes or run `freebubbles setup --history` to download iMessage chats and text. Setup reports the number of new rows in `imported_chats` and `imported_messages`. Rerunning the import skips existing messages. `--no-history` skips the question and leaves local history alone.

To import only contacts later, run `freebubbles setup --contacts --no-history`. For history alone, run `freebubbles setup --history --no-contacts`.

History requires Messages in iCloud and a session that already has iCloud Keychain access. Signing in alone does not grant that access. If setup reports `history_locked`, `history_empty`, or `history_failed`, check `freebubbles status` before retrying. The live connection is saved. Check Messages in iCloud on your trusted device. If the Linux session lacks Keychain access, skip the import. Repeated sign-ins won't fix that. You can still [read a separate archive](usage.md).

The import skips attachments, reactions, system events, and messages without a matching conversation. It does not upload messages, delete cloud duplicates, or apply cloud deletions locally. The underlying iCloud client can create a missing storage zone when opening it. Freebubbles checks for existing Messages storage before requesting pages.

## Keep receiving messages

For a background receiver on Linux with systemd, run these commands after setup:

```sh
freebubbles service install
freebubbles service status
```

This installs and starts a systemd **user** service. It receives messages without publishing an MCP endpoint. It discards watch output so message text stays out of the journal. To start it at boot without logging in, review `loginctl enable-linger "$USER"` with your administrator. That setting affects all your user services. `freebubbles service uninstall` removes the receiver without deleting messages. Disable automatic updates separately.

Without a systemd user manager, including some WSL2 installations, leave `freebubbles watch --follow` or `freebubbles serve` running instead. Other terminals share its connection. Short commands open the engine only while they run. If the terminal that owns the connection stops, restart any other long-running command that was using it.

| Task | Command |
| --- | --- |
| Find conversation IDs | `freebubbles chats` |
| Read one conversation | `freebubbles history --chat "CHAT_ID"` |
| Search all chats | `freebubbles search --query "dinner"` |
| Find a contact | `freebubbles contacts --query "NAME"` |
| Resume watching after a saved position | `freebubbles watch --after NUMBER --follow` |

Replace `CHAT_ID` with an exact ID from `chats` and `NAME` with the name to find. For `NUMBER`, use the last `cursor` value you received. Without `--after`, `watch --follow` waits for the next message. Messages appear in insertion order, newest first for history and oldest first for watch. An import appends older messages as new rows, so watch can return them too.

## Send one-to-one text

Your shell history and process list can expose the recipient and text. To test, use `freebubbles handles` to find your own address. Replace `you@example.com` with that address before you run:

```sh
freebubbles send --address "you@example.com" --text "Test from Linux"
```

Review the destination and text in your terminal. Type the displayed request ID to confirm, or press **Enter** to cancel confirmation. You can use an email, an international number beginning with `+`, or a `mailto:` or `tel:` address. For an existing conversation, replace `CHAT_ID` in `freebubbles send --chat "CHAT_ID" --text "Test from Linux"`.

With `--json`, a noninteractive command, or MCP, the message waits for review. Replace `ID` with the request ID in `freebubbles approve ID` or `freebubbles deny ID`. Confirm your decision within five minutes. `accepted` means the engine confirmed the send, not that a recipient read it. If a request stays `sending` or `unknown`, check Messages before you try again.

Group sends, files, replies, and reactions are unavailable in live mode.

## Protect local data

The default session is in `~/.freebubbles/state`. The unencrypted message database and MCP credentials live under `~/.local/share/freebubbles`, or `FREEBUBBLES_HOME` if set. Keep both folders on a private, encrypted disk and out of shared backups. Use a separate `FREEBUBBLES_HOME` if the session or its registered addresses change.

Live MCP stays on loopback. For [remote access](connect.md#connect-to-live-messages-over-https), set both `--mode live` and `--origin` on a separate server behind an HTTPS proxy. Omitting the explicit mode still returns `local_only` after setup. The receiver service never starts a tunnel or an MCP listener.

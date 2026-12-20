# Use live messages on Linux

You need Node.js 24.13 or later on Linux x64 or ARM64. Signed-in sessions are tested on Ubuntu, Debian, and Arch. On Windows, use Ubuntu inside WSL2. Run all commands in that Linux shell. Native Windows is not supported. `freebubbles doctor` reports the detected platform, architecture, and `wsl2` flag.

Windows through WSL2 is experimental. Tests simulate WSL detection, but a full Windows sign-in hasn't been tested. WSL2 usually stops Ubuntu, including its systemd services, shortly after the last Ubuntu window closes. Nothing is received until Ubuntu runs again.

For a first sign-in, [get the code on a Mac](../README.md#get-the-code-on-a-mac), then [connect on Linux](../README.md#connect-on-linux). This guide covers other installation methods, optional imports, and everyday commands.

## Install the CLI

The CLI is the `freebubbles` command. Install it once per computer with one of these methods. Don't mix them on one computer.

| Method | What you get | Upgrade |
| --- | --- | --- |
| [Shell installer](#shell-installer) | The latest `main` branch | `freebubbles update` on Linux, or rerun the installer |
| [npm](#npm) | The numbered release on npm, currently 0.5.0 | `npm install -g --ignore-scripts freebubbles@latest` |
| [Homebrew](#homebrew) | The numbered release in the `whyyagswhy/tap` tap | `brew upgrade freebubbles` |
| [Release archive](#release-archive) | A fixed, checksummed release from GitHub | Download the next release |

After an npm, Homebrew, or archive upgrade, run `freebubbles update` on Linux to refresh the engine. Check the installed version with `freebubbles --version`. Version 0.5.0 predates that option. On 0.5.0, use `npm list -g freebubbles --depth=0`, `brew list --versions freebubbles`, or the `version` field in the `package.json` of a release archive or shell install.

### Shell installer

[The README installer](../README.md#install-freebubbles) runs this script. To read it before running it, download it first:

```sh
folder=$(mktemp -d) &&
curl -fsSL https://raw.githubusercontent.com/whyyagswhy/freebubbles/main/install.sh -o "$folder/install.sh" &&
less "$folder/install.sh"
```

Press **q** to exit. If you trust the script, run `bash "$folder/install.sh"`. It installs the `main` branch, not a numbered release.

The installer uses `~/.freebubbles/cli` and links `freebubbles` in `~/.local/bin`. If `~/.local/bin` isn't on your `PATH`, it adds one line under a `# freebubbles` comment to your shell's startup file: `~/.zshrc` for zsh, `~/.bashrc` for bash on Linux, `~/.bash_profile` for bash on macOS, a `conf.d` file for fish, or `~/.profile` otherwise. Open a new shell, or run `export PATH="$HOME/.local/bin:$PATH"` in this one. Check with `freebubbles --help`.

To remove the shell install, stop any foreground commands. If you enabled the timer or receiver, run `freebubbles update --no-auto` or `freebubbles service uninstall` respectively. Then run `bash ~/.freebubbles/cli/current/install.sh --uninstall`. This keeps your data, the Linux engine, and the `PATH` line. To delete those too, see [Sign out and remove everything](../README.md#sign-out-and-remove-everything).

### npm

```sh
npm install -g --ignore-scripts freebubbles
```

The package is [freebubbles on npm](https://www.npmjs.com/package/freebubbles). `--ignore-scripts` skips dependency install scripts, which freebubbles doesn't need. Remove it with `npm uninstall -g freebubbles`.

### Homebrew

```sh
brew install --formula whyyagswhy/tap/freebubbles
```

The formula lives in [whyyagswhy/homebrew-tap](https://github.com/whyyagswhy/homebrew-tap) and installs the same release archive. Remove it with `brew uninstall freebubbles`.

### Release archive

Each [GitHub release](https://github.com/whyyagswhy/freebubbles/releases) has a `freebubbles-VERSION.tar.gz` file. The release page lists its SHA-256 checksum. For 0.5.0:

```sh
folder=$(mktemp -d) && cd "$folder" &&
curl -fsSLO https://github.com/whyyagswhy/freebubbles/releases/download/v0.5.0/freebubbles-0.5.0.tar.gz &&
echo "60a7766e38ec798d2e3e67672991066705646697044c645787e90bf34ead13cb  freebubbles-0.5.0.tar.gz" | shasum -a 256 -c -
```

Look for `OK`. On Linux without `shasum`, use `sha256sum -c -` instead. In the same window, unpack it into a permanent folder, install its locked dependencies, and link the command:

```sh
mkdir -p ~/.local/opt ~/.local/bin &&
tar xzf "$folder/freebubbles-0.5.0.tar.gz" -C ~/.local/opt &&
cd ~/.local/opt/freebubbles &&
npm ci --omit=dev --ignore-scripts --no-audit --no-fund &&
ln -sf ~/.local/opt/freebubbles/bin/freebubbles ~/.local/bin/freebubbles &&
freebubbles --help
```

If `freebubbles` isn't found, add `~/.local/bin` to your `PATH`. To remove an archive install, run `rm -rf ~/.local/opt/freebubbles ~/.local/bin/freebubbles`.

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

The code contains this Mac's hardware identifiers, including its serial number, hardware UUID, and network (MAC) address. The Linux engine registers with Apple as this Mac, so tell the Mac's owner before you use it. Treat the code like a password. To remove freebubbles from the Mac afterwards, see [Remove freebubbles from a Mac](../README.md#remove-freebubbles-from-a-mac).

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

Review the destination and text in your terminal. The request looks like this, with your own addresses and a new ID each time:

```text
{
  "mode": "live",
  "id": "7e349d94-91cc-4ea4-b8fa-cdbe1eea0ae7",
  "action": {
    "kind": "direct",
    "address": "you@example.com",
    "text": "Test from Linux",
    "account": "471f4b92…",
    "sender": "mailto:you@example.com",
    "destination": {
      "members": [
        "mailto:you@example.com"
      ]
    }
  },
  "expires": 1797734766559,
  "state": "pending",
  "result": null
}
Type the exact request ID to confirm, or press Enter to cancel:
```

Check `destination` and `text`. To send, type the `id` value exactly, here `7e349d94-91cc-4ea4-b8fa-cdbe1eea0ae7`, and press **Enter**. You can copy and paste it. To skip sending now, press **Enter** on an empty line. Nothing is sent, but the request stays pending until it expires. To reject it now, run `freebubbles deny ID` with the same `id`. `expires` is the deadline in milliseconds since 1970, five minutes after the request. You can use an email, an international number beginning with `+`, or a `mailto:` or `tel:` address. For an existing conversation, replace `CHAT_ID` in `freebubbles send --chat "CHAT_ID" --text "Test from Linux"`.

With `--json`, a noninteractive command, or MCP, the message waits for review. Replace `ID` with the request ID in `freebubbles approve ID` or `freebubbles deny ID`. Confirm your decision within five minutes. `accepted` means the engine confirmed the send, not that a recipient read it. If a request stays `sending` or `unknown`, check Messages before you try again.

Group sends, files, replies, and reactions are unavailable in live mode.

## Protect local data

The default session is in `~/.freebubbles/state`. The unencrypted message database and MCP credentials live under `~/.local/share/freebubbles`, or `FREEBUBBLES_HOME` if set. Keep both folders on a private, encrypted disk and out of shared backups. To sign out and delete them, see [Sign out and remove everything](../README.md#sign-out-and-remove-everything). Use a separate `FREEBUBBLES_HOME` if the session or its registered addresses change.

Live MCP stays on loopback. For [remote access](connect.md#connect-to-live-messages-over-https), set both `--mode live` and `--origin` on a separate server behind an HTTPS proxy. Omitting the explicit mode still returns `local_only` after setup. The receiver service never starts a tunnel or an MCP listener.

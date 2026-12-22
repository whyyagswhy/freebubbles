# Use live messages on Linux

You need Node.js 24.13 or later on Linux x64 or ARM64. Signed-in sessions are tested on Ubuntu, Debian, and Arch. On Windows, use Ubuntu inside WSL2. Run all commands in that Linux shell. Native Windows is not supported. `freebubbles doctor` reports the detected platform, architecture, and `wsl2` flag.

Windows through WSL2 is experimental. Tests simulate WSL detection, but a full Windows sign-in hasn't been tested. WSL2 usually stops Ubuntu, including its systemd services, shortly after the last Ubuntu window closes. Nothing is received until Ubuntu runs again.

For a first sign-in, [get the code on a Mac](../README.md#get-the-code-on-a-mac), then [connect on Linux](../README.md#connect-on-linux). This guide covers other installation methods, optional imports, and everyday commands.

## Install the CLI

The CLI is the `freebubbles` command. Install it once per computer with one of these methods. Don't mix them on one computer.

| Method | What you get | Upgrade |
| --- | --- | --- |
| [Shell installer](#shell-installer) | The latest `main` branch | `freebubbles update` on Linux, or rerun the installer |
| [npm](#npm) | The latest numbered release on npm | `npm install -g --ignore-scripts freebubbles@latest` |
| [Homebrew](#homebrew) | The numbered release in the `whyyagswhy/tap` tap | `brew upgrade freebubbles` |
| [Release archive](#release-archive) | A fixed, checksummed release from GitHub, currently 0.5.2 | Download the next release |

After an npm, Homebrew, or archive upgrade on Linux, run `freebubbles update` to update the installed engine and restart an active receiver. Check the installed version with `freebubbles --version`. Version 0.5.0 predates that option. On 0.5.0, use `npm list -g freebubbles --depth=0`, `brew list --versions freebubbles`, or the `version` field in the `package.json` of a release archive or shell install.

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

Each [GitHub release](https://github.com/whyyagswhy/freebubbles/releases) has a `freebubbles-VERSION.tar.gz` file. The release page lists its SHA-256 checksum. For 0.5.2:

```sh
folder=$(mktemp -d) && cd "$folder" &&
curl -fsSLO https://github.com/whyyagswhy/freebubbles/releases/download/v0.5.2/freebubbles-0.5.2.tar.gz &&
echo "b030c582adb1448e551885b24d1cbe8eec683dd9627c4ccb02da0e9d1b070b0c  freebubbles-0.5.2.tar.gz" | shasum -a 256 -c -
```

Look for `OK`. On Linux without `shasum`, use `sha256sum -c -` instead. In the same window, unpack it into a permanent folder, install its locked dependencies, and link the command:

```sh
mkdir -p ~/.local/opt ~/.local/bin &&
tar xzf "$folder/freebubbles-0.5.2.tar.gz" -C ~/.local/opt &&
cd ~/.local/opt/freebubbles &&
npm ci --omit=dev --ignore-scripts --no-audit --no-fund &&
ln -sf ~/.local/opt/freebubbles/bin/freebubbles ~/.local/bin/freebubbles &&
freebubbles --help
```

If `freebubbles` isn't found, add `~/.local/bin` to your `PATH`. To remove an archive install, [check the link and extracted files first](../README.md#sign-out-and-remove-everything).

## Update the CLI and engine

If you used the shell installer, `freebubbles update` fetches the CLI from your tracked branch (`main` by default). On Linux, it also updates an installed engine. A matching runtime stays in place when only the adapter changes. A new runtime version or missing components can require a full download. An archive-only update does not install the engine.

The update keeps your session and message store. It preserves the receiver's saved settings when updating its executable. Restart any foreground `serve` or `watch` commands after an update.

The shell installer supports an optional daily update check on Linux with systemd. Run `freebubbles update --auto` to enable it, or `freebubbles update --no-auto` to remove the timer. The check needs GitHub access from the user service. It skips the download if the installed revision already matches the tracked branch. No automatic checks run by default.

## Choose a setup path

Setup checks for a saved account in the selected state directory. The default is `~/.freebubbles/state`. If there is no account on Linux, the CLI opens its first-time sign-in wizard. Keep account details, passwords, verification codes, and the output of `freebubbles setup --hardware-only` out of chat, shell history, and logs.

### Get an activation code on a Mac

`freebubbles setup --hardware-only` reads this Mac's hardware details and prints the activation code. On a Mac without a saved account, plain `freebubbles setup` prints instructions to run `freebubbles setup --hardware-only` rather than exporting the code automatically. Paste the code into `freebubbles setup` on one Linux machine.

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
- **History:** Answer yes or run `freebubbles setup --history` to download Messages in iCloud: iMessage and SMS chats, text, reactions, group events and attachment details. Setup reports the number of new rows in `imported_chats` and `imported_messages`, plus `imported_events` and `imported_attachments` when there are any. Rerunning the import skips existing messages. `--no-history` skips the question and leaves local history alone.

To import only contacts later, run `freebubbles setup --contacts --no-history`. For history alone, run `freebubbles history import`.

### Unlock Messages in iCloud

Messages in iCloud is end-to-end encrypted. The box can read it only after iCloud Keychain trusts it. At the end of the first sign-in, freebubbles joins this box to iCloud Keychain, as the OpenBubbles app does. It creates a random six-digit passcode for this box and saves it in `keychain-passcode` in the state directory (owner-only, mode 0600). You don't type it anywhere. Keep it private, like any device passcode. A new passcode replaces that file only after Apple confirms the join. Until then it waits in `keychain-passcode.pending`. Setup reports the result in `keychain`: `joined`, `needs_unlock`, or `unavailable`. When the box did not join, `keychain_reason` holds a short code such as `circle_over`, `token_missing`, `circle_declined` or `exception:ClassName`, with no secrets or account data. `freebubbles status` and `freebubbles doctor` show the same state, the reason and the next step.

Joining iCloud Keychain is a security change. The box then holds keys that also protect your saved passwords. freebubbles never reads or exposes passwords.

If setup or status reports `needs_unlock`, or a history import reports `history_locked`, run this yourself in a private terminal:

```sh
freebubbles history unlock
```

It lists the trusted devices on your Apple Account by number and name and asks once for the unlock passcode of the one you choose. That is the code you type to unlock the iPhone, iPad or Mac, not your Apple ID password or a verification code. The passcode is hidden as you type and never appears in arguments, output or logs. Apple limits wrong attempts, so check the passcode first. When it reports `"unlocked": true`, run `freebubbles history import`. A failed unlock prints the error below and, when known, a `reason` code.

Agents and MCP clients cannot run this step. An agent that sees `needs_unlock` asks the owner to run `freebubbles history unlock` in a private terminal, then runs `freebubbles history import` after the owner confirms the unlock.

| Error | What to do |
| --- | --- |
| `wrong_passcode` | Run the command again and enter the passcode you use to unlock that device. |
| `keychain_proximity` | Your trusted device didn't approve the box. Use the passcode of one of your devices instead. |
| `keychain_token_missing` | Check that iCloud Keychain and Messages in iCloud are on, wait a few minutes, then try again. |
| `no_trusted_devices` | Set a passcode on an iPhone, iPad or Mac signed in to the same Apple Account. |
| `keychain_unavailable` | Turn on iCloud Keychain (Passwords) on your iPhone. Sending and receiving work without it. |

### Import history

```sh
freebubbles history import [--attachments] [--since 2024-01-31]
```

The import pages through iCloud and saves its place after every page in the store. If it stops, run the same command again to continue where it left off. Nothing appears in `chats` or `history` until the whole download finishes. If a resumed import fails at the same place twice, the next run starts over. Only one import runs per store at a time. A second one stops with `import_busy`.

- `--since DATE` skips messages and events older than the date. A later run without `--since` adds them.
- `--attachments` also downloads the files into `openbubbles/attachments` in the data directory, with mode 0600 and names derived from the iCloud record, never from the sender's file name. Downloads resume too. Files that fail are listed in `failed_attachments` and retried on the next run. Attachments can take a lot of space, so check free disk space first.

Imported rows use the same fields as live messages. `service` is `imessage` or `sms`. A tapback is a row with `reaction` (such as `like`, or `-like` when removed) and `reply_to` set to the message it reacts to, and `message` lists it under `reactions`. `files` lists each attachment's name, MIME type, size and part. Group renames and membership changes from iCloud appear in `freebubbles events`.

The import does not upload messages, delete cloud duplicates, or apply cloud deletions locally. The underlying iCloud client can create a missing storage zone when opening it. Freebubbles checks for existing Messages storage before requesting pages. If an import reports `history_empty`, check that Messages in iCloud is on for your iPhone.

## Keep receiving messages

For a background receiver on Linux with systemd, run these commands after setup:

```sh
freebubbles service install
freebubbles service status
```

This starts a systemd **user** service. It receives messages without publishing an MCP endpoint. It discards watch output so message text stays out of the journal. The unit saves `FREEBUBBLES_HOME`, `FREEBUBBLES_ENGINE`, and `XDG_CONFIG_HOME` if set. Run `freebubbles service install` again after changing those paths or the executable. A changed unit restarts an active receiver. Reconnect foreground commands that shared it.

To start at boot without logging in, review `loginctl enable-linger "$USER"` with your administrator. That setting affects all your user services. `freebubbles service uninstall` removes the receiver without deleting messages. Disable automatic updates separately.

Without a systemd user manager, leave `freebubbles watch --follow` or `freebubbles serve` running instead. If that terminal closes, commands sharing its connection reconnect or start the engine themselves.

`chats`, `chat`, `history`, `message`, `events`, `search`, `contacts`, and `watch` without `--follow` show what's already stored. They work without starting the engine. **Without a receiver, the store may be out of date.** Use `status` to check the live connection. Use `watch --follow` to receive new messages.

The receiver retries busy writes in order. While storage is busy, it holds up to 128 messages in memory and queues overflow in a temporary SQLite database up to 64 MiB. If the queue fills, the receiver saves what it holds and restarts the engine, which then delivers the rest again. If the disk is full, it keeps the message and tries again until there is space. It skips an invalid message and keeps running. A skipped event is not acknowledged, so the engine delivers it again at the next start. `status --json` reports `skipped_events` for the current receiver.

The receiver stays up when the engine stops or this machine is offline, and starts the engine again after 1 to 30 seconds. Meanwhile stored messages stay readable, and `status` says what is wrong. Let imports finish before restarting or updating.

| Task | Command |
| --- | --- |
| Find conversation IDs | `freebubbles chats` |
| Read one conversation | `freebubbles history --chat "CHAT_ID"` |
| Inspect a message | `freebubbles message --chat "CHAT_ID" --target "MESSAGE_ID"` |
| Read stored live events | `freebubbles events --chat "CHAT_ID" --after NUMBER` |
| Search all chats | `freebubbles search --query "dinner"` |
| Find a contact | `freebubbles contacts --query "NAME"` |
| Resume watching after a saved position | `freebubbles watch --after NUMBER --follow` |

Replace `CHAT_ID` with an exact ID from `chats` and `NAME` with the name to find. For `NUMBER`, use the last `cursor` value you received. Without `--after`, `watch --follow` waits for the next message. `history` and `search` return messages ordered by message timestamp (newest first), even after a later history import. `watch` follows the local store's ascending insertion sequence (`seq`), oldest first, so a later import appends older messages with new sequence numbers that `watch` can still emit.

Use a message ID from `history` as `MESSAGE_ID`. `message` (`get_message` in MCP) shows stored parts, effects, active reactions, and events for the message. File entries describe attachments (name, type, size and `part` number) without exposing their download information or bytes. Use the `part` number to save one with `download`. The `delivered` and `read` fields show receipt timestamps when available.

`events` (`list_events` in MCP) lists stored events such as edits, retractions, and chat changes. Omit `--chat` for all chats. Typing events are hidden unless you pass `--kind typing`. Start with `--after 0`, then use the last non-null event cursor for the next page. Event cursors and `watch` cursors are separate. `watch` reports message insertions, not changes to existing rows.

## Send a text, SMS or group message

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

### SMS through your iPhone

Add `--service sms` to `send` to relay a text through an iPhone that is signed in to the same Apple ID with Text Message Forwarding enabled. The iPhone sends it over its carrier. SMS needs phone numbers, a plain text body, and no group name.

```sh
freebubbles send --address "+15550100001" --service sms --text "Running late"
```

`result.sms` in the request reports the iPhone's answer: `sent`, `failed` (request state `failed`) or `pending` when no answer arrived within 60 seconds. `get_message` shows it as `sms.sent`. A late answer attaches to your most recent unconfirmed SMS from the previous ten minutes. Check `get_message` before you retry a `pending` text.

### Group messages

```sh
freebubbles send --member "+15550100001" --member "friend@example.com" --title "Picnic" --text "Hello all"
freebubbles send --chat "group:CHAT_ID" --text "Hello again"
```

`--member` needs at least two other addresses, never your own. It makes a new iMessage group each time and reports its chat ID in `result.chat`. Use that ID to send again. An iMessage group chat can be reused only when its chat ID is `group:` followed by a UUID, as for groups seen in live iMessage traffic. A chat imported from history or a text group has no such ID. Add `--service sms` to send an unnamed text group to phone numbers. Reuse it with its `group:` chat ID and `--service sms`. MCP uses `propose_groupsend` with the same fields, and `propose_direct` and `propose_message` take the same `service`.

## Reply, react, mark read and show typing

Each of these queues the same owner-reviewed request as a text. Replies work in one-to-one and iMessage group chats. Tapbacks, read receipts and typing work only in one-to-one chats. SMS takes none of them. Use IDs from `chats` and `history`. Nothing is sent until the owner approves. `accepted` means the engine accepted the send, not that the other person saw it.

| Do this | CLI | MCP tool |
| --- | --- | --- |
| Reply to a message | `freebubbles send --chat CHAT_ID --text TEXT --reply-to MESSAGE_ID [--reply-part PART]` or `freebubbles reply --chat CHAT_ID --target MESSAGE_ID --text TEXT` | `propose_message` with `reply_to`, or `propose_reply` |
| Add a tapback | `freebubbles tapback --chat CHAT_ID --target MESSAGE_ID --reaction love` | `propose_tapback` |
| Use any emoji | `freebubbles tapback --chat CHAT_ID --target MESSAGE_ID --reaction emoji --emoji EMOJI` | `propose_tapback` with `emoji` |
| Remove your tapback | Add `--remove` to the same command | `remove: true` |
| Mark messages read | `freebubbles read --chat CHAT_ID [--target MESSAGE_ID]` | `propose_read` |
| Show or clear typing | `freebubbles typing --chat CHAT_ID [--stop]` | `propose_typing` |

Tapbacks are `love`, `like`, `dislike`, `laugh`, `emphasize`, `question`, or `emoji`. Add `--part N` to react to part N of a message. Stickers and app reactions are not supported. A reply without `--reply-part` quotes the whole first text part of the message.

`read` sends a read receipt for `--target`, or for the latest message you received when you omit it. It also marks that message and your earlier received messages in the chat as read in the local store, so `read` in `message` and `history` shows when you marked them. For messages you sent, `read` and `delivered` show when the other person's receipts arrived. Sending a read receipt tells the other person you read the chat.

Typing indicators are not stored. Incoming typing is stored as `typing` events. `events` hides them by default. Use `events --kind typing` (`list_events` with `kind: "typing"`) to read them. `--kind` accepts any other event kind too, such as `rename_message`.

Demo mode simulates replies and tapbacks. Read receipts and typing are live only.

## Send and save files

Stage the files first, then review the request in your terminal like any other send. Files are copied into the local store when staged, so later edits to the originals do not change what is sent:

```sh
freebubbles send --chat "CHAT_ID" --file "$HOME/photo.png" --file "$HOME/notes.pdf" --text "Optional caption"
```

`--file` works with `--chat`, `--address` or `--member`, but not with `--service sms`. It repeats up to 10 times. Each file must be an existing regular file up to 25 MiB. You can omit `--text`. The review shows each file's name, size and SHA-256 digest. After approval, freebubbles uploads the bytes to Apple's attachment service and sends them in the same message, so a failed upload sends nothing. An assistant cannot read your disk. Stage first with `freebubbles stage PATH`, then give it the `digest` and a display `name` through `propose_message`, `propose_direct` or `propose_groupsend` in the `files` list. Names with `/` or `\` are rejected.

To save an attachment, find its `part` number in `message` or `history` output, then run:

```sh
freebubbles download --chat "CHAT_ID" --target "MESSAGE_ID" --part 2 --out "$HOME/Downloads/photo.png"
```

The command prints the name, type, size and saved path. It never prints download pointers or file contents. It refuses `..` in paths, existing files (including symbolic links) and anything over 100 MiB. The new file is readable only by you (mode 0600). Over MCP, `save_attachment` needs write access and `out` is relative to `downloads` inside the freebubbles data folder. Absolute paths and links that leave that folder are refused. Treat saved files as untrusted: open them only if you trust the sender.

## Protect local data

The messaging session defaults to `~/.freebubbles/state`. The unencrypted message store and MCP credentials are under `~/.local/share/freebubbles` or `FREEBUBBLES_HOME`. Use private, encrypted local storage. Keep both out of shared backups.

On recognized local filesystems with SQLite 3.51.3 or newer, readers can keep working during imports. Older Node builds, including 24.13.0, can bundle SQLite versions affected by the [WAL reset bug](https://sqlite.org/wal.html#the_wal_reset_bug). New stores on those builds keep the rollback journal. Readers can then wait for a writer or time out. Use a current Node release on every process sharing a store.

**A new `FREEBUBBLES_HOME` is not a new session.** Without saved settings or an explicit `--state`, setup uses the default state directory, even if it already contains another account. For a different account, select both a separate `FREEBUBBLES_HOME` and a different private `--state` directory before importing.

An address change keeps your history when at least one registered address still matches. On the first live connection after upgrading from 0.5.1, connect with the previous set of addresses. Older stores recorded only a fingerprint of the whole set. If no match can be verified, `session_changed` prevents mixing accounts. You can still read stored messages. Restore the previous addresses before reconnecting.

See [Sign out and remove everything](../README.md#sign-out-and-remove-everything) before removing local data.

Live MCP stays on loopback. For [remote access](connect.md#connect-to-live-messages-over-https), set both `--mode live` and `--origin` on a separate server behind an HTTPS proxy. Omitting the explicit mode still returns `local_only` after setup. The receiver service never starts a tunnel or an MCP listener.

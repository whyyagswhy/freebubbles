# Reference

## History

- Old messages import in the background after setup. `freebubbles status` shows the state.
- Later, the background service also fetches what Apple did not deliver live, such as messages from while this machine was offline. It does so after each reconnect and at least once an hour. This needs Messages in iCloud, so while old messages are locked or skipped, such messages can be missing.
- `freebubbles history unlock` lets this machine read Messages in iCloud, if setup could not. It asks for the passcode that unlocks one of your Apple devices, not your Apple ID password or a verification code. Only you can run it.
- `freebubbles history import` downloads Messages in iCloud now. It resumes after an interruption.
- `--since 2024-01-31` skips older messages. `--attachments` also downloads files. A file that fails does not stop the others, and the next import tries it again.
- `freebubbles setup --contacts --no-history` imports only contacts.
- For some old messages iCloud does not say which group they are from. They are in chats of their own, marked "old messages, members unknown" (`history_only` in JSON). You can read and search them, but nothing can be sent there. `unplaced_items` and `unplaced_chats` in `freebubbles status` count them. They move to their group by themselves once iCloud or a new message shows which one it is.
- `undecrypted_messages` in `freebubbles status` counts messages of the last 30 days that Apple delivered but this machine could not decrypt. iCloud can still bring them.
- Setup joins this machine to iCloud Keychain, because Apple encrypts Messages in iCloud with it. freebubbles does not read your saved passwords.

| Error | Fix |
| --- | --- |
| `wrong_passcode` | Enter the passcode that unlocks the chosen device. |
| `no_trusted_devices` | Set a passcode on an iPhone, iPad or Mac that uses the same Apple Account. |
| `keychain_unavailable` | Turn on iCloud Keychain (Passwords) on the iPhone. |
| `keychain_token_missing` | Turn on Messages in iCloud, wait a few minutes, then try again. |
| `history_empty` | Turn on Messages in iCloud on the iPhone. |

## Large results

- `chats --unread` returns the unread messages of all chats as `[time, from, text]`, oldest first. A fourth value has the message ID with its files, or `truncated` if the text is cut. `message ID` shows such a message in full.
- `chats --unread`, `read` and `search` stop before 45,000 characters of `--json`, because agent apps refuse or hide larger results. `older` then leads to the rest (`--before`). In a chat, it leads to earlier messages (`read CHAT --before`), and `left_out` counts them.
- If a chat gets a new message while you page through `chats --unread`, it moves to the top. Start again without `--before` to see it.
- `read` takes a `--limit` of up to 500, the others up to 100.

## Wake a command on new messages

`freebubbles on-message -- COMMAND ARGS` stores one command. The background service runs it with `{"messages": [...], "cursor": N}` on stdin. Messages that arrive during a run wait for the next one. A run that exits with an error is tried three times. `freebubbles on-message` shows the command and its last error, and `--off` removes it. Only the owner can set it. After a restart, the command can get the same messages again, so check their `id`.

## SMS

SMS and MMS go through your iPhone, with text, photos and files.

1. On the iPhone, sign in with the same Apple ID and open **Settings**, **Apps**, **Messages**, **Text Message Forwarding**.
2. Turn on this machine. Its name usually starts with `Mac-`.
3. Run `freebubbles status`. `sms` is `on` once the iPhone enables it, a text is forwarded, or an SMS is confirmed. `sms_next` says what is missing. SMS is optional.

A chat whose last message was SMS is answered as SMS. So is a list of numbers that already has an SMS group. Add `--sms` to start one with a phone number, or a list of numbers, without iMessage. SMS has no reactions, typing or replies. If the iPhone has not confirmed a text, its state is `unconfirmed` with `sms: pending`. The same request changes to `sent` or `failed` when the iPhone answers. Check `freebubbles request ID` instead of sending it again.

## Photos and files

- `send` takes up to 10 files of 25 MiB each. `download` saves files up to 100 MiB and never overwrites one.
- An iPhone HEIC photo is saved with a JPEG copy next to it (`jpeg` in the result). A Live Photo is saved with its video (`video`), unless it came from the iCloud import.

## Groups

- Name the people to start a group or to reach the one you already have: `freebubbles send "Sam Lee, Jo Park" "Lunch?"`. `--title` names a new group.
- Groups and SMS chats have no read receipts. `mark-read` there only updates your own devices.
- A send to a group goes to the people named in its newest live message, or to the people iCloud names if no live message came yet. If the known joins and leaves do not fit that list, or iCloud names other people and nothing says why, the send stops with `members_unknown` until the next message arrives in that group.

## Archives

To read an old export without an Apple account, import it and add `--mode offline` to each command:

```sh
freebubbles --mode offline import-db ./chat.db
freebubbles --mode offline search "map"
```

`import-db` reads a copy of a Mac's `chat.db`. Make the copy with `sqlite3 ~/Library/Messages/chat.db ".backup chat.db"`, because a plain `cp` can miss recent messages. `import-imsg` reads an [imsg](https://github.com/openclaw/imsg) history export.

## Where data lives

- `~/.freebubbles/state` holds the Apple session. Anyone who copies it can send as you.
- `~/.freebubbles/state-before-209` is the session as version 0.6.3 or older left it. Versions up to 0.6.3 cannot read the current one. Delete the copy when you do not want to go back.
- `~/.local/share/freebubbles` holds the messages in plain text. `FREEBUBBLES_HOME` changes the location.

For a second Apple account, use a separate `FREEBUBBLES_HOME` and a separate `freebubbles setup --state PATH`.

## Go back to version 0.6.3

**Going back can lose messages without warning.** The newer engine registers with Apple and can receive messages in a format (`pair-tetra`) that 0.6.3 does not appear to support. Restoring the files does not undo that registration. Keep the newer state until you have checked delivery both ways. You may need to sign in again.

1. Turn off daily updates with `freebubbles update --no-auto`. Stop the background service and every other freebubbles command.
2. Install version 0.6.3, for example with `npm install -g freebubbles@0.6.3`. If the service ran another copy of freebubbles, run `freebubbles service install` with this one after step 3.
3. Choose the copy from before the update, not just the highest numbered one. Check that it belongs to the right account and is complete. With a custom `--state` folder, substitute its path below.

   ```bash
   state=$HOME/.freebubbles/state
   copy=$state-before-209
   test -f "$copy/account.plist" && test -f "$copy/hw_info.plist" &&
     restore=$(mktemp -d -- "$state-restore.XXXXXXXX") &&
     cp -aT -- "$copy" "$restore/old" &&
     mv -T -- "$state" "$restore/new" &&
     mv -T -- "$restore/old" "$state"
   ```

   If interrupted, keep the receiver stopped. If the state directory is absent, the copy is complete: finish the last `mv` in the same shell. Otherwise, check which state is in place before trying again. The newer state is in `$restore/new` once the first `mv` succeeds.
4. Start the receiver again. Check new messages in both directions on the other device. A connected status or an accepted send alone does not prove delivery.

Stored messages, cursors and iCloud import progress stay in the store. Changes to the sign-in since the update, including a later `freebubbles history unlock`, do not carry over. Repeat those steps if needed.

## Sign out and remove everything

1. Remove the program. For the script install, run `bash ~/.freebubbles/cli/current/install.sh --uninstall`. It also removes the background service and the daily update. For the others, run `freebubbles service uninstall` first, then `npm uninstall -g freebubbles` or `brew uninstall freebubbles`.
2. Back up what you want to keep. Then look inside `~/.freebubbles` and `~/.local/share/freebubbles` and delete the freebubbles files. `FREEBUBBLES_HOME` is a parent folder and a custom `--state` folder is private, so either one can hold unrelated files. Leave those in place.
3. At [account.apple.com](https://account.apple.com), open **Devices** and remove this sign-in. It can look like the Mac that made the code.

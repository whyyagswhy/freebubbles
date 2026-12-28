# Reference

## Commands

The shell commands and the MCP tools do the same things. `freebubbles --help` lists every command, and `freebubbles help COMMAND` lists its options.

| Command | MCP tool | What it does |
| --- | --- | --- |
| `status` | `get_status` | Connection, last live message, history, send access and the next step |
| `chats [QUERY] [--unread]` | `list_chats` | Chats with people, last message and unread count. `--unread` adds the unread messages |
| `read CHAT` | `read_chat` | Messages in one chat. `--around ID` shows what came before and after one |
| `search [QUERY]` | `search_messages` | Search in texts and file names. `--has photo` or `--has file` needs no words |
| `contacts QUERY` | `find_contact` | Phone numbers and emails for a name. Letter case and accents do not matter, as in `send` |
| `message ID` | `get_message` | One message in full, with [the replies to it](#replies-and-reactions) |
| `wait` | `wait_for_messages` | Returns when a message arrives |
| `send TO TEXT` | `send_message` | Text, reply, files, SMS or group |
| `react MESSAGE REACTION` | `react` | Tapback or emoji, also [on one of several photos](#replies-and-reactions) |
| `mark-read CHAT` | `mark_read` | Marks a chat read. In a one-to-one iMessage chat the other person sees a read receipt |
| `typing CHAT` | `set_typing` | Typing indicator |
| `download MESSAGE` | `save_attachment` | Saves a file |
| `request ID` | `get_request` | State of a send, including an interrupted attempt, and when it was delivered and read |

For example:

```sh
freebubbles chats --unread
freebubbles read "Sam Lee" --since 2d
freebubbles search "flight number" --from "Sam Lee"
freebubbles search --has file --from "Jo Park" --since 2026-01-03 --until 2026-01-03
freebubbles send "Sam Lee" "Landing at 6. Want dinner?"
freebubbles wait --timeout 45
```

By default, `wait` starts from now. The terminal shows `Cursor: N` even if no messages arrive. Run `freebubbles wait --after N` with that number to include messages that arrived between waits.

## Connection

`status`, an empty `wait` and `chats --unread` tell a quiet time from an outage:

- `problem` says what keeps new messages from arriving: no connection to Apple, an ended sign-in, a full disk, or nothing that receives. Without it, freebubbles knows of nothing wrong, so an empty result most likely means that nobody wrote.
- `problem_since` is when that began. It stays the same through retries, restarts and a changed reason until messages can arrive again, so an agent can tell its owner once. It is left out if nobody recorded the start.
- When the connection to Apple is down, `wait_for_messages` and `wait --json` include `next` on an empty result: check the machine's network if the outage lasts more than a few minutes. No new setup is needed.
- On Linux, freebubbles looks every 15 seconds for the connection of the engine to Apple's push service (port 5223). It counts as lost once it is missing for a minute. A connection that hangs can take the engine over a minute more to notice. An open connection does not prove that a message was delivered.

freebubbles sends no warning by itself, and does not start the `on-message` command for an outage or for the old messages that come back after it.

### After an outage

Apple delivers some messages live once the connection is back. Those are unread as usual. Others only come back with the next catch-up from iCloud. `chats --unread` lists these in `outages`, apart from the unread ones. They may already have been read on your phone. Each outage has:

| Field | Meaning |
| --- | --- |
| `since`, `until` | When it began and ended. `since` is the same as `problem_since` was, so it identifies the outage |
| `recovery` | `done`: a catch-up worked after it ended. `waiting`: none has finished yet. `unknown`: nobody can tell, because catch-up fails or is stale, old messages are locked or skipped, or old messages were first imported after it began |
| `messages`, `chats` | With `done`, how many messages came back, and for each chat the count and the `last` one with its `id`. `more_chats` counts chats that did not fit |
| `last_added` | Grows when a later catch-up brings more for the same outage |

- An outage stays in the list for a week after its catch-up, for every client, so an answer that got lost can be asked for again. Reading it changes nothing. Whoever tells the owner remembers `since`.
- A message counts by the time it was sent: from `since` on and before `until`. If it also arrives live, even later, it is unread instead and no longer counted here. Reactions and your own messages do not count.
- An outage that nothing came back from is not listed. That does not prove that nobody wrote: iCloud can be late, and it does not have every message. One that lasted less than a minute is listed only if something came back.
- Only outages that freebubbles noticed count. While the machine or the service is off, nobody notices one, unless it had begun before. `read CHAT --since` shows what came back from such a time.
- With `QUERY`, only chats that match count. If there are many outages, the older ones have counts only, and `older_outages` counts what is not listed. Pages after the first (`--before`) do not repeat the list.

## History

- Old messages import in the background after setup. `freebubbles status` shows the state.
- Later, the background service also fetches what Apple did not deliver live, such as messages from while this machine was offline. It does so after each reconnect and at least once an hour. This needs Messages in iCloud, so while old messages are locked or skipped, such messages can be missing.
- `freebubbles setup --no-history` stops both. `freebubbles setup --history` or `freebubbles history import` turns them on again. The last choice counts, also after a restart. An import that is already running can still finish, and messages that were imported stay.
- `catch_up` in `freebubbles status` says how that goes: `done`, `running`, `waiting` for the first one, `failed`, or `stale` if none worked for three hours. `last_catch_up` is when the last one that worked began, and `catch_up_failing_since` when they began to fail. `history` stays `imported` meanwhile, because it only says that old messages came once. While `catch_up` is `failed` or `stale`, `chats --unread` has it too.
- `freebubbles history unlock` lets this machine read Messages in iCloud, if setup could not. It asks for the passcode that unlocks one of your Apple devices, not your Apple ID password or a verification code. Only you can run it.
- `freebubbles history import` downloads Messages in iCloud now. It resumes after an interruption.
- If iCloud sends a file name after the message, a later import makes the name searchable even if the sender edited the caption.
- `--since 2024-01-31` skips older messages. `--attachments` also downloads files. A file that fails does not stop the others, and the next import tries it again. If iCloud lists a checksum, the file must match it. Older imports get their checksums with the next `freebubbles history import`. A saved file opens from disk later, unless it was changed. If iCloud lists the same file again as a new record, `download` and the next import with `--attachments` also try that one, and keep the record that worked.
- If someone unsends a file while it downloads, the import counts it as neither downloaded nor failed. It keeps existing copies and files that other messages still use.
- If an import is killed after a file arrived but before that was recorded, the file on disk is used if it matches the checksum that iCloud lists for it. If iCloud lists none, a complete file cannot be told from a partial one, so it is downloaded again. The same photo can also arrive live after the import saved it. Then the saved file opens without a download if it gives exactly the signature in the live message. If it does not, the live copy has to download.
- `freebubbles setup --contacts` imports your iCloud Contacts again, for example after you add someone. It replaces the local contact list. Do not add `--no-history`: it also stops the import of old and missed messages.
- For some old messages iCloud does not say which group they are from. They are in chats of their own, marked "old messages, members unknown" (`history_only` in JSON). You can read and search them, but nothing can be sent there. `unplaced_items` and `unplaced_chats` in `freebubbles status` count them. They move to their group by themselves once iCloud or a new message shows which one it is.
- If someone renamed a group while you were offline, the import uses the new name when the group record and the latest rename agree. An older rename cannot replace a newer live name.
- Setup joins this machine to iCloud Keychain, because Apple encrypts Messages in iCloud with it. freebubbles does not read your saved passwords.

| Error | Fix |
| --- | --- |
| `wrong_passcode` | Enter the passcode that unlocks the chosen device. |
| `no_trusted_devices` | Set a passcode on an iPhone, iPad or Mac that uses the same Apple Account. |
| `keychain_unavailable` | Turn on iCloud Keychain (Passwords) on the iPhone. |
| `keychain_token_missing` | Turn on Messages in iCloud, wait a few minutes, then try again. |
| `history_empty` | Turn on Messages in iCloud on the iPhone. |

## Contact names

Setup imports the names from iCloud Contacts once. After that, freebubbles does not read them again unless you ask for it, once with `freebubbles setup --contacts` or every day:

- `freebubbles contacts --auto` keeps the names current, so your agent knows someone you saved on your phone. It reads your iCloud Contacts at once, and then the background service does so about once a day. That is the whole list with names, phone numbers and emails. It is off until you run this yourself in a terminal. Run it again to refresh at once.
- `freebubbles contacts --no-auto` stops it. The names on this machine stay. `freebubbles setup --no-contacts` stops it too.
- Each refresh replaces the local contact list, so a person you renamed or deleted also changes here. If the daily refresh fails or returns no names, the list stays as it is, and the background service tries again after four hours or more. Only `setup --contacts` accepts an empty list, and then removes the names.
- While it is on, `freebubbles status` has `contact_refresh: daily`, and `last_contact_refresh` is when names last came.
- A refresh lets a send that has started finish first. A send that starts during a refresh waits until iCloud has answered. If that takes longer than about 20 seconds, the send stops with `engine_busy` and nothing goes out, so you can send it again. Reading and searching do not wait.

## Who is still waiting

`chats --unread` shows what you did not open. `chats` also shows what you opened and did not answer. Its `last` has the newest message of each chat, with these facts:

| In `last` | Meaning |
| --- | --- |
| `id` | The ID for `react` and `--reply-to` |
| `from` | Who wrote it. `me` is always you. A contact that you saved as "me" shows as a phone number or email |
| `my_reaction` | Your reaction to it. It goes away when you remove the reaction, or when a newer message comes. Reactions of other people do not count |
| `read` | On a message from someone else, when you opened it or marked it read |
| `failed` | Your iPhone reported that it could not send this SMS, even if the message appeared in history first. It does not count as a reply, so messages before it stay unread |

- These are facts about one message. If `last` is from you, that does not show that it answers the question before it. In a group, someone else may have replied.
- What you do on another device counts once this machine gets it. An archive from `import-db` does not connect reactions to messages, so `my_reaction` is missing there.
- Looking does not mark anything read. `mark-read` does, and `freebubbles approve` says who will see it. In a one-to-one iMessage chat, the other person gets a read receipt. In groups, SMS chats and messages to yourself, only your own devices change. If a new message arrives while you decide, that does not change who sees it. With `send` access, there is no question before it goes out.

## Find a photo or file

"Find the PDF Jo sent last Saturday. What did she say next?" takes two commands. The idea is from [Blip](https://github.com/nixfred/blip) by Fred Nix.

1. `freebubbles search --has file --from "Jo Park" --since 2026-01-03 --until 2026-01-03` lists the messages with a file, also without a caption. `--chat` and words such as `pdf` narrow it down.
2. `freebubbles read CHAT --around ID` shows the messages before and after one of them, with the `chat` and `id` from the result. Only messages of that chat count. To go on, pass `newer` as the next `--around`, or `older` as `--before`.

- For `read` and `search`, a date without a time uses the time zone of the machine running freebubbles. `--since` starts at local midnight. In `search`, `--until` includes the whole day, so the example above covers January 3 only. The same rules apply to `read_chat` and `search_messages`.
- Unlike `search`, `history import --since 2026-01-03` starts at midnight UTC. That's 09:00 in Tokyo. To start at midnight in Tokyo, use `--since 2026-01-03T00:00:00+09:00`.
- Words match the text of a message or the name of a file. With `--has`, the name must be of a file of that kind.
- `--has photo` means images. `--has file` means everything else, such as PDFs, videos and audio. A message with both is in both. A photo sent as `application/octet-stream` counts as a file.
- Only names and types are searched, not what is in a file or photo. Nothing is downloaded or marked read.
- If iCloud has not sent the details of a file yet, it has no name and is in neither. A file that its sender took back is not found.
- `voice` marks a voice message that arrived live. iCloud does not give this mark to freebubbles, so an old one looks like any audio file. No mark does not mean that it is not a voice message.

## Replies and reactions

A message with several photos, or a photo and text, has parts. In iMessage, a reaction or a reply is about one of them.

- `message ID` shows the `part` of each file, and `text_part` for the text. Pass that number as `react ID love --part 1` or `send TO TEXT --reply-to ID --reply-part 1`.
- Without a number, a message with several parts sends nothing. The error is `ambiguous`, and `candidates` lists each part with its file name or text, and with `my_reaction` if you already reacted to it. A message with one part needs no number.
- `freebubbles approve` names the part, such as `photo 2 of 3 "IMG_2.jpeg" from Sam Lee`, also if the message has no words.
- If the part was taken back in the meantime, nothing is sent: `unknown_part`, or `unsent_message` if nothing is left.
- iCloud does not say where the text is in an imported message with files on both sides of it. Then the text is not one of the `candidates`. The files are.
- SMS has no replies and no reactions. A chat can have both services, so the message that you reply to decides.
- If you repeat an unconfirmed tapback with a new ID, `react` does not send it again. `request_id` is the original ID and `alias_request_id` is the new one. Check either ID with `get_request` or `freebubbles request ID` for the same outcome.

`message ID` also shows what is linked:

| Field | Meaning |
| --- | --- |
| `quote` | The message that this one replies to, with its `part` if it has several |
| `quote_missing` | It replies to `reply_to`, but that message is not stored here |
| `replies` | Newest 20 messages that reply to this one, oldest first, with `to_part` if this message has several parts |
| `older_replies` | There are more: `message ID --before OLDER_REPLIES` |

Only a real reply counts. An answer that somebody just typed below is not in `replies`, so do not conclude that nobody answered.

## Large results

- `chats --unread` returns the unread messages of all chats as `[time, from, text, details]`, oldest first. `details` has the message ID, its files, and `reply_to` with a short `quote` if it replies to a message in that chat. A reply to one part quotes only that part. If the sender took it back, `quote.unsent` is true and `quote.text` says `[unsent]`. `details` has `truncated` if the text is cut. `message ID` shows such a message in full.
- `chats`, `read` and `search` stop before 45,000 characters of `--json`, because agent apps refuse or hide larger results. `older` then leads to the rest (`--before`), or `next_offset` (`--offset`) for `chats` without `--unread`. In a chat, `older` leads to earlier messages (`read CHAT --before`), and `left_out` counts them.
- Messages imported from iCloud, such as those from while this machine was offline, are not in `chats --unread`. They leave earlier unread messages unread. `outages` counts the ones from [after an outage](#after-an-outage), and `read CHAT` shows both.
- If a chat gets a new message while you page through `chats --unread`, it moves to the top. Start again without `--before` to see it.
- `read` takes a `--limit` of up to 500, the others up to 100.

## Wake a command on new messages

`freebubbles on-message -- COMMAND ARGS` stores one command. Setting it again keeps waiting messages and retries if the executable path, arguments, working directory, and `PATH` are unchanged.

The background service runs it with `{"messages": [...], "cursor": N}` on stdin. Messages that arrive during a run wait for the next one. A run that exits with an error is tried three times. `freebubbles on-message` shows the command and its last error, and `--off` removes it. Only the owner can set it. After a restart, the command can get the same messages again, so check their `id`.

`wait` and this command leave out what freebubbles sent. They include what the owner sends from another device, with `from: "me"`, even if the words are the same. While an SMS from freebubbles is `unconfirmed`, another SMS from the owner with the same words in that chat can be left out. A distinct iMessage still appears. `read CHAT` shows both.

An edit to an imported text does not wake `wait` or `on-message`. If the original later arrives live, `wait` returns the latest edit once as you continue from its cursor.

A message that got three tries without success is skipped, so that later ones can go on. It is then on the list of missed messages, together with messages that were still waiting when the command was changed or removed. `missed` in `freebubbles status`, in `freebubbles on-message` and in the input of the next run counts them. freebubbles never runs a command for them again, because a command that failed may have answered already.

1. `freebubbles on-message --missed` returns up to 20 of them, oldest first, with `tries` and `error`. `left` counts the ones that did not fit, and `cursor` never goes past the last one shown. `unfinished` means that the service stopped during the run. `not_started` means that no command got the message.
2. Read each chat to see what was done, and do the rest.
3. `freebubbles on-message --done CURSOR` takes them off the list. A later success does not.

## SMS

SMS and MMS go through your iPhone, with text, photos and files.

1. On the iPhone, sign in with the same Apple ID and open **Settings**, **Apps**, **Messages**, **Text Message Forwarding**.
2. Turn on this machine. Its name usually starts with `Mac-`.
3. Run `freebubbles status`. `sms` is `on` once the iPhone enables it, a text is forwarded, or an SMS is confirmed. `sms_next` says what is missing. SMS is optional.

A chat whose last message was SMS is answered as SMS. So is a list of numbers that already has an SMS group. Add `--sms` to start one with a phone number, or a list of numbers, without iMessage. SMS has no reactions, typing or replies. If the iPhone has not confirmed a text, its state is `unconfirmed` with `sms: pending`. The same request changes to `sent` or `failed` when the iPhone answers. Check `freebubbles request ID` instead of sending it again.

For any uncertain send, check `get_request` with the same `request_id` or `freebubbles request ID`, and check the right chat with `read_chat` or `freebubbles read CHAT`. The message may be missing from the chat even if it went out. Do not send again while the outcome is uncertain. A refusal or a confirmed failure is different from an unknown outcome.

## Delivered and read

- `delivered` and `read` on a message that you sent are the times that the other person's address reported. `request ID`, `message ID`, `read`, `search`, `chats` and a repeated `send` show them, only in one-to-one iMessage chats.
- If one is missing, it is unknown. It does not mean that the message is unread or failed, or that the person has read receipts off. Do not send again because of it.
- `state` stays separate. An `unconfirmed` send with `delivered` or `read` did arrive.
- Reports from your own devices, from another address of the same person, and for groups, SMS or a message to yourself do not count. Version 0.6.5 and earlier did not store who reported a receipt, so receipts from then are not shown.
- On a message from someone else, `read` is when you read it.

## Photos and files

- `send` takes up to 10 files of 25 MiB each. `download` saves files up to 100 MiB and never overwrites one. A file gets its name when it is complete. A save that is killed can leave a hidden `.freebubbles-….part` file in that folder. You can delete it when no save is running. On a disk without hard links, such as exFAT, a save that is killed can leave an incomplete file under the final name.
- A remote app sends one file at a time, and saves an original of up to 25 MiB, [from a card](remote.md#photos-and-files).
- `send` copies each file into the private store, so that you can change or delete the original while the request waits. freebubbles never changes the original. The copy goes when the request is sent, denied or failed and no other request needs it. After a request expires, also one whose process was killed before the send began, it goes within about a minute while the background service runs, otherwise when freebubbles next starts its engine. A refused draft leaves no copy.
- An `unconfirmed` send keeps its copy, because nobody knows yet how it ended. The copy goes if a confirmation comes. Sent files stay in the chat and open from Apple, not from this copy. In demo mode a sent file has no other source, so its copy stays.
- Copies that version 0.6.5 or earlier made are never removed. The store file does not get smaller. New data uses the free space first, and until then parts of an old file can still be in it.
- A file without a name is saved as `file`, with the ending of its type if that is known, such as `file.jpg`. A name that is too long for the disk is cut and keeps its ending. A path that you give is used as it is.
- An iPhone HEIC photo is saved with a JPEG copy next to it (`jpeg` in the result). A Live Photo is saved with its video (`video`), unless it came from the iCloud import.
- If a save is killed after the HEIC photo and before its JPEG, run the same command again. It downloads the photo again, compares every byte with the file that is there, keeps that file and adds what is missing. If the file is different, it is not changed. Into a folder, the photo is then saved under a new name. With an exact path you get `file_exists`, so choose a new name.

## Groups

- Name the people to start a group or to reach the one you already have: `freebubbles send "Sam Lee, Jo Park" "Lunch?"`. `--title` names a new group.
- Groups and SMS chats have no read receipts. `mark-read` there only updates your own devices, and nobody else sees it.
- A send to a group goes to the people named in its newest live message, or to the people iCloud names if no live message came yet. If the known joins and leaves do not fit that list, or iCloud names other people and nothing says why, the send stops with `members_unknown` until the next message arrives in that group.
- If this machine learns that a group changed after you asked for the send, or while its files upload, the send stops with `destination_changed` and nothing goes out. A list of people never reaches anyone else. After an upload, freebubbles waits for the receiver to save changes it already has before checking the group again. It cannot see a change that did not reach this machine yet.
- `to` in `request ID` says whom the request was for: the name that the group had when you asked, or its people then if it had none. For a group that the request started, it names the people. It stays the same when the group changes later. It does not say who got the message. `chat` is the group as it is now. If a request has no record of its people, `to` is left out. Apps that connect over the network never get `to` from `get_request`.
- If a name moved to another person while a request for it waits, the same call stops with `destination_changed` too. That also goes for `mark-read` and `typing`.

## Archives

To read an old export without an Apple account, import it and add `--mode offline` to each command:

```sh
freebubbles --mode offline import-db ./chat.db
freebubbles --mode offline search "map"
```

`import-db` reads a copy of a Mac's `chat.db`. Make the copy with `sqlite3 ~/Library/Messages/chat.db ".backup chat.db"`, because a plain `cp` can miss recent messages. `import-imsg` reads an [imsg](https://github.com/openclaw/imsg) history export.

## Where data lives

- `~/.freebubbles/state` holds the Apple session and the activation code from your Mac. Anyone who copies it can send as you. If this machine joined iCloud Keychain, it also holds a passcode that freebubbles generated for this machine. That is not the passcode of your iPhone, iPad or Mac.
- `~/.local/share/freebubbles` holds the messages in plain text. `FREEBUBBLES_HOME` changes the location.

`ask` holds each send until someone approves it in an interactive terminal. It does not isolate an agent that runs as the same Linux user: such an agent can open a terminal and read these files.

For a second Apple account, use a separate `FREEBUBBLES_HOME` and a separate `freebubbles setup --state PATH`.

## Sign out and remove everything

1. Remove the program. For the script install, run `bash ~/.freebubbles/cli/current/install.sh --uninstall`. It also removes the background service and the daily update. For the others, run `freebubbles service uninstall` first, then `npm uninstall -g freebubbles` or `brew uninstall freebubbles`.
2. Back up what you want to keep. Then look inside `~/.freebubbles` and `~/.local/share/freebubbles` and delete the freebubbles files. `FREEBUBBLES_HOME` is a parent folder and a custom `--state` folder is private, so either one can hold unrelated files. Leave those in place.
3. At [account.apple.com](https://account.apple.com), open **Devices** and remove this sign-in. It can look like the Mac that made the code.

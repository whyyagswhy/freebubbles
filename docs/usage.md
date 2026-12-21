# Read an archive or try the simulator

For live iMessage, [get the code on a Mac](../README.md#get-the-code-on-a-mac) and [connect on Linux](../README.md#connect-on-linux). For a practice chat, [try the demo](../README.md#try-it-without-an-account). For an archive, [install freebubbles](../README.md#install-freebubbles) first. Always pass `--mode offline` so a signed-in account stays separate. Keep the same account and data directory in each terminal. The terminal shows readable rows for common queries. Use `--json` in scripts for one JSON object per result. A failed command exits nonzero with `error.code` and `error.message`.

[Import a file](#import-a-private-archive) · [Find messages](#find-messages) · [Practice a reply](#review-a-simulated-action) · [Connect MCP](connect.md)

## Copy a snapshot from your Mac

Skip this if you have a trusted export. **A backup can contain your entire Messages history, identifiers, attachment metadata and deleted material.** Both the backup and the imported store are plaintext. Use encrypted, private disks outside synced folders. Agree on the destination, who may read it and how long to keep it before copying anything. For a smaller export, consider an existing single-chat imsg history file instead.

1. On your Mac, use a trusted Terminal already allowed to read Messages. If macOS denies access, stop. Only the owner should decide whether to grant Full Disk Access to that terminal in System Settings → Privacy & Security. That permission covers much more than Messages. Do not change permissions automatically.
2. In that terminal, use SQLite's online backup. It includes committed changes in the write-ahead log. Copying just the live `chat.db` with `cp` can miss them. This command reads the original in read-only mode and changes the journal mode of **the copy only**.

```sh
umask 077
snapshot=$(mktemp -d "$HOME/freebubbles-export.XXXXXXXX") &&
(
  cd "$snapshot" &&
  sqlite3 -init /dev/null -bail -readonly "$HOME/Library/Messages/chat.db" '.backup chat.db' &&
  sqlite3 -init /dev/null -bail chat.db 'PRAGMA locking_mode=EXCLUSIVE; PRAGMA journal_mode=DELETE;' &&
  sqlite3 -init /dev/null -bail -readonly chat.db 'PRAGMA quick_check;' &&
  shasum -a 256 chat.db
)
```

3. Expect `exclusive`, `delete`, `ok`, then a checksum. The exclusive lock applies only to the copy. Stop on any other result. If busy, quit Messages and retry with a fresh folder. With explicit permission, transfer only the new `chat.db` over a trusted encrypted connection to a private folder on the destination.

4. Set `dest` to the folder containing the backup. Compare its checksum privately with the Mac result. **Stop on a mismatch.** Use a new `FREEBUBBLES_HOME` for a different account or a replacement archive.

```sh
export_path="$dest/chat.db"
shasum -a 256 "$export_path"
```

```sh
freebubbles --mode offline import-db "$export_path" && freebubbles --mode offline --json status
```

5. Check each path. Remove only temporary copies unless you agreed to retain them. Never remove the original in `~/Library/Messages`. Deleting a copy does not erase backups or the imported store.

Repeat for a newer snapshot. No Mac connection is needed to read the existing archive.

## Import a private archive

Get permission to store and read the export first. The owner account can read everything in its data directory. Use a private encrypted disk. Each mode has a database under `~/.local/share/freebubbles/`. Set `FREEBUBBLES_HOME` to a new private directory for a different archive.

Choose one input. Set `export_path` in the terminal to the trusted file on Linux.

- For an existing newline-delimited [imsg history export](https://github.com/openclaw/imsg/blob/main/docs/json.md), use `freebubbles --mode offline import-imsg "$export_path"`. Use history output, not a JSON array or a watch stream. Each row needs the message and chat GUIDs, participants, sender, direction, timestamp and text. Each line can contain up to 4 MiB. The import stages one row at a time and saves the whole export together. Leave room for a temporary copy on disk.
- For a trusted, consistent, standalone SQLite copy of Messages `chat.db`, use `freebubbles --mode offline import-db "$export_path"`. Do not use a running database or a partial copy. The importer reads common `chat`, `handle`, `message` and join tables without modifying the copy. File names and raw association codes are metadata. The importer does not read attachment paths or file contents. Other schema versions may fail.
- For freebubbles JSON, use `freebubbles --mode offline import "$export_path"`. Use the shape below. The example shows invented data, not your archive. Give messages unique IDs, include each referenced chat and supply ISO timestamps with a time zone.

```json
{
  "chats": [{"id":"trip","title":"Trip","members":["lee"]}],
  "messages": [
    {"id":"m1","chat":"trip","sender":"lee","time":"2026-03-02T12:00:00Z","text":"Map?"},
    {"id":"m2","chat":"trip","sender":"me","time":"2026-03-02T12:01:00Z","text":"Here","reply_to":"m1","files":["map.pdf"]}
  ]
}
```

The source files stay unchanged. Reimport adds unseen message IDs and refreshes chat names and members. It does not merge edits, removals or retractions. Use a fresh data directory for a replacement snapshot. Keep a single account per directory.

Snapshot imports preserve nanosecond timestamps. If plain text is missing, the importer reads the first length-prefixed UTF-8 string in recognized Apple `streamtyped` attributed bodies. It does not render formatting, run object decoders or parse every possible binary format. A lone object replacement character (`U+FFFC`) represents an attachment, not a missing word. `decoded_bodies` counts recovered strings, including placeholders. `without_text` counts unresolved rows. Both counts describe the source, not just new inserts. To recover rows that older builds imported without text, import into a fresh `FREEBUBBLES_HOME` rather than deleting the old store.

For contacts, save a UTF-8 JSON array like `[{"handle":"lee","name":"Lee Doe"}]` in a private file. Match handles exactly to the archive. Set `contacts_path` to that file and run `freebubbles --mode offline import-contacts "$contacts_path"`. A repeat import replaces names by handle.

## Find messages

```sh
freebubbles --mode offline --json status
freebubbles --mode offline chats --limit 10
freebubbles --mode offline contacts --query Lee
freebubbles --mode offline history --chat "$chat_id" --limit 20
freebubbles --mode offline message --chat "$chat_id" --target "$message_id" --json
freebubbles --mode offline search --query map --chat "$chat_id" --json
```

Set `chat_id` to an ID from `chats`. History and search show the newest **message times** first, even after importing older messages. Ties use the latest insertion first. Undated rows appear last. Pass the returned cursor unchanged as `--before N` for older rows. Search matches a literal substring, ignoring ASCII case. Page through chats or contacts with `--offset N`. Results are limited to 100 rows per page.

Set `message_id` to an ID from history or search. `message` (`get_message` in MCP) reads one message. Archive and demo rows do not have live message parts or receipt timestamps.

Run `freebubbles --mode offline watch --after 0 --json` for an ascending page in insertion order. An import can add older messages at new positions. A blank `--after` is an error. For a continuing stream, set `cursor` to the latest sequence number from `status`:

```sh
freebubbles --mode offline --json watch --after "$cursor" --follow
```

This follows inserts in the selected local store. It cannot fetch new iMessages. Save the last non-null cursor before stopping. Use that value to resume in the same store.

## Review a simulated action

Use invented data only. In demo mode, a proposal stays pending for five minutes. It does not change the chat before approval.

```sh
freebubbles --mode demo reply --chat picnic --target m1 --text 'I can bring pears.' --request-id pears-001
freebubbles --mode demo request --request-id pears-001
```

The owner uses a separate interactive SSH terminal. Review the exact chat, participant list, target, action and text. Run only one decision command. Type the displayed request ID at the prompt to confirm. Press Enter to cancel without deciding.

```sh
freebubbles --mode demo approve pears-001
freebubbles --mode demo deny pears-001
```

`simulated` means a change to the local demo database. `denied` and `expired` add nothing. The request ID is permanent within this demo store. Reuse it only for the same request. After interruption, check `request` rather than submitting a new ID. The MCP endpoint cannot approve requests.

Other practice commands:

```sh
freebubbles --mode demo group --title Trip --member sam --member jo
freebubbles --mode demo send --chat picnic --text 'Hello'
freebubbles --mode demo tapback --chat picnic --target m2 --reaction like
freebubbles --mode demo stage "$sample_file"
freebubbles --mode demo file --chat picnic --digest "$digest" --name sample.txt
```

Set `sample_file` to a disposable regular file up to 4 MiB. Staging copies the bytes into the demo store. Set `digest` to the returned SHA-256. The proposal refers to that staged content, never to a mutable path. Approval adds the digest, size and display name to history. No file leaves the machine.

## Retention

There is no automatic purge of messages, staged files or proposal history. Stop the service and all other freebubbles processes before moving a store. On supported local disks, SQLite uses a write-ahead log. A copy of `store.sqlite` alone can miss committed data. Use SQLite’s backup command or copy the entire stopped store. Keep personal exports and client files outside the source tree. Treat any process with access to the owner account as trusted. A terminal prompt is not a security boundary against code running as that account.

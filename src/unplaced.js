import { statfsSync, statSync } from 'node:fs'

// iCloud gives each message only a chat key. `import_loose` keeps the key of every imported item whose key is no current ID of a chat.
// Each import works out again where these items belong. What nothing places is in a chat of its own, history:KEY.
// Nobody knows who is in such a chat, so nothing can be sent there.
const unplaced = "GLOB 'history:*'"
export const isUnplaced = chat => Boolean(chat?.startsWith('history:'))

// A group without an ID is stored under a hash of its members until iCloud names it, so it proves nothing.
const named = column => `${column} GLOB 'group:*' AND length(${column})<>70`
const isNamed = chat => chat.startsWith('group:') && chat.length !== 70

export const currentChat = key => `coalesce((SELECT chat FROM import_keys WHERE key=${key}),
  (SELECT min(chat) FROM import_keys WHERE lower(key)=lower(${key}) HAVING count(DISTINCT chat)=1))`

// Takes the loose items of temp.history, which has the columns id, key, chat, kind and loose.
// What came live, or was in a chat before iCloud stopped naming its key, stays there and shows where the key belongs.
// A live event can have the ID of the message it is about, such as the iPhone's answer to an SMS. It is no copy of that message.
export function noteLoose(db) {
  db.exec(`CREATE TEMP TABLE copies AS SELECT h.id, h.key, m.chat FROM temp.history h JOIN messages m ON m.id=h.id WHERE h.loose
      UNION SELECT h.id, h.key, e.chat FROM temp.history h JOIN events e ON e.id=h.id WHERE h.loose AND h.kind='event';
    DELETE FROM copies WHERE id IN (SELECT id FROM import_loose WHERE live IS NULL);
    INSERT OR IGNORE INTO import_links SELECT key, chat FROM copies WHERE ${named('chat')};
    INSERT INTO import_loose (id, key, live) SELECT h.id, h.key, iif(h.id IN (SELECT id FROM copies), 1, NULL) FROM temp.history h
      WHERE h.loose AND h.id NOT IN (SELECT id FROM copies WHERE ${named('chat')})
      ON CONFLICT(id) DO UPDATE SET key=excluded.key;
    DROP TABLE copies`)
}

// Placing old messages reads all replies. This index holds them without the rest of the messages. Everything also works without it,
// so an import goes on when it cannot be made, and the next one tries again. On an almost full disk the attempt would take the last space.
export function indexReplies(db) {
  try {
    const { bavail, bsize } = statfsSync(db.location())
    if (bavail * bsize < statSync(db.location()).size / 4) return
    db.exec('CREATE INDEX IF NOT EXISTS by_reply ON messages(reply_to, chat, id) WHERE reply_to IS NOT NULL')
  } catch {}
}

// The plus keeps SQLite from looking up each loose item in `messages` instead of reading the index once.
const loose = column => `+${column} IN (SELECT id FROM import_loose)`

const replies = `SELECT id, chat, reply_to target FROM messages WHERE reply_to IS NOT NULL AND (${loose('id')} OR ${loose('reply_to')})
      UNION ALL SELECT id, chat, target FROM events WHERE target IS NOT NULL AND (${loose('id')} OR ${loose('target')})`

// A reply or a reaction is in the same chat as its message. Loose items prove nothing for each other.
// CROSS JOIN keeps the order of the tables. Otherwise SQLite reads all messages of all groups, one by one.
const answers = `SELECT l.key, m.chat FROM replies r CROSS JOIN import_loose l ON l.id=r.id CROSS JOIN messages m ON m.id=r.target
    WHERE NOT ${loose('m.id')}
  UNION SELECT l.key, r.chat FROM replies r CROSS JOIN import_loose l ON l.id=r.target WHERE NOT ${loose('r.id')}`

// If a message and an event have the same ID, the loose item is the message, and the event stays where it is.
export const isEvent = item => `NOT EXISTS (SELECT 1 FROM messages WHERE id=${item})`

// Every chat that something names as the place of a key, and the place of each key: its only such chat, or else history:KEY.
const proofs = `SELECT l.key, l.chat FROM (SELECT * FROM import_links UNION SELECT * FROM (${answers}) WHERE ${named('chat')}
      UNION SELECT DISTINCT key, 'group:' || key FROM import_loose) l JOIN chats c ON c.id=l.chat`
const homes = `SELECT key, coalesce((SELECT min(p.chat) FROM proofs p WHERE p.key=l.key HAVING count(*)=1), 'history:' || key) chat
      FROM (SELECT DISTINCT key FROM import_loose) l`

// The messages that are not in their place. The index of chats shows which ones are, without reading the messages.
const strays = `SELECT m.id, m.chat source, h.chat FROM import_loose l JOIN homes h ON h.key=l.key JOIN messages m ON m.id=l.id
      WHERE l.live IS NULL AND iif(EXISTS (SELECT 1 FROM messages b INDEXED BY by_chat WHERE b.chat=h.chat AND b.seq=m.seq), 0, m.chat<>h.chat)`

// Applies temp.moves (id, source, chat). What joins a group goes to temp.fresh.
function move(db) {
  db.exec(`CREATE INDEX temp.moves_id ON moves(id);
    INSERT OR IGNORE INTO temp.fresh SELECT id FROM moves WHERE chat NOT ${unplaced};
    UPDATE messages SET chat=v.chat FROM moves v WHERE messages.id=v.id AND messages.chat=v.source;
    UPDATE events SET chat=v.chat FROM moves v WHERE events.id=v.id AND events.chat=v.source;
    DELETE FROM chats WHERE (id ${unplaced} OR id IN (SELECT source FROM moves WHERE length(source)=70))
      AND NOT EXISTS (SELECT 1 FROM messages WHERE chat=chats.id) AND NOT EXISTS (SELECT 1 FROM events WHERE chat=chats.id);
    DROP TABLE moves`)
}

// Who wrote old messages and is no contact yet. The index of senders answers this without reading the messages, but a store can lack it.
export function oldSenders(db) {
  const old = `chat ${unplaced} AND sender<>'me'`
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='index' AND name='by_sender'").get()) return `SELECT DISTINCT sender FROM messages WHERE ${old}`
  return `SELECT DISTINCT sender FROM messages INDEXED BY by_sender WHERE sender<>'me'
    AND sender NOT IN (SELECT handle FROM contacts WHERE handle IS NOT NULL) AND +seq IN (SELECT seq FROM messages WHERE chat ${unplaced})`
}

// Asks what placeHistory and oldSenders will ask, but before the write lock is taken, so that they find the rows in memory. On a slow
// disk the reads take seconds, and under the lock no live message could be stored meanwhile. The answer here is not used.
// Without WAL a long read would hold up the other writers itself.
export function readAhead(db) {
  try {
    if (db.prepare('PRAGMA journal_mode').get().journal_mode !== 'wal') return
    if (!db.prepare('SELECT 1 FROM import_loose LIMIT 1').get()) return
    db.exec('PRAGMA cache_size=-32768')
    db.prepare(`WITH replies AS MATERIALIZED (${replies}), proofs AS MATERIALIZED (${proofs}), homes AS MATERIALIZED (${homes})
      SELECT (SELECT count(*) FROM (${strays})), (SELECT count(*) FROM (${oldSenders(db)}))`).get()
  } catch {}
}

// First come items that iCloud names a chat for by now. They are loose no longer, so they can prove where others belong.
// A live copy leaves its chat only for one that iCloud names.
export function placeHistory(db, onSettled) {
  if (!db.prepare('SELECT 1 FROM import_loose LIMIT 1').get()) return
  db.exec(`CREATE TEMP TABLE settled (id TEXT PRIMARY KEY, chat TEXT);
    INSERT INTO settled SELECT h.id, h.chat FROM temp.history h JOIN import_loose l ON l.id=h.id WHERE NOT h.loose;
    INSERT OR IGNORE INTO settled SELECT l.id, k.chat FROM import_loose l
      JOIN (SELECT key, ${currentChat('d.key')} chat FROM (SELECT DISTINCT key FROM import_loose) d) k ON k.key=l.key
      WHERE k.chat IN (SELECT id FROM chats);
    INSERT OR IGNORE INTO temp.fresh SELECT id FROM settled;
    CREATE TEMP TABLE moves AS SELECT m.id, m.chat source, s.chat FROM settled s CROSS JOIN messages m ON m.id=s.id WHERE m.chat<>s.chat
      UNION SELECT e.id, e.chat, s.chat FROM settled s CROSS JOIN events e ON e.id=s.id WHERE e.chat<>s.chat AND ${isEvent('e.id')}`)
  move(db)
  onSettled()
  db.exec(`DELETE FROM import_loose WHERE id IN (SELECT id FROM settled);
    DROP TABLE settled;
    CREATE TEMP TABLE replies AS ${replies};
    CREATE TEMP TABLE proofs AS ${proofs};
    CREATE INDEX temp.proofs_key ON proofs(key);
    CREATE TEMP TABLE homes (key TEXT PRIMARY KEY, chat TEXT);
    INSERT INTO homes ${homes};
    INSERT OR IGNORE INTO chats SELECT chat, '', '[]' FROM homes WHERE chat ${unplaced};
    CREATE TEMP TABLE moves AS ${strays}
      UNION SELECT e.id, e.chat, h.chat FROM import_loose l JOIN homes h ON h.key=l.key JOIN events e ON e.id=l.id WHERE e.chat<>h.chat AND l.live IS NULL AND ${isEvent('e.id')};
    DROP TABLE proofs; DROP TABLE homes; DROP TABLE replies`)
  move(db)
  db.exec(`UPDATE chats SET title=coalesce((SELECT json_extract(data,'$.name') FROM events
    WHERE chat=chats.id AND kind='rename_message' ORDER BY time DESC, seq DESC LIMIT 1), '') WHERE id ${unplaced}`)
}

export const looseItem = (db, id, table) => db.prepare(`SELECT key, live FROM import_loose WHERE id=? ${table === 'events' ? `AND ${isEvent('import_loose.id')}` : ''}`).get(id)

// A live copy settles where the item belongs. If its group has no ID yet, the key still leads the message there later.
export function settleLoose(db, id, key, chat, message) {
  pruneHistory(db, 'history:' + key)
  if (isNamed(chat)) db.prepare('INSERT OR IGNORE INTO import_links VALUES (?,?)').run(key, chat)
  if (isNamed(chat) || !message) db.prepare('DELETE FROM import_loose WHERE id=?').run(id)
  else db.prepare('UPDATE import_loose SET live=1 WHERE id=?').run(id)
}

export const isHash = chat => chat.startsWith('group:') && !isNamed(chat)

const pruneHistory = (db, chat) => db.prepare(`DELETE FROM chats WHERE id=? AND id ${unplaced}
  AND NOT EXISTS (SELECT 1 FROM messages WHERE chat=chats.id) AND NOT EXISTS (SELECT 1 FROM events WHERE chat=chats.id)`).run(chat)

// The keys whose loose items may be from this group, but may also be from another one.
export const maybeKeys = `SELECT key FROM import_links WHERE chat=$chat UNION SELECT substr($chat,7)
  UNION SELECT l.key FROM import_loose l JOIN messages m ON m.id=l.id WHERE m.chat=$chat
  UNION SELECT l.key FROM import_loose l JOIN events o ON o.id=l.id WHERE o.chat=$chat`

export function countUnplaced(db) {
  const { chats, items } = db.prepare(`SELECT (SELECT count(*) FROM chats WHERE id ${unplaced}) chats,
    (SELECT count(*) FROM messages WHERE chat ${unplaced}) + (SELECT count(*) FROM events WHERE chat ${unplaced}) items`).get()
  return items ? { unplaced_items: items, unplaced_chats: chats } : {}
}

export const writersOf = (db, chat) => db.prepare("SELECT DISTINCT sender FROM messages WHERE chat=? AND sender<>'me' ORDER BY sender").all(chat)
  .map(({ sender }) => sender)

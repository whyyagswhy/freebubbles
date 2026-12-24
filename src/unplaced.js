// iCloud gives each message only a chat key. `import_loose` keeps the key of every imported item whose key is no current ID of a chat.
// Each import works out again where these items belong. What nothing places is in a chat of its own, history:KEY.
// Nobody knows who is in such a chat, so nothing can be sent there.
const unplaced = "GLOB 'history:*'"
export const isUnplaced = chat => Boolean(chat?.startsWith('history:'))

// A group without an ID is stored under a hash of its members until iCloud names it, so it proves nothing.
const named = column => `${column} GLOB 'group:*' AND length(${column})<>70`
const isNamed = chat => chat.startsWith('group:') && chat.length !== 70
const live = row => `(${row}.content IS NOT NULL AND json_extract(${row}.content,'$.imported') IS NULL)`

export const currentChat = key => `coalesce((SELECT chat FROM import_keys WHERE key=${key}),
  (SELECT min(chat) FROM import_keys WHERE lower(key)=lower(${key}) HAVING count(DISTINCT chat)=1))`

// Takes the loose items of temp.history, which has the columns id, key, kind and loose. A live copy says itself where it belongs.
export function noteLoose(db) {
  const copy = `SELECT 1 FROM messages m WHERE m.id=h.id AND ${live('m')} AND ${named('m.chat')}`
  db.exec(`INSERT OR IGNORE INTO import_links SELECT h.key, m.chat FROM temp.history h JOIN messages m ON m.id=h.id
      WHERE h.loose AND ${live('m')} AND ${named('m.chat')};
    INSERT OR REPLACE INTO import_loose SELECT h.id, h.key FROM temp.history h WHERE h.loose AND NOT EXISTS (${copy})
      AND (h.kind<>'event' OR h.id IN (SELECT id FROM import_loose) OR NOT EXISTS (SELECT 1 FROM events WHERE id=h.id))`)
}

// A reply or a reaction is in the same chat as its message. Loose items prove nothing for each other.
const answers = `SELECT l.key, m.chat FROM import_loose l JOIN messages o ON o.id=l.id JOIN messages m ON m.id=o.reply_to WHERE m.id NOT IN (SELECT id FROM import_loose)
  UNION SELECT l.key, m.chat FROM messages m CROSS JOIN import_loose l ON l.id=m.reply_to WHERE m.id NOT IN (SELECT id FROM import_loose)
  UNION SELECT l.key, m.chat FROM import_loose l JOIN events o ON o.id=l.id JOIN messages m ON m.id=o.target WHERE m.id NOT IN (SELECT id FROM import_loose)
  UNION SELECT l.key, e.chat FROM events e CROSS JOIN import_loose l ON l.id=e.target WHERE e.id NOT IN (SELECT id FROM import_loose)`

// Adds what joins a group to temp.fresh. A live message leaves its chat only for a group that iCloud names, or from a hash of members.
export function placeHistory(db) {
  if (!db.prepare('SELECT 1 FROM import_loose LIMIT 1').get()) return
  db.exec(`CREATE TEMP TABLE proofs AS SELECT l.key, l.chat FROM import_links l JOIN chats c ON c.id=l.chat
      UNION SELECT key, chat FROM (${answers}) WHERE ${named('chat')};
    CREATE INDEX temp.proofs_key ON proofs(key);
    CREATE TEMP TABLE homes (key TEXT PRIMARY KEY, current TEXT, chat TEXT);
    INSERT INTO homes SELECT key, ${currentChat('l.key')}, NULL FROM (SELECT DISTINCT key FROM import_loose) l;
    UPDATE homes SET chat=coalesce(current, CASE (SELECT count(*) FROM proofs p WHERE p.key=homes.key)
      WHEN 1 THEN (SELECT p.chat FROM proofs p WHERE p.key=homes.key)
      WHEN 0 THEN (SELECT c.id FROM chats c WHERE c.id='group:' || homes.key) END, 'history:' || key);
    INSERT OR IGNORE INTO chats SELECT chat, '', '[]' FROM homes WHERE chat ${unplaced};
    CREATE TEMP TABLE moves AS SELECT m.id, m.chat source, h.chat FROM import_loose l JOIN homes h ON h.key=l.key JOIN messages m ON m.id=l.id
      WHERE m.chat<>h.chat AND (NOT ${live('m')} OR h.current IS NOT NULL OR (h.chat NOT ${unplaced} AND m.chat GLOB 'group:*' AND length(m.chat)=70))
      UNION SELECT e.id, e.chat, h.chat FROM import_loose l JOIN homes h ON h.key=l.key JOIN events e ON e.id=l.id WHERE e.chat<>h.chat;
    CREATE INDEX temp.moves_id ON moves(id);
    INSERT OR IGNORE INTO temp.fresh SELECT id FROM moves WHERE chat NOT ${unplaced};
    UPDATE messages SET chat=v.chat FROM moves v WHERE messages.id=v.id AND messages.chat=v.source;
    UPDATE events SET chat=v.chat FROM moves v WHERE events.id=v.id AND events.chat=v.source;
    DELETE FROM chats WHERE (id ${unplaced} OR id IN (SELECT source FROM moves WHERE length(source)=70))
      AND NOT EXISTS (SELECT 1 FROM messages WHERE chat=chats.id) AND NOT EXISTS (SELECT 1 FROM events WHERE chat=chats.id);
    UPDATE chats SET title=coalesce((SELECT json_extract(data,'$.name') FROM events
      WHERE chat=chats.id AND kind='rename_message' ORDER BY time DESC, seq DESC LIMIT 1), '') WHERE id ${unplaced};
    DROP TABLE proofs; DROP TABLE homes; DROP TABLE moves`)
}

export const looseKey = (db, id) => db.prepare('SELECT key FROM import_loose WHERE id=?').get(id)?.key

// The live copy replaces an imported one. If its group has no ID yet, the key still leads the message there later.
export function settleLoose(db, id, key, chat, message) {
  if (isNamed(chat)) db.prepare('INSERT OR IGNORE INTO import_links VALUES (?,?)').run(key, chat)
  if (isNamed(chat) || !message) db.prepare('DELETE FROM import_loose WHERE id=?').run(id)
}

export const liveHome = (imported, found) => isNamed(found) || isUnplaced(imported) ? found : imported

export function countUnplaced(db) {
  const { chats, items } = db.prepare(`SELECT (SELECT count(*) FROM chats WHERE id ${unplaced}) chats,
    (SELECT count(*) FROM messages WHERE chat ${unplaced}) + (SELECT count(*) FROM events WHERE chat ${unplaced}) items`).get()
  return items ? { unplaced_items: items, unplaced_chats: chats } : {}
}

export const writersOf = (db, chat) => db.prepare("SELECT DISTINCT sender FROM messages WHERE chat=? AND sender<>'me' ORDER BY sender").all(chat)
  .map(({ sender }) => sender)

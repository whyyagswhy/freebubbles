// iCloud gives each message only a chat key. When no chat has that key, the messages go to a chat of their own, history:KEY.
// Nobody knows who is in such a chat, so nothing can be sent there. It joins a group as soon as something proves which one it is.
const unplaced = "GLOB 'history:*'"
export const isUnplaced = chat => chat.startsWith('history:')
export const unplacedChat = key => `'history:' || lower(${key})`

export function prepareLinks(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS import_links (key TEXT, chat TEXT, PRIMARY KEY (key, chat));
    CREATE INDEX IF NOT EXISTS import_keys_lower ON import_keys(lower(key))`)
}

// In this order: the chat records of iCloud, a live group with this ID, and links, if they all lead to one group.
export const placeOf = key => `coalesce(
  (SELECT chat FROM import_keys WHERE key=${key}),
  (SELECT min(chat) FROM import_keys WHERE lower(key)=lower(${key}) HAVING count(*)=count(chat) AND count(DISTINCT chat)=1),
  (SELECT id FROM chats WHERE id='group:' || lower(${key})),
  (SELECT min(l.chat) FROM import_links l JOIN chats c ON c.id=l.chat WHERE l.key=lower(${key}) HAVING count(*)=1))`

// Notes which groups hold the same message. `source` has the columns id and chat.
export function linkCopies(db, source) {
  for (const table of ['messages', 'events']) {
    db.exec(`INSERT OR IGNORE INTO import_links SELECT substr(s.chat,9), t.chat FROM ${source} s JOIN ${table} t ON t.id=s.id
      WHERE s.chat ${unplaced} AND t.chat GLOB 'group:*'`)
  }
}

export function linkMessage(db, from, to) {
  if (to.startsWith('group:')) db.prepare('INSERT OR IGNORE INTO import_links VALUES (substr(?,9),?)').run(from, to)
}

// A reply or a reaction is in the same chat as its message.
const answers = `INSERT OR IGNORE INTO import_links SELECT substr(history,9), chat FROM (
    SELECT o.chat history, m.chat FROM messages o JOIN messages m ON m.id=o.reply_to WHERE o.chat ${unplaced}
    UNION ALL SELECT o.chat, m.chat FROM messages m CROSS JOIN messages o ON o.id=m.reply_to WHERE o.chat ${unplaced}
    UNION ALL SELECT o.chat, m.chat FROM events o JOIN messages m ON m.id=o.target WHERE o.chat ${unplaced}
    UNION ALL SELECT o.chat, e.chat FROM events e CROSS JOIN messages o ON o.id=e.target WHERE o.chat ${unplaced})
  WHERE chat GLOB 'group:*'`

export function placeHistory(db) {
  const proven = db.prepare(`SELECT p.id, p.place FROM (SELECT h.id, ${placeOf('substr(h.id,9)')} place FROM chats h WHERE h.id ${unplaced}) p
    JOIN chats c ON c.id=p.place`)
  const moves = ['messages', 'events'].map(table => db.prepare(`UPDATE ${table} SET chat=? WHERE chat=?`))
  const remove = db.prepare('DELETE FROM chats WHERE id=?')
  const link = db.prepare(answers)
  for (;;) {
    if (!db.prepare(`SELECT 1 FROM chats WHERE id ${unplaced} LIMIT 1`).get()) return
    link.run()
    const found = proven.all()
    if (!found.length) break
    for (const { id, place } of found) {
      for (const move of moves) move.run(place, id)
      remove.run(id)
    }
  }
  db.exec(`DELETE FROM chats WHERE id ${unplaced} AND id NOT IN (SELECT chat FROM messages WHERE chat ${unplaced} UNION SELECT chat FROM events WHERE chat ${unplaced});
    UPDATE chats SET title=coalesce((SELECT json_extract(data,'$.name') FROM events
    WHERE chat=chats.id AND kind='rename_message' ORDER BY time DESC, seq DESC LIMIT 1), '') WHERE id ${unplaced}`)
}

export function countUnplaced(db) {
  const { chats, items } = db.prepare(`SELECT (SELECT count(*) FROM chats WHERE id ${unplaced}) chats,
    (SELECT count(*) FROM messages WHERE chat ${unplaced}) + (SELECT count(*) FROM events WHERE chat ${unplaced}) items`).get()
  return items ? { unplaced_items: items, unplaced_chats: chats } : {}
}

export const writersOf = (db, chat) => db.prepare("SELECT DISTINCT sender FROM messages WHERE chat=? AND sender<>'me' ORDER BY sender").all(chat)
  .map(({ sender }) => sender)

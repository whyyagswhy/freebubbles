import { once } from 'node:events'
import { DatabaseSync } from 'node:sqlite'
import { parentPort, workerData } from 'node:worker_threads'
import { z } from 'zod'
import { check, handles, incoming, memberGroup, retryBusy, transaction } from './data.js'

const cloudChat = z.object({
  id: z.string().min(1), keys: handles, members: handles, title: z.string().nullish()
})
const cloudMessage = incoming.pick({ id: true, sender: true, time: true, text: true })
  .extend({ chat: z.string().min(1), direct: z.string().regex(/^(tel:|mailto:).+/).optional() })

async function* historyPages(method, item) {
  const page = z.object({ items: z.array(item), next: z.string().min(1).nullable() })
  let token
  do {
    parentPort.postMessage({ method, token })
    const [result] = await once(parentPort, 'message')
    const { items, next } = page.parse(result)
    check(next !== token, 'history_failed', 'The iCloud history download stopped advancing.')
    yield items
    token = next
  } while (token)
}

function reconcileGroups(db) {
  const groups = db.prepare(`SELECT DISTINCT c.id, c.members FROM history h
    JOIN messages m ON m.id=h.id JOIN chats c ON c.id=m.chat
    WHERE h.chat LIKE 'group:%' AND h.chat<>m.chat`).all()
  const move = db.prepare(`UPDATE messages AS m SET chat=h.chat FROM history h
    WHERE m.chat=? AND m.id=h.id AND h.chat LIKE 'group:%'`)
  const prune = db.prepare('DELETE FROM chats WHERE id=? AND NOT EXISTS (SELECT 1 FROM messages WHERE chat=?)')
  for (const { id, members } of groups) {
    if (id.startsWith('group:') && id !== memberGroup(members)) continue
    move.run(id)
    prune.run(id, id)
  }
}

async function importHistory(db) {
  const chats = new Map()
  const aliases = new Map()
  for await (const page of historyPages('history-chats', cloudChat)) {
    for (const chat of page) {
      if (!chats.has(chat.id)) chats.set(chat.id, chat)
      for (const key of chat.keys) aliases.set(key, chat.id)
    }
  }
  db.exec('CREATE TEMP TABLE history (id TEXT PRIMARY KEY, chat TEXT, sender TEXT, time TEXT, text TEXT)')
  const stage = db.prepare('INSERT OR IGNORE INTO history VALUES (?,?,?,?,?)')
  for await (const page of historyPages('history-messages', cloudMessage)) {
    for (const message of page) {
      const chat = aliases.get(message.chat) ?? message.direct
      if (chat && !chats.has(chat)) chats.set(chat, { id: chat, members: [chat] })
      if (chat) stage.run(message.id, chat, message.sender, new Date(message.time).toISOString(), message.text)
    }
  }
  return retryBusy(db, () => transaction(db, () => {
    const put = db.prepare('INSERT OR IGNORE INTO chats VALUES (?,?,?)')
    const contact = db.prepare('INSERT OR IGNORE INTO contacts VALUES (?,?)')
    let imported_chats = 0
    for (const { id, title, members } of chats.values()) {
      imported_chats += put.run(id, title || members.join(', '), JSON.stringify(members)).changes
      for (const member of members) contact.run(member, member)
    }
    reconcileGroups(db)
    const result = db.prepare(`INSERT OR IGNORE INTO messages (id,chat,sender,time,text,files)
      SELECT id,chat,sender,time,text,'[]' FROM history ORDER BY time,id`).run()
    return { imported_chats, imported_messages: result.changes }
  }), { worker: true })
}

const db = new DatabaseSync(workerData, { timeout: 5000 })
try {
  db.exec('PRAGMA trusted_schema=OFF; PRAGMA foreign_keys=ON')
  parentPort.postMessage(await importHistory(db))
} finally {
  db.close()
}

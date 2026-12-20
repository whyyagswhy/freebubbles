import { createHash, randomUUID } from 'node:crypto'
import { basename } from 'node:path'
import { readFileSync, statSync } from 'node:fs'
import { append, check, openDatabase, transaction } from './data.js'
import { configured, Engine, sessionPath } from './engine.js'
import { z } from 'zod'

function decode(row) {
  return { ...row, files: JSON.parse(row.files) }
}

export class Archive {
  get mode() { return 'offline' }
  get storage() { return this.mode }
  get writable() { return false }

  constructor() {
    this.db = openDatabase(this.storage)
  }

  status() {
    return {
      live: false, writable: this.writable,
      ...this.db.prepare(`SELECT (SELECT count(*) FROM chats) chats,
        (SELECT count(*) FROM contacts) contacts, count(*) messages,
        coalesce(max(seq),0) cursor FROM messages`).get()
    }
  }

  listChats({ limit, offset }) {
    const rows = this.db.prepare(`SELECT c.*, max(m.seq) last_seq, count(m.seq) messages
      FROM chats c LEFT JOIN messages m ON c.id=m.chat GROUP BY c.id
      ORDER BY last_seq DESC, c.id LIMIT ? OFFSET ?`).all(limit, offset)
    return { chats: rows.map(c => ({ ...c, members: JSON.parse(c.members) })) }
  }

  listContacts({ query, limit, offset }) {
    return { contacts: this.db.prepare(`SELECT * FROM contacts
      WHERE instr(lower(name), lower(?)) OR instr(lower(handle), lower(?))
      ORDER BY name, handle LIMIT ? OFFSET ?`).all(query, query, limit, offset) }
  }

  chat(id) {
    const row = this.db.prepare('SELECT * FROM chats WHERE id=?').get(id)
    check(row, 'unknown_chat', 'List chats and use an exact chat ID.')
    return { ...row, members: JSON.parse(row.members) }
  }

  messages({ chat = null, query = '', limit, before = Number.MAX_SAFE_INTEGER, after }) {
    if (chat) this.chat(chat)
    const order = after === undefined ? 'DESC' : 'ASC'
    const rows = this.db.prepare(`SELECT m.*, c.name contact FROM messages m
      LEFT JOIN contacts c ON c.handle=m.sender
      WHERE (? IS NULL OR chat=?) AND seq<? AND seq>?
      AND (?='' OR instr(lower(text),lower(?)))
      ORDER BY seq ${order} LIMIT ?`).all(chat, chat, before, after ?? 0, query, query, limit)
    return { messages: rows.map(decode), cursor: rows.at(-1)?.seq ?? null }
  }

  propose() {
    check(false, 'read_only', 'This archive is read-only.')
  }
}

class Reviewed extends Archive {
  get writable() { return true }

  stage(path) {
    const file = statSync(path)
    check(file.isFile() && file.size <= 4 * 1024 ** 2, 'invalid_file', 'Use a regular file up to 4 MiB.')
    const bytes = readFileSync(path)
    check(bytes.length <= 4 * 1024 ** 2, 'invalid_file', 'Use a file up to 4 MiB.')
    const digest = createHash('sha256').update(bytes).digest('hex')
    this.db.prepare('INSERT OR IGNORE INTO uploads VALUES (?,?)').run(digest, bytes)
    return { name: basename(path), digest, size: bytes.length }
  }

  proposal(id) {
    const row = this.db.prepare('SELECT * FROM proposals WHERE id=?').get(id)
    check(row, 'unknown_request', 'No matching request in this mode.')
    const state = row.state === 'pending' && row.expires <= Date.now() ? 'expired' : row.state
    return { ...row, state, action: JSON.parse(row.action), result: JSON.parse(row.result) }
  }

  queue(request_id, action) {
    if (action.digest) {
      const file = this.db.prepare('SELECT length(bytes) size FROM uploads WHERE digest=?').get(action.digest)
      check(file, 'unknown_file', 'The owner must stage this file in the same mode first.')
      action.size = file.size
    }
    const body = JSON.stringify(action)
    this.db.prepare(`INSERT OR IGNORE INTO proposals(id,action,expires,state)
      VALUES (?,?,?,'pending')`).run(request_id, body, Date.now() + 300000)
    const item = this.proposal(request_id)
    check(JSON.stringify(item.action) === body, 'request_conflict', 'This ID belongs to a different request.')
    return item
  }

  claim(item, state, apply) {
    return transaction(this.db, () => {
      const current = this.proposal(item.id)
      check(current.state === 'pending' && JSON.stringify(current) === JSON.stringify(item),
        'not_pending', 'Request changed, expired or already reviewed.')
      const result = apply ? apply(current.action) : null
      this.db.prepare('UPDATE proposals SET state=?,result=? WHERE id=?')
        .run(state, JSON.stringify(result), item.id)
      return this.proposal(item.id)
    })
  }
}

export class Simulator extends Reviewed {
  get mode() { return 'demo' }

  propose(kind, { request_id, ...params }) {
    const action = { kind, ...params }
    if (params.chat) action.destination = this.chat(params.chat)
    if (params.target) {
      check(this.db.prepare('SELECT 1 FROM messages WHERE chat=? AND id=?').get(params.chat, params.target),
        'unknown_message', 'Use a message ID from this chat.')
    }
    return this.queue(request_id, action)
  }

  decide(item, accept) {
    return accept ? this.claim(item, 'simulated', action => this.simulate(action)) : this.claim(item, 'denied')
  }

  simulate(action) {
    const id = randomUUID()
    if (action.kind === 'group') {
      append(this.db, { chats: [{ id, title: action.title, members: action.members }], messages: [] })
      return { chat: id }
    }
    check(JSON.stringify(action.destination) === JSON.stringify(this.chat(action.chat)),
      'destination_changed', 'The recipient list changed. Create a new request.')
    const message = {
      id, chat: action.chat, sender: 'me', time: new Date().toISOString(),
      text: action.text ?? null, reply_to: action.target, reaction: action.reaction,
      files: action.digest ? [{ name: action.name, digest: action.digest, size: action.size }] : []
    }
    append(this.db, { chats: [], messages: [message] })
    return { message: id }
  }
}

const handles = z.array(z.string().min(1)).min(1)
const incoming = z.object({
  id: z.string().min(1), members: handles, sender: z.string().min(1),
  title: z.string().nullish(), conversation: z.string().nullish(), isGroup: z.boolean().optional(),
  time: z.iso.datetime(), text: z.string()
})
const cloudChat = z.object({
  id: z.string().min(1), keys: handles, members: handles, title: z.string().nullish()
})
const cloudMessage = incoming.pick({ id: true, sender: true, time: true, text: true })
  .extend({ chat: z.string().min(1), direct: z.string().regex(/^(tel:|mailto:).+/).optional() })

async function* historyPages(engine, method, item) {
  const page = z.object({ items: z.array(item), next: z.string().min(1).nullable() })
  let token
  do {
    const { items, next } = page.parse(await engine.call(method, { token }))
    check(next !== token, 'history_failed', 'The iCloud history download stopped advancing.')
    yield items
    token = next
  } while (token)
}

const memberGroup = members => 'group:' + createHash('sha256').update(members).digest('hex')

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

export class OpenBubbles extends Reviewed {
  get mode() { return 'live' }
  get storage() { return 'openbubbles' }
  engine = new Engine()

  propose(kind, { request_id, ...params }) {
    const action = { kind, ...params }
    return this.queue(request_id, { ...action, ...this.prepare(action) })
  }

  async decide(item, accept) {
    if (!accept) return this.claim(item, 'denied')
    const action = item.action
    const current = this.prepare(action)
    check(current.account === action.account && current.sender === action.sender &&
      JSON.stringify(current.destination) === JSON.stringify(action.destination),
      'destination_changed', 'The account or recipients changed. Create a new request.')
    this.claim(item, 'sending')
    let result
    try {
      result = await this.deliver(action)
    } catch (error) {
      const state = error.code === 'engine_busy' ? 'pending' : 'unknown'
      this.db.prepare('UPDATE proposals SET state=? WHERE id=?').run(state, item.id)
      throw error
    }
    this.db.prepare("UPDATE proposals SET state='accepted',result=? WHERE id=?").run(JSON.stringify(result), item.id)
    return this.proposal(item.id)
  }

  async connect(state = sessionPath(), enroll) {
    const queue = []
    await this.engine.start(state, event => this.account ? this.record(event) : queue.push(event), { allowEmpty: Boolean(enroll) })
    if (enroll) await enroll(this.engine)
    const status = await this.engine.call('status')
    check(status?.connected, 'not_signed_in', 'Run freebubbles setup on Linux to sign in. Check the state directory if you already signed in.')
    this.handles = handles.parse(status.handles)
    const account = createHash('sha256').update(JSON.stringify(this.handles.toSorted())).digest('hex')
    this.db.exec('CREATE TABLE IF NOT EXISTS session (id INTEGER PRIMARY KEY, account TEXT)')
    this.db.prepare('INSERT OR IGNORE INTO session VALUES (1, ?)').run(account)
    check(this.db.prepare('SELECT account FROM session WHERE id=1').get().account === account,
      'session_changed', 'The registered handles changed. Use a separate FREEBUBBLES_HOME for a new session.')
    this.account = account
    for (const event of queue) this.record(event)
  }

  record(event) {
    const { id, members, sender, title, time, text, conversation, isGroup } = incoming.parse(event)
    const group = conversation ? `group:${conversation.toLowerCase()}` : null
    transaction(this.db, () => {
      if (this.db.prepare('SELECT 1 FROM messages WHERE id=?').get(id)) return
      const known = group && this.db.prepare('SELECT title FROM chats WHERE id=?').get(group)
      const chat = isGroup || members.length > 1 || title?.trim() || known
        ? group ?? memberGroup(JSON.stringify(members))
        : members[0]
      append(this.db, {
        chats: [{ id: chat, title: title || known?.title || members.join(', '), members }],
        messages: [{ id, chat, sender, time, text }]
      })
      const put = this.db.prepare('INSERT OR IGNORE INTO contacts VALUES (?,?)')
      for (const member of members) put.run(member, member)
    })
  }

  status() {
    if (this.engine.failure) throw this.engine.failure
    return { ...super.status(), live: true, connected: true, engine: 'openbubbles', handles: this.handles }
  }

  async syncContacts() {
    const result = await this.engine.call('contacts-sync')
    const contacts = z.array(z.object({ handle: z.string().min(1), name: z.string().min(1) })).parse(result.contacts)
    return transaction(this.db, () => {
      this.db.exec(`DELETE FROM contacts;
        INSERT OR IGNORE INTO contacts SELECT value, value FROM chats, json_each(chats.members);
        INSERT OR IGNORE INTO contacts SELECT sender, sender FROM messages WHERE sender <> 'me'`)
      const put = this.db.prepare('INSERT OR REPLACE INTO contacts VALUES (?,?)')
      for (const { handle, name } of contacts) put.run(handle, name)
      return contacts.length
    })
  }

  async syncHistory() {
    const chats = new Map()
    const aliases = new Map()
    for await (const page of historyPages(this.engine, 'history-chats', cloudChat)) {
      for (const chat of page) {
        if (!chats.has(chat.id)) chats.set(chat.id, chat)
        for (const key of chat.keys) aliases.set(key, chat.id)
      }
    }
    const db = this.db
    db.exec('CREATE TEMP TABLE history (id TEXT PRIMARY KEY, chat TEXT, sender TEXT, time TEXT, text TEXT)')
    try {
      const stage = db.prepare('INSERT OR IGNORE INTO history VALUES (?,?,?,?,?)')
      for await (const page of historyPages(this.engine, 'history-messages', cloudMessage)) {
        for (const message of page) {
          const chat = aliases.get(message.chat) ?? message.direct
          if (chat && !chats.has(chat)) chats.set(chat, { id: chat, members: [chat] })
          if (chat) stage.run(message.id, chat, message.sender, new Date(message.time).toISOString(), message.text)
        }
      }
      const imported = transaction(db, () => {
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
      })
      if (imported.imported_messages) this.engine.notifyChange()
      return imported
    } finally {
      db.exec('DROP TABLE temp.history')
    }
  }

  prepare({ kind, chat, address }) {
    check(kind === 'direct' || kind === 'send', 'unsupported_action', 'Live mode supports text sends only.')
    const target = kind === 'direct' ? (address.includes('@') ? 'mailto:' : 'tel:') + address.replace(/^(mailto:|tel:)/, '') : chat
    const destination = kind === 'direct' ? { members: [target] } : this.chat(chat)
    check(destination.members.length === 1 && destination.members[0] === target && /^(tel:|mailto:)/.test(target),
      'unsupported_action', 'Choose a one-to-one iMessage chat.')
    const sender = this.handles.includes(target) ? target : this.handles[0]
    return { account: this.account, sender, destination }
  }

  async deliver(action) {
    const address = action.destination.members[0]
    const result = await this.engine.call('send', { address, text: action.text })
    check(result?.confirmed === true && result.message && this.db.prepare('SELECT 1 FROM messages WHERE id=? AND chat=?').get(result.message, address),
      'unconfirmed', 'Send not recorded. Check history before retrying.')
    return { message: result.message, chat: address, confirmed: true }
  }
}

export function openProvider(mode) {
  if (mode === 'offline') return new Archive()
  if (mode === 'demo') return new Simulator()
  if (mode === 'live') {
    check(configured(), 'no_live_provider', 'Run freebubbles setup first.')
    return new OpenBubbles()
  }
  check(false, 'usage', 'Choose offline, demo or live mode.')
}

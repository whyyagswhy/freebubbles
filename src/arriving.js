import { People } from './people.js'
import { currentChat } from './unplaced.js'

// Until an import is done, its items are only in the import tables. The read tools show them from there, together with the store.
// Nothing here writes, and nothing that sends reads from here, so an unfinished import cannot change who gets a message.
const unfinished = 'Old messages are still being imported from iCloud, so some are missing here.'
const unusable = 'Old messages are still being imported from iCloud. What only the read tools show so far can be used here when that is done.'

// An item has no number in the store yet. So the cursor of a page names a time and how many messages of that millisecond were shown.
const timed = 2 ** 52
const isTimed = cursor => cursor > timed / 2
const cursorAt = (ms, shown) => timed + ms * 1000 + Math.min(shown, 999)
function readCursor(cursor) {
  const shown = (cursor - timed) % 1000
  return { until: new Date((cursor - timed - shown) / 1000 + 1).toISOString(), shown }
}

const instant = row => Date.parse(row.time)
const latest = (arriving, stored) => arriving && !(stored && instant(stored) > instant(arriving)) ? arriving : stored
const earliest = times => times.filter(time => time !== undefined).sort()[0]
// SQLite knows upper and lower case of ASCII letters only, so it looks for the longest piece without others. `has` checks the rest.
const likeAscii = query => `%${query.match(/[ -~]*/g).toSorted((a, b) => b.length - a.length)[0].replaceAll(/[%_]/g, '_')}%`
const has = (text, needle) => Boolean(text?.toLowerCase().includes(needle))

function importing(db) {
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='import_state'").get()) return
  return db.prepare(`SELECT coalesce(token,'') since FROM import_state WHERE phase='since'
    AND EXISTS (SELECT 1 FROM import_state WHERE phase='history-chats' AND done=1) AND NOT EXISTS (SELECT 1 FROM import_state WHERE phase='changes')`).get()
}

// One read transaction, so that an import that ends in the middle of an answer cannot hide or double a message in it.
export function readArriving(context, { before, unread }, call) {
  const { db } = context.provider
  if (!importing(db) && !isTimed(before)) return call(context)
  if (unread) return { ...call(context), importing: unfinished } // Nothing that iCloud brings counts as unread.
  db.exec('BEGIN')
  try {
    const current = importing(db)
    const provider = new Arriving(context.provider, current)
    const result = call({ ...context, provider, people: new ArrivingPeople(provider, context.provider.handles) })
    return current ? { ...result, importing: unfinished } : result
  } finally {
    db.exec('COMMIT')
  }
}

export function explainArriving(db, error) {
  if (['not_found', 'no_chat', 'unknown_chat', 'unknown_message'].includes(error.code) && importing(db)) error.message += ` ${unusable}`
}

class Arriving {
  #places = new Map()

  constructor(provider, current) {
    this.provider = provider
    this.db = provider.db
    this.current = current
  }

  latest() { return this.provider.latest() }

  listContacts(input) { return this.provider.listContacts(input) }

  stored(chat) { return Boolean(this.db.prepare('SELECT 1 FROM chats WHERE id=?').get(chat)) }

  // Where the import will put an item with this key. Undefined if iCloud does not say, because then only the finished import can tell.
  place({ key, direct }) {
    if (!this.#places.has(key)) {
      this.find ??= this.db.prepare(`SELECT ${currentChat('$key')} chat`)
      this.#places.set(key, this.find.get({ $key: key }).chat)
    }
    return this.#places.get(key) ?? direct ?? undefined
  }

  // Newest first. Items of the same time come in the order that the finished import gives them.
  *items({ query, chat, from, since = '', until = '9999', id, reply_to }) {
    if (!this.current) return
    const named = { $since: since > this.current.since ? since : this.current.since, $until: until }
    const conditions = []
    const add = (condition, name, value) => { if (value !== undefined) { conditions.push(`AND ${condition}`); named[name] = value } }
    add('(lower(i.chat) IN (SELECT lower(key) FROM import_keys WHERE chat=$chat) OR i.direct=$chat)', '$chat', chat)
    add('i.sender IN (SELECT value FROM json_each($from))', '$from', from && JSON.stringify(from))
    add('i.rowid IN (SELECT rowid FROM import_items WHERE text LIKE $like)', '$like', query && likeAscii(query))
    add('i.id=$id', '$id', id)
    add('i.reply_to=$reply_to', '$reply_to', reply_to)
    const rows = this.db.prepare(`SELECT i.id, i.chat key, i.direct, i.sender, i.time, i.text, i.service, i.reply_to, i.reaction, i.files, i.data FROM import_items i
      WHERE i.time >= $since AND i.time < $until AND i.kind IN ('message','reaction') ${conditions.join(' ')}
        AND NOT EXISTS (SELECT 1 FROM messages WHERE id=i.id) ORDER BY i.time DESC, i.id DESC`)
    for (const { key, direct, files, data, ...row } of rows.iterate(named)) {
      const place = this.place({ key, direct })
      if (query && !has(row.text, query.toLowerCase())) continue
      if (place && (chat === undefined || place === chat)) {
        yield { ...row, chat: place, files: JSON.parse(files).map(({ part }) => ({ part })), part: JSON.parse(data).part ?? 0 }
      }
    }
  }

  // The time of the newest message of each chat that has items here.
  get newest() {
    if (this.times) return this.times
    this.times = new Map()
    const rows = this.current ? this.db.prepare(`SELECT chat key, direct, max(time) time FROM import_items
      WHERE time >= ? AND kind='message' GROUP BY chat`).all(this.current.since) : []
    for (const row of rows) {
      const chat = this.place(row)
      if (chat && !(this.times.get(chat) > row.time)) this.times.set(chat, row.time)
    }
    return this.times
  }

  // Chats that the store does not have yet, as the import will make them.
  get chats() {
    if (this.added) return this.added
    const rows = this.current ? this.db.prepare('SELECT id, title, members FROM import_chats WHERE id NOT IN (SELECT id FROM chats) ORDER BY rowid').all() : []
    this.added = new Map(rows.map(row => [row.id, arrivingChat(row)]))
    for (const id of this.newest.keys()) {
      if (!this.added.has(id) && !this.stored(id)) this.added.set(id, { id, title: id, members: [id] })
    }
    return this.added
  }

  chat(id) {
    const row = this.current && this.db.prepare('SELECT id, title, members FROM import_chats WHERE id=?').get(id)
    return row ? arrivingChat(row) : this.chats.get(id)
  }

  messages({ query, chat, from, since, until, before, limit }) {
    const page = isTimed(before) ? readCursor(before) : { shown: 0 }
    const end = earliest([until, page.until])
    const count = limit + page.shown
    const at = !page.until && before !== undefined && this.db.prepare('SELECT time FROM messages WHERE seq=?').get(before)
    const rows = []
    for (const item of this.items({ query, chat, from, since, until: at ? earliest([end, new Date(at.time).toISOString()]) : end })) {
      if (rows.push(item) === count) break
    }
    if (!chat || this.stored(chat)) {
      rows.push(...this.provider.messages({ query, chat, from, since, until: end, before: page.until ? undefined : before, limit: count }).messages)
    }
    rows.sort((a, b) => instant(b) - instant(a))
    let shown = 0
    const numbered = rows.map((row, i) => {
      shown = i && instant(rows[i - 1]) === instant(row) ? shown + 1 : 1
      return { ...row, seq: cursorAt(instant(row), shown) }
    })
    return { messages: numbered.slice(page.shown, count) }
  }

  listChats({ query, limit, offset }) {
    const { provider } = this
    const countUnread = provider.unreadCounter()
    const time = this.db.prepare('SELECT time FROM messages WHERE seq=?')
    const stored = provider.orderChats(provider.matchingChats(query))
      .map(({ id, seq }) => ({ id, seq, at: seq === null ? -Infinity : instant(time.get(seq)) }))
    const added = [...this.chats.values()].filter(chat => !query || this.matches(chat, query.toLowerCase()))
      .map(chat => ({ id: chat.id, chat, at: -Infinity }))
    const rows = [...stored, ...added].map(row => {
      const newest = this.newest.get(row.id)
      return newest && Date.parse(newest) > row.at ? { ...row, newest, at: Date.parse(newest) } : row
    }).sort((a, b) => a.at === b.at ? 0 : b.at - a.at)
    return { chats: rows.slice(offset, offset + limit).map(({ id, seq, chat, newest }) => ({
      ...(chat ?? provider.chat(id)), unread: chat ? 0 : countUnread(id),
      last: latest(newest && this.last(id, newest), seq == null ? null : provider.messages({ chat: id, after: seq - 1, limit: 1 }).messages[0])
    })) }
  }

  matches({ title, members }, needle) {
    const name = this.db.prepare('SELECT name FROM contacts WHERE handle=?')
    return has(title, needle) || members.some(member => has(member, needle) || has(name.get(member)?.name, needle))
  }

  last(chat, newest) {
    for (const item of this.items({ chat, until: new Date(Date.parse(newest) + 1).toISOString() })) {
      if (item.reaction === null) return item
    }
  }

  locate(id) {
    const [item] = this.items({ id })
    return item ? { chat: item.chat, target: id, item } : this.provider.locate(id)
  }

  message({ chat, target, item }) {
    const message = item ?? this.provider.message({ chat, target })
    const events = item ? this.db.prepare('SELECT kind, time, data FROM events WHERE target=? ORDER BY seq').all(target)
      .map(event => ({ ...event, data: JSON.parse(event.data) })) : message.events
    const stored = this.db.prepare(`SELECT sender, reaction, time, coalesce(json_extract(content,'$.part'),0) part FROM messages
      WHERE chat=? AND reply_to=? AND reaction IS NOT NULL ORDER BY seq`).all(chat, target)
    const active = new Map()
    for (const reaction of [...stored, ...this.items({ chat, reply_to: target })].sort((a, b) => instant(a) - instant(b))) {
      if (!reaction.reaction) continue
      const key = JSON.stringify([reaction.sender, reaction.part])
      active.delete(key)
      if (!reaction.reaction.startsWith('-')) active.set(key, reaction)
    }
    return { ...message, events, reactions: [...active.values()] }
  }
}

function arrivingChat({ id, title, members }) {
  const list = JSON.parse(members)
  return { id, title: title || list.join(', '), members: list }
}

class ArrivingPeople extends People {
  constructor(arriving, handles) {
    super(arriving.db, handles)
    this.arriving = arriving
  }

  get chats() { return this.everyChat ??= [...super.chats, ...this.arriving.chats.values()] }

  chat(id) { return super.chat(id) ?? this.arriving.chat(id) }

  last(id) {
    const [stored, newest] = [super.last(id), this.arriving.newest.get(id)]
    return stored && newest ? (Date.parse(newest) > Date.parse(stored) ? newest : stored) : stored ?? newest
  }
}

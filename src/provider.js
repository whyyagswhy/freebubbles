import { createHash, randomUUID } from 'node:crypto'
import { on } from 'node:events'
import { Worker } from 'node:worker_threads'
import { setTimeout as sleep } from 'node:timers/promises'
import { extname, join } from 'node:path'
import { lstatSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { append, cannotStore, check, cloudRecords, dataPath, directory, effects, endsUnread, failedSms, frame, fromImport, handles, indexSearchChunk, intact, lockHeld, memberGroup, messageTime, openDatabase, payloads, Problem, processLock, provenLive, provenWhole, reactionLabel, reactions, recordFailed, retryBusy, savedDigest, savedFile, searchBacklog, transaction, unreadLive, unreadRow } from './data.js'
import { destination, freeName, kindOf, lacksJpeg, loadFile, makeJpeg, nameOf, place, placeBeside, saveLimit, sendLimit, stagedPath, typeOf, unfinishedPhoto } from './attachments.js'
import { configured, Engine, keychainFields, problem, repairAdapter, sessionPath, smsFields } from './engine.js'
import { nameRank } from './people.js'
import { bubbles, hasContent, isWhole, partNumber, replyRange, textPart } from './parts.js'
import { countUnplaced, isHash, isUnplaced, looseItem, maybeKeys, settleLoose, writersOf } from './unplaced.js'
import { z } from 'zod'

function decode(row) {
  return { ...row, files: JSON.parse(row.files) }
}

const messageFields = `m.seq, m.id, m.chat, m.sender, c.name contact, m.time, m.text, m.service,
  m.reply_to, m.reaction, m.files, m.edited, m.unsent, m.delivered, m.read, ${failedSms} failed,
  json_extract(m.content,'$.voice') voice`
const fromMessages = 'FROM messages m LEFT JOIN contacts c ON c.handle=m.sender'
// The echo of a send has the message ID that its request stored before it went out. The same words count only in the chat of the request,
// and only if it has no ID, as before 0.6.0, or the message could be an SMS that the iPhone reported back with a different ID.
const mayBeEcho = `(json_extract(result,'$.message') IS NULL OR (json_extract(action,'$.service')='sms' AND m.service IS NOT 'imessage'))
  AND m.chat=coalesce(json_extract(result,'$.chat'), json_extract(action,'$.chat'), json_extract(action,'$.destination.members[0]'), m.chat)`
const newestFirst = `ORDER BY ${messageTime} DESC, seq DESC`
const reactionSequence = "coalesce(json_extract(content,'$.reaction_seq'),seq)"
const recentRows = 3000
const mostCandidates = 5000
const hitsPerRow = 4 // Reading a message in order costs about as much as looking up four hits.
const fromOthers = "m.sender<>'me' AND m.sender IN (SELECT value FROM json_each(?))"
const unindexed = /[\u0130\u0307\0]/ // Lower case turns İ into two characters, and the index does not.
const sendLimitMs = 120000
const checkEveryMs = 15000
const smsAnswerMs = 15000
const unclaimedMs = 120000
const receiverLock = 'receiver.lock'
const outagesShownMs = 7 * 86400000
const decodeEvent = row => ({ ...row, data: JSON.parse(row.data) })

export function waitForInterval(ms, signal, ref = false) {
  return sleep(ms, undefined, { signal, ref }).catch(error => {
    if (error.code !== 'ABORT_ERR') throw error
  })
}

function containing(query) {
  const needle = query.toLowerCase()
  return text => text !== null && text.toLowerCase().includes(needle)
}

// A Mac stores é in a file name as two characters, and puts a special space into the name of a screenshot.
const plainName = name => name.normalize('NFKC').toLowerCase()

function caseForms(letter) {
  if (letter === 'İ') return [letter]
  const upper = letter.toUpperCase()
  return [...new Set([letter, letter.toLowerCase(), upper, upper.toLowerCase(), ...(upper === 'I' ? ['İ'] : [])].map(form => [...form][0]))]
}

function combinations(forms) {
  return forms.reduce((heads, tails) => heads.flatMap(head => tails.map(tail => head + tail)))
}

function termHits(letters) {
  const prefixes = combinations(letters.map(caseForms))
  return [prefixes.map(() => 'SELECT doc hit FROM message_terms WHERE term>=? AND term<?').join(' UNION ALL '),
    ...prefixes.flatMap(prefix => [prefix, prefix + '\u{10ffff}'.repeat(3)])]
}

function gramHits(letters) {
  const forms = letters.map(letter => {
    if (letter <= '\x7f') return [letter]
    const lower = letter.toLowerCase()
    return caseForms(letter).filter(form => form.toLowerCase() === lower)
  })
  if (/i/i.test(letters.at(-1))) forms.at(-1).push('İ')
  const grams = forms.slice(2).map((_, i) => {
    const variants = combinations(forms.slice(i, i + 3)).map(gram => `"${gram.replaceAll('"', '""')}"`)
    return variants.length === 1 ? variants[0] : `(${variants.join(' OR ')})`
  })
  return ['SELECT rowid hit FROM message_search WHERE message_search MATCH ?', [...new Set(grams)].join(' AND ')]
}

// The index leaves out zero characters. It keeps İ, which is an i and a dot in lower case, so a dot in the query is an İ or a dot in the message.
function searchCandidates(query) {
  const letters = [...query.replaceAll('\0', '').replace(/(^|i)\u0307/gi, 'İ')]
  if (!letters.length) return ['SELECT seq hit FROM messages']
  const [hits, ...terms] = letters.length < 3 ? termHits(letters) : gramHits(letters)
  if (!query.toLowerCase().includes('\u0307')) return [letters.length < 3 ? `SELECT DISTINCT hit FROM (${hits})` : hits, ...terms]
  const [dots, ...range] = termHits(['\u0307'])
  return [`SELECT DISTINCT hit FROM (${hits} UNION ALL ${dots})`, ...terms, ...range]
}

export class Archive {
  get mode() { return 'offline' }
  get storage() { return this.mode }
  get writable() { return false }

  constructor() {
    this.db = openDatabase(this.storage)
  }

  counts() {
    return { ...this.db.prepare(`SELECT (SELECT count(*) FROM chats) chats,
      (SELECT count(*) FROM contacts) contacts, (SELECT count(*) FROM messages) messages,
      (SELECT coalesce(max(seq),0) FROM messages) cursor`).get(), ...countUnplaced(this.db) }
  }

  // What keeps new messages from arriving. In an archive none are expected.
  async health() { return {} }

  status() {
    return { live: false, writable: this.writable, ...this.counts() }
  }

  latest() {
    return this.db.prepare('SELECT coalesce(max(seq),0) cursor FROM messages').get().cursor
  }

  locate(id) {
    const row = this.db.prepare('SELECT chat FROM messages WHERE id=? ORDER BY seq DESC LIMIT 1').get(id)
    check(row, 'unknown_message', 'No message has that ID. Take IDs from read_chat or search_messages. A request_id goes to get_request.')
    return { chat: row.chat, target: id }
  }

  // `delivered` and `read` of a message from the owner are what the other person reported. The columns do not say who reported it.
  decode(row) {
    if (row.sender !== 'me') return decode(row)
    const { delivered = null, read = null } = row.service === 'imessage' && row.reaction === null ? this.receipts(row.id, row.chat) : {}
    return { ...decode(row), delivered, read }
  }

  // The ID of a one-to-one chat is the address of the other person, and no group has one. A report from another address does not count,
  // even if a contact has both, because only this address got the message.
  receipts(message, chat) {
    this.reported ??= this.db.prepare('SELECT kind, time FROM receipts WHERE message=? AND sender=?')
    return Object.fromEntries(this.reported.all(message, chat.toLowerCase()).map(({ kind, time }) => [kind, time]))
  }

  // Several reads that belong together see one state, while the receiver writes from another process.
  snapshot(read) {
    this.db.exec('BEGIN')
    try {
      return read()
    } finally {
      this.db.exec('COMMIT')
    }
  }

  listChats({ query, unread, before, limit, offset }) {
    const countUnread = this.unreadCounter()
    const chosen = this.matchingChats(query, unread && countUnread)
    const page = (chosen || before !== undefined ? this.orderChats(chosen, before) : this.latestChats(offset + limit) ?? this.orderChats())
      .slice(offset, offset + limit)
    const message = this.db.prepare(`SELECT ${messageFields} ${fromMessages} WHERE m.seq=?`)
    return { chats: page.map(({ id, seq }) => ({
      ...this.chat(id), last: seq === null ? null : this.acknowledged(this.decode(message.get(seq))), unread: countUnread(id)
    })) }
  }

  // Adds the active reaction of the owner to a message from someone else. If there is one on several parts, the newest.
  acknowledged(row) {
    return row.sender === 'me' ? row : { ...row, my_reaction: this.activeReactions(row.chat, row.id).findLast(({ sender }) => sender === 'me')?.reaction }
  }

  matchingChats(query, countUnread) {
    if (!query && !countUnread) return
    let chats = this.db.prepare(`SELECT * FROM chats c ${countUnread ? `WHERE EXISTS (SELECT 1 FROM messages WHERE chat=c.id AND ${unreadRow})` : ''}`).all()
    if (countUnread) chats = chats.filter(({ id }) => countUnread(id))
    if (query) {
      const matches = containing(query)
      const rank = nameRank(query)
      const people = new Set(this.db.prepare('SELECT handle, name FROM contacts').all()
        .filter(({ handle, name }) => rank(name) !== undefined || matches(handle)).map(({ handle }) => handle))
      const inside = ({ id, members }) => isUnplaced(id) ? writersOf(this.db, id) : JSON.parse(members)
      chats = chats.filter(chat => rank(chat.title) !== undefined || inside(chat).some(member => people.has(member) || matches(member)))
    }
    return chats.map(({ id }) => id)
  }

  latestChats(count) {
    const found = new Map()
    const rows = this.db.prepare(`SELECT chat id, seq, reaction FROM messages ${newestFirst} LIMIT ?`).all(recentRows)
    for (const { id, seq, reaction } of rows) {
      if (reaction === null && !found.has(id)) found.set(id, { id, seq })
      if (found.size === count) return [...found.values()]
    }
  }

  orderChats(ids, before) {
    return this.db.prepare(`SELECT c.id, m.seq FROM ${ids ? 'json_each(?) j JOIN chats c ON c.id=j.value' : 'chats c'}
      LEFT JOIN messages m ON m.seq=(SELECT seq FROM messages WHERE chat=c.id AND reaction IS NULL ${newestFirst} LIMIT 1)
      ${before === undefined ? '' : `WHERE (${messageTime}, m.seq) < (SELECT ${messageTime}, seq FROM messages WHERE seq=?)`}
      ORDER BY m.seq IS NULL, ${messageTime} DESC, m.seq DESC, c.id`).all(...(ids ? [JSON.stringify(ids)] : []), ...(before === undefined ? [] : [before]))
  }

  // An own message or a read receipt says that the ones before it were read. A message from iCloud does not.
  // The search for it starts at the first message that came live, so it does not read years of imported history.
  unreadCounter() {
    const first = this.db.prepare(`SELECT ${messageTime} instant FROM messages
      WHERE seq=(SELECT min(seq) FROM messages INDEXED BY unread WHERE chat=? AND ${unreadRow})`)
    const total = this.db.prepare(`SELECT count(*) unread FROM messages INDEXED BY unread WHERE chat=? AND ${unreadRow}`)
    const lastSeen = this.db.prepare(`SELECT ${messageTime} instant, seq FROM messages
      WHERE chat=? AND ${endsUnread} AND ${messageTime} >= ? ${newestFirst} LIMIT 1`)
    const newer = this.db.prepare(`SELECT count(*) unread FROM messages WHERE chat=? AND ${unreadLive}
      AND ${messageTime} >= ? AND (${messageTime}, seq) > (?,?)`)
    const after = (chat, { instant, seq = 0 }) => newer.get(chat, instant, instant, seq).unread
    return chat => {
      const start = first.get(chat)
      if (!start || isUnplaced(chat)) return 0
      const seen = lastSeen.get(chat, start.instant)
      const unread = after(chat, seen ?? start)
      if (seen || unread === total.get(chat).unread) return unread
      // Something came late and is older than the first one.
      return after(chat, lastSeen.get(chat, '') ?? { instant: '' })
    }
  }

  // A message that answers another one comes with that one as `parent`, if it is in the same chat.
  unreadMessages({ id, unread }) {
    this.answered ??= this.db.prepare(`SELECT ${messageFields}, m.content ${fromMessages} WHERE m.chat=? AND m.id=? AND m.reaction IS NULL`)
    return this.db.prepare(`SELECT ${messageFields}, json_extract(m.content,'$.reply_part') reply_part
      ${fromMessages} WHERE m.chat=? AND ${unreadLive} ${newestFirst} LIMIT ?`)
      .iterate(id, unread).map(row => {
        const parent = row.reply_to && this.answered.get(id, row.reply_to)
        if (!parent) return decode(row)
        const { parts, unsent_parts = parent.unsent ? unsentParts(this.db, parent.id) : [] } = JSON.parse(parent.content) ?? {}
        return { ...decode(row), parent: { ...decode(parent), parts, unsent_parts } }
      })
  }

  listContacts({ query, limit, offset }) {
    const matches = containing(query)
    const rank = nameRank(query)
    const order = (a, b) => (a > b) - (a < b)
    return { contacts: this.db.prepare('SELECT handle, name FROM contacts').all()
      .map(contact => ({ contact, rank: rank(contact.name) ?? (matches(contact.handle) ? 3 : undefined) }))
      .filter(({ rank }) => rank !== undefined)
      .sort((a, b) => a.rank - b.rank || order(a.contact.name, b.contact.name) || order(a.contact.handle, b.contact.handle))
      .slice(offset, offset + limit).map(({ contact }) => contact) }
  }

  chat(id) {
    const row = this.db.prepare('SELECT * FROM chats WHERE id=?').get(id)
    check(row, 'unknown_chat', 'List chats and use an exact chat ID.')
    return { ...row, members: JSON.parse(row.members) }
  }

  messages({ query, has, limit, from, ...filter }) {
    const { where, args, order } = this.filterMessages({ ...filter, from: query && !has ? undefined : from })
    const rows = has ? this.rows(this.searchFiles({ query, has, limit, from, ...filter }))
      : query ? this.withNamed(this.search(query, from, limit, where, args, order, filter.after === undefined, filter.chat), { query, limit, from, ...filter })
        : this.db.prepare(`SELECT ${messageFields} ${fromMessages} ${where} ${order} LIMIT ?`).all(...args, limit)
    return { messages: rows.map(row => this.decode(row)), cursor: rows.at(-1)?.seq ?? null }
  }

  // Adds the messages with a file of that name. When the page is full already, only newer ones than its last message can matter.
  withNamed(rows, { limit, ...filter }) {
    const named = this.searchFiles({ ...filter, limit, ...(rows.length === limit && filter.after === undefined && { beyond: rows.at(-1).seq }) })
    if (!named.length) return rows
    const { order } = this.filterMessages({ after: filter.after })
    return this.db.prepare(`SELECT ${messageFields} ${fromMessages} WHERE m.seq IN (SELECT value FROM json_each(?)) ${order} LIMIT ?`)
      .all(JSON.stringify([...rows.map(({ seq }) => seq), ...named]), limit)
  }

  // Finds words in the names of files. With `has`, only files of that kind count, and the words can also be in the text that came with one.
  searchFiles({ query, has, limit, ...filter }) {
    const { where, args, order } = this.filterMessages(filter)
    const inText = query && containing(query)
    const needle = query && plainName(query)
    const inName = ({ name }) => Boolean(name) && plainName(name).includes(needle)
    const rows = this.db.prepare(`SELECT m.seq, m.files${has && query ? ', m.text' : ''} FROM messages m ${this.hasIndex('with_files') ? 'INDEXED BY with_files' : ''}
      ${where ? `${where} AND` : 'WHERE'} m.files<>'[]' ${order}`).iterate(...args)
    const found = []
    for (const { seq, files, text } of rows) {
      const listed = JSON.parse(files).map(file => typeof file === 'string' ? { name: file } : file).filter(file => !has || kindOf(file) === has)
      if (listed.length && (!query || listed.some(inName) || (has && inText(text))) && found.push(seq) === limit) break
    }
    return found
  }

  // A message with its neighbors in the same chat, oldest first. A side that has too few leaves its room to the other one.
  around({ chat, target, limit }) {
    const { seq } = this.db.prepare('SELECT seq FROM messages WHERE chat=? AND id=?').get(chat, target) ?? {}
    check(seq !== undefined, 'unknown_message', 'This chat has no message with that ID. Take both from the same result of search_messages.')
    const older = this.messages({ chat, before: seq, limit }).messages
    const { where, args } = this.filterMessages({ chat, beyond: seq })
    const newer = this.db.prepare(`SELECT ${messageFields} ${fromMessages} ${where} ORDER BY ${messageTime}, seq LIMIT ?`).all(...args, limit).map(row => this.decode(row))
    const next = Math.min(newer.length, Math.max(Math.ceil((limit - 1) / 2), limit - 1 - older.length))
    const previous = Math.min(older.length, limit - 1 - next)
    return { messages: [...older.slice(0, previous).toReversed(), ...this.rows([seq]).map(row => this.decode(row)), ...newer.slice(0, next)],
      at: previous, older: older.length > previous, newer: newer.length > next }
  }

  filterMessages({ chat, from, since, until, before, beyond, after }) {
    const conditions = []
    const args = []
    const add = (condition, ...values) => { conditions.push(condition); args.push(...values) }
    const instant = time => this.db.prepare(`SELECT ${messageTime} instant FROM (SELECT ? time)`).get(time).instant
    if (chat) {
      this.chat(chat)
      add('m.chat=?', chat)
    }
    if (from) add('m.sender IN (SELECT value FROM json_each(?))', JSON.stringify(from))
    if (since !== undefined) add(`${messageTime} >= ?`, instant(since))
    if (until !== undefined) add(`${messageTime} < ?`, instant(until))
    if (before !== undefined) {
      const row = this.db.prepare(`SELECT ${messageTime} instant FROM messages WHERE seq=?`).get(before)
      if (row) add(`${messageTime} <= ? AND (${messageTime},seq) < (?,?)`, row.instant, row.instant, before)
      else add('m.seq<?', before)
    }
    if (beyond !== undefined) {
      const { instant } = this.db.prepare(`SELECT ${messageTime} instant FROM messages WHERE seq=?`).get(beyond)
      add(`${messageTime} >= ? AND (${messageTime},seq) > (?,?)`, instant, instant, beyond)
    }
    if (after !== undefined) add('m.seq>?', after)
    return { args, where: conditions.length ? 'WHERE ' + conditions.join(' AND ') : '',
      order: after === undefined ? newestFirst : 'ORDER BY seq ASC' }
  }

  search(query, from, limit, where, args, order, indexed, chat) {
    const matches = containing(query)
    const pick = rows => {
      const found = []
      let scanned = 0
      for (const { seq, sender, text } of rows) {
        scanned++
        if ((!from || from.includes(sender)) && matches(text) && found.push(seq) === limit) break
      }
      return { found, scanned }
    }
    const window = indexed && !searchBacklog(this.db) ? recentRows : -1
    const sentBy = '(? OR m.sender IN (SELECT value FROM json_each(?)))'
    const senders = active => [active ? 0 : 1, JSON.stringify(from ?? [])]
    const newest = count => pick(this.db.prepare(`SELECT m.seq, m.sender, m.text FROM messages m
      ${where ? `${where} AND` : 'WHERE'} ${sentBy} ${order} LIMIT ?`).iterate(...args, ...senders(from && count < 0), count))
    const recent = newest(window)
    let { found } = recent
    if (found.length < limit && recent.scanned === window) {
      if (from && this.wroteLittle(from)) {
        return this.rows(pick(this.db.prepare(`SELECT m.seq, m.sender, m.text FROM messages m INDEXED BY by_sender
          ${where ? `${where} AND` : 'WHERE'} ${fromOthers} ${order}`).iterate(...args, JSON.stringify(from))).found)
      }
      if (from && [...query].length < 3 && (unindexed.test(query) || this.hasMoreHits(query, mostCandidates))) return this.rows(newest(-1).found)
      if (chat && this.hasMoreHits(query, recentRows * hitsPerRow) && this.hasMoreHits(query, this.countMessages(where, args) * hitsPerRow)) return this.rows(newest(-1).found)
      const [candidates, ...terms] = searchCandidates(query)
      ;({ found } = pick(this.db.prepare(`SELECT m.seq, m.sender, m.text FROM (${candidates}) s CROSS JOIN messages m ON m.seq=s.hit
          AND ${sentBy}
        ${where} ${order}`).iterate(...terms, ...senders(from), ...args)))
    }
    return this.rows(found)
  }

  rows(found) {
    const row = this.db.prepare(`SELECT ${messageFields} ${fromMessages} WHERE m.seq=?`)
    return found.map(seq => row.get(seq))
  }

  hasIndex(name) {
    return Boolean(this.db.prepare("SELECT 1 FROM sqlite_schema WHERE type='index' AND name=?").get(name))
  }

  wroteLittle(from) {
    if (from.includes('me') || !this.hasIndex('by_sender')) return false
    return this.db.prepare(`SELECT count(*) n FROM (SELECT 1 FROM messages m INDEXED BY by_sender WHERE ${fromOthers} LIMIT ?)`)
      .get(JSON.stringify(from), recentRows + 1).n <= recentRows
  }

  countMessages(where, args) {
    return this.db.prepare(`SELECT count(*) n FROM messages m ${where}`).get(...args).n
  }

  // Counts hits in all chats. A short query can count a message more than once.
  hasMoreHits(query, count) {
    const letters = [...query]
    const [hits, ...terms] = letters.length < 3 ? termHits(letters) : searchCandidates(query)
    return this.db.prepare(`SELECT count(*) n FROM (${hits} LIMIT ?)`).get(...terms, count + 1).n > count
  }

  message({ chat, target }) {
    const row = this.db.prepare(`SELECT ${messageFields}, m.content ${fromMessages} WHERE m.chat=? AND m.id=?`)
      .get(chat, target)
    check(row, 'unknown_message', 'Use a message ID from this chat.')
    const { content, ...fields } = row
    const events = this.db.prepare('SELECT seq,id,kind,sender,time,data FROM events WHERE target=? ORDER BY seq')
      .all(target).map(decodeEvent)
    const { imported, from_import, ...details } = JSON.parse(content) ?? {}
    return { ...this.decode(fields), ...details, reactions: this.activeReactions(chat, target), events }
  }

  // The message that this one replies or reacts to, if it is stored in the same chat, and the part of it that this one is about.
  parentOf({ chat, reply_to, reaction, reply_part, part }) {
    if (!reply_to) return
    const about = reaction ? part ?? 0 : partNumber(reply_part)
    const known = this.db.prepare('SELECT 1 FROM messages WHERE chat=? AND id=? AND reaction IS NULL').get(chat, reply_to)
    return { part: about, message: known && this.message({ chat, target: reply_to }) }
  }

  // Only the messages that name this one as what they reply to. Newest first.
  replies({ chat, id }, before, limit) {
    const { where, args } = this.filterMessages({ chat, before })
    return this.db.prepare(`SELECT ${messageFields}, json_extract(m.content,'$.reply_part') reply_part
      FROM messages m ${this.hasIndex('by_reply') ? 'INDEXED BY by_reply' : ''} LEFT JOIN contacts c ON c.handle=m.sender
      ${where} AND m.reply_to=? AND m.reaction IS NULL ${newestFirst} LIMIT ?`).all(...args, id, limit).map(row => this.decode(row))
  }

  // Oldest first. Each person has at most one on each part of a message.
  activeReactions(chat, target) {
    this.reactionsTo ??= this.db.prepare(`SELECT sender,reaction,json_extract(content,'$.part') part,time
      FROM messages WHERE chat=? AND reply_to=? AND reaction IS NOT NULL
      ORDER BY unixepoch(time,'subsec'), ${reactionSequence}, seq`)
    const active = new Map()
    for (const reaction of this.reactionsTo.all(chat, target)) {
      const part = reaction.part ?? 0
      const key = JSON.stringify([reaction.sender, part])
      active.delete(key)
      if (!reaction.reaction.startsWith('-')) active.set(key, { ...reaction, part })
    }
    return [...active.values()]
  }

  get arrived() { return 'TRUE' }

  arrivals({ chat, after, limit }) {
    const { last } = this.db.prepare('SELECT coalesce(max(seq),0) last FROM messages').get()
    after = Math.min(after, last)
    const rows = this.db.prepare(`SELECT ${messageFields} ${fromMessages}
      WHERE m.seq>? AND m.seq<=? ${chat ? 'AND m.chat=?' : ''} AND ${this.arrived}
        AND NOT EXISTS (SELECT 1 FROM proposals WHERE m.sender='me' AND json_extract(result,'$.message')=+m.id)
        AND NOT EXISTS (SELECT 1 FROM proposals WHERE m.sender='me' AND state IN ('sending','unknown') AND expires>?
          AND json_extract(action,'$.kind') NOT IN ('read','typing') AND json_extract(action,'$.text') IS m.text AND ${mayBeEcho})
      ORDER BY m.seq LIMIT ?`).all(after, last, ...(chat ? [chat] : []), Date.now() - sendLimitMs, limit).map(row => this.decode(row))
    return { messages: rows, cursor: rows.length === limit ? rows.at(-1).seq : last }
  }

  numbered(seqs) {
    return this.db.prepare(`SELECT ${messageFields} ${fromMessages} WHERE m.seq IN (SELECT value FROM json_each(?)) ORDER BY m.seq`)
      .all(JSON.stringify(seqs)).map(row => this.decode(row))
  }

  async waitForMessages({ chat, after, timeout = 30000, signal, limit = 100 }) {
    if (chat) this.chat(chat)
    after ??= this.db.prepare('SELECT coalesce(max(seq),0) last FROM messages').get().last
    const deadline = performance.now() + timeout
    for (;;) {
      signal?.throwIfAborted()
      const change = this.engine?.failure ? undefined : this.engine?.nextChange()
      const { messages, cursor } = this.arrivals({ chat, after, limit })
      const remaining = deadline - performance.now()
      if (messages.length || remaining <= 0) return { messages, cursor }
      after = cursor
      await changeOrTimeout(change, Math.min(remaining, change ? 2 ** 31 - 1 : 1000), signal)
    }
  }

  propose() {
    check(false, 'read_only', 'This archive is read-only.')
  }
}

export async function changeOrTimeout(change, ms, signal) {
  const done = new AbortController()
  const timer = sleep(ms, undefined, { signal: signal ? AbortSignal.any([signal, done.signal]) : done.signal })
  try {
    await Promise.race([timer, ...(change ? [change] : [])])
  } catch (error) {
    signal?.throwIfAborted()
    throw error
  } finally {
    done.abort()
  }
}

class Reviewed extends Archive {
  get writable() { return true }

  get fileLimit() { return 4 * 1024 ** 2 }

  stage(path) {
    return this.keep(this.load(path))
  }

  load(path) {
    return loadFile(path, this.fileLimit)
  }

  keep({ name, digest, bytes }) {
    this.db.prepare('INSERT OR IGNORE INTO uploads VALUES (?,?)').run(digest, bytes)
    return { name, digest, size: bytes.length }
  }

  // For a request that the same transaction stores. Only a copy that is new here is marked, and only a marked one is ever dropped.
  keepForRequest(request, { digest, bytes }) {
    if (this.db.prepare('INSERT OR IGNORE INTO uploads VALUES (?,?)').run(digest, bytes).changes) {
      this.db.prepare('INSERT OR IGNORE INTO request_uploads VALUES (?,?)').run(digest, request)
    }
  }

  // Drops the copies that no request can use any more. One that is under way or unconfirmed keeps its copy, and so does a demo message,
  // which opens it from here. A message that was really sent opens from Apple.
  dropUploads() {
    if (!this.db.prepare('SELECT 1 FROM request_uploads LIMIT 1').get()) return
    transaction(this.db, () => {
      const unused = this.db.prepare(`SELECT digest FROM request_uploads WHERE digest NOT IN (
        SELECT json_extract(file.value,'$.digest') FROM proposals, json_each(action,'$.files') file
        WHERE state NOT IN ('denied','failed','accepted') AND NOT (state IN ('pending','preparing') AND expires<=?))`).all(Date.now())
      for (const { digest } of unused) {
        for (const table of ['uploads', 'request_uploads']) this.db.prepare(`DELETE FROM ${table} WHERE digest=?`).run(digest)
      }
    })
  }

  // The bytes of a local file, or of one that came from a card and is still on its way.
  staged(digest) {
    const stored = this.db.prepare('SELECT bytes FROM uploads WHERE digest=?').get(digest)
    if (stored) return stored.bytes
    for (const { id } of this.db.prepare('SELECT id FROM transfers WHERE digest=? AND received=size').all(digest)) {
      try {
        const bytes = readFileSync(stagedPath(this.storage, id))
        if (createHash('sha256').update(bytes).digest('hex') === digest) return bytes
      } catch {}
    }
  }

  requireMessage(chat, id) {
    check(this.db.prepare('SELECT 1 FROM messages WHERE chat=? AND id=? AND reaction IS NULL').get(chat, id),
      'unknown_message', 'Use a message ID from this chat.')
  }

  // SMS has neither reactions nor replies. A chat can have both, so the message decides and not the chat.
  requireBubble(chat, id, reacts) {
    this.requireMessage(chat, id)
    check(this.serviceOf(chat, id) !== 'sms', 'unsupported_action', reacts ? 'SMS has no reactions. Send a short text instead.'
      : 'The message in reply_to is an SMS, and SMS has no replies. Nothing was sent. Send the text without reply_to.')
  }

  // Which part of a message a reaction or a reply is about. If that is not clear, nothing is sent and the choices go back.
  choosePart(chat, target, part, reacts) {
    this.requireBubble(chat, target, reacts)
    const message = this.message({ chat, target })
    const all = bubbles(message)
    const filled = all.filter(hasContent)
    const mine = new Map(message.reactions.filter(({ sender }) => sender === 'me').map(({ part, reaction }) => [part, reaction]))
    const short = value => value?.length > 80 ? `${value.slice(0, 80)}…` : value ?? undefined
    const candidates = filled.filter(bubble => bubble.part !== undefined).map(({ part, text, file }) =>
      ({ part, ...(file ? { name: short(file.name), mime: short(file.mime) } : { text: short(text) }), my_reaction: mine.get(part) }))
    check(part !== undefined || filled.length < 2, 'ambiguous',
      `Nothing was sent. This message has more than one part. Pass ${reacts ? 'part' : 'reply_part'} with the one that the owner means. Ask if that is not clear.`, { candidates })
    part ??= (filled[0] ?? all[0])?.part ?? 0
    this.requirePart(message, part, candidates)
    return part
  }

  requirePart(message, part, candidates) {
    const all = bubbles(message)
    check(all.length || !message.unsent, 'unsent_message', 'Nothing was sent. The sender took this message back.')
    check(all.some(bubble => bubble.part === part) || (!all.length && part === 0), 'unknown_part',
      'Nothing was sent. The message has no such part now. get_message shows what it has.', candidates && { candidates })
  }

  // The part that a stored request is about. One that an older version made can lack it: then a reaction is on the first, and a reply is to the text.
  partOf({ kind, chat, target, reply_to = target, part, reply_part }) {
    if (kind === 'tapback') return part ?? 0
    const all = bubbles(this.message({ chat, target: reply_to })).filter(bubble => bubble.part !== undefined)
    return partNumber(reply_part) ?? (all.find(({ text }) => text?.trim()) ?? all[0])?.part ?? 0
  }

  replyPart(chat, target, part) {
    return replyRange(this.message({ chat, target }), part)
  }

  serviceOf(chat, target) {
    return this.db.prepare(`SELECT service FROM messages WHERE chat=? AND reaction IS NULL ${target ? 'AND id=?' : ''}
      ${newestFirst} LIMIT 1`).get(...[chat, target].filter(Boolean))?.service
  }

  // Whether marking this chat read tells only the owner's devices. Otherwise the other person gets a read receipt.
  // It is settled when the request is made, so that a message that arrives later does not change what the owner approves.
  readsPrivately({ kind, chat, destination, target, own_devices }) {
    return own_devices ?? (isGroup(kind, destination) || destination.members.length !== 1 || Boolean(this.handles?.includes(destination.members[0])) ||
      [undefined, target].some(message => this.serviceOf(chat, message) === 'sms'))
  }

  proposal(id) {
    const row = this.db.prepare('SELECT * FROM proposals WHERE id=?').get(id)
    check(row, 'unknown_request', 'No matching request in this mode. A message ID goes to get_message.')
    const state = ['pending', 'preparing'].includes(row.state) && row.expires <= Date.now() ? 'expired' : row.state
    return { ...row, state, action: JSON.parse(row.action), result: JSON.parse(row.result) }
  }

  // Works without a stored message, so also for a send that nothing confirmed.
  requestReceipts({ action: { kind, service = 'imessage', destination }, result }) {
    const chat = destination && chatOf(kind, destination)
    return result?.message && chat && kind !== 'tapback' && service === 'imessage' ? this.receipts(result.message, chat) : {}
  }

  queue(request_id, action, state = 'pending') {
    check(!['send', 'direct', 'groupsend'].includes(action.kind) || action.text || action.files, 'invalid_input', 'Add text or a staged file.')
    const staged = this.db.prepare(`SELECT length(bytes) size FROM uploads WHERE digest=?1
      UNION ALL SELECT size FROM transfers WHERE digest=?1 AND received=size LIMIT 1`)
    for (const file of action.files ?? []) {
      const row = staged.get(file.digest)
      check(row, 'unknown_file', 'The owner must stage this file in the same mode first.')
      file.size = row.size
    }
    const body = JSON.stringify(action)
    this.db.prepare(`INSERT OR IGNORE INTO proposals(id,action,expires,state)
      VALUES (?,?,?,?)`).run(request_id, body, Date.now() + 300000, state)
    const item = this.proposal(request_id)
    check(JSON.stringify(item.action) === body, 'request_conflict', 'This ID belongs to a different request.')
    return item
  }

  waiting() {
    return this.db.prepare("SELECT id FROM proposals WHERE state='pending' AND expires > ? ORDER BY expires").all(Date.now())
      .map(({ id }) => this.proposal(id))
  }

  known(id) {
    return this.db.prepare('SELECT 1 FROM proposals WHERE id=?').get(id) && this.proposal(id)
  }

  recent(input) {
    const row = this.db.prepare(`SELECT id FROM proposals WHERE json_extract(action,'$.input')=? AND state<>'failed'
      AND expires > iif(state IN ('sending','unknown') OR json_extract(result,'$.sms')='pending',?,?) ORDER BY expires DESC LIMIT 1`).get(input, Date.now() - 86400000, Date.now())
    return row && this.proposal(row.id)
  }

  // The one who asked was told that it failed. An approval now could send it a second time.
  giveUp(id) {
    this.db.prepare("UPDATE proposals SET state='failed' WHERE id=? AND state IN ('pending','preparing')").run(id)
    this.dropUploads()
  }

  deny(item) {
    const denied = this.claim(item, 'denied')
    try { this.dropUploads() } catch {}
    return denied
  }

  claim(item, state, apply, expected = 'pending') {
    return transaction(this.db, () => {
      const current = this.proposal(item.id)
      check(current.state === expected && JSON.stringify(current) === JSON.stringify(item),
        'not_pending', 'Request changed, expired or already reviewed.')
      const result = apply ? apply(current.action) : null
      this.db.prepare('UPDATE proposals SET state=?,result=? WHERE id=?')
        .run(state, JSON.stringify(result), item.id)
      return this.proposal(item.id)
    })
  }
}

function checkAction({ reaction, emoji, reply_to, reply_part }) {
  check((reaction === 'emoji') === (emoji !== undefined), 'invalid_input', 'Use emoji with reaction emoji, and only then.')
  check(reply_part === undefined || reply_to !== undefined, 'invalid_input', 'Use reply_part only with reply_to.')
}

export class Simulator extends Reviewed {
  get mode() { return 'demo' }

  propose(kind, { request_id, ...params }) {
    return this.queue(request_id, { kind, ...params, ...this.prepare({ kind, ...params }) })
  }

  prepare({ kind, ...params }) {
    check(!params.service, 'unsupported_action', 'Use live mode to send SMS.')
    checkAction({ ...params, reply_to: kind === 'reply' ? params.target : params.reply_to })
    const destination = params.chat ? this.chat(params.chat) : { members: params.members ?? [params.address] }
    for (const target of [params.target, params.reply_to]) {
      if (target) this.requireMessage(params.chat, target)
    }
    return { destination }
  }

  decide(item, accept) {
    return accept ? this.claim(item, 'simulated', action => this.simulate(action)) : this.deny(item)
  }

  attachment({ target, part = 0 }, limit) {
    const file = this.message(this.locate(target)).files?.[part]
    checkAttachment(file, limit)
    return { ...file, part }
  }

  async withAttachment(ref, limit, use) {
    const file = this.attachment(ref, limit)
    return inWorkFolder(temp => {
      writeFileSync(temp, this.db.prepare('SELECT bytes FROM uploads WHERE digest=?').get(file.digest).bytes, { mode: 0o600 })
      return use(temp, file)
    })
  }

  simulate(action) {
    const id = randomUUID()
    if (['read', 'typing'].includes(action.kind)) return { chat: action.chat }
    const { address, members = [address], title = members.join(', ') } = action
    const chat = action.chat ?? address ?? randomUUID()
    if (action.chat) check(JSON.stringify(action.destination) === JSON.stringify(this.chat(chat)),
      'destination_changed', 'The recipient list changed. Create a new request.')
    else append(this.db, { chats: [{ id: chat, title, members }], messages: [] })
    const message = {
      id, chat, sender: 'me', time: new Date().toISOString(),
      text: action.text ?? null, reply_to: action.target ?? action.reply_to, reaction: reactionLabel(action),
      files: action.files,
      ...(action.reaction ? { content: { part: action.part ?? 0 } } : action.reply_part && { content: { reply_part: action.reply_part } })
    }
    append(this.db, { chats: [], messages: [message] })
    return { message: id, chat }
  }
}

function checkAttachment(row, { size, photo }) {
  check(row, 'unknown_attachment', 'Use a part number from the files list of this message.')
  check(!photo || kindOf(row) === 'photo', 'not_a_photo', `${row.name} is not a photo.`)
  check(row.size <= size, 'too_large', `The attachment is larger than ${size / 1024 ** 2} MiB.`)
}

// Whoever asks gets the copy, so each check reads that one and not the file it was made from.
async function copySaved(db, { state, digest, size }, { cloud, guid, mmcs, imported = { cloud, guid } }, limit, temp) {
  if (!imported.cloud) return false
  const stored = async (record, copied) => record === cloud && state === 'downloaded' && copied === digest &&
    (!size || statSync(temp).size === size) && intact(db, record, temp)
  for (const listed of cloudRecords(db, imported)) {
    try {
      const copied = await savedDigest(savedFile(dataPath('openbubbles/attachments'), listed.record), temp, limit.size)
      if (copied && (mmcs ? await provenLive(mmcs, temp)
        : await stored(listed.record, copied) || await provenWhole(db, listed, temp))) return true
    } catch {}
    rmSync(temp, { force: true })
  }
  return false
}

const stamp = path => {
  const { ino, size, ctimeMs } = lstatSync(path, { throwIfNoEntry: false }) ?? {}
  return [ino, size, ctimeMs].join()
}
const unchanged = files => [...files].every(([path, known]) => stamp(path) === known)

async function inWorkFolder(use) {
  const work = mkdtempSync(join(tmpdir(), 'freebubbles-'))
  try {
    return await use(join(work, 'file'))
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
}

export const importRunning = () => lockHeld('import.lock')
export const receiverRunning = () => lockHeld(receiverLock)

function bindAccount(db, registered) {
  const hash = value => createHash('sha256').update(value).digest('hex')
  const account = hash(JSON.stringify(registered.toSorted()))
  const aliases = registered.map(hash)
  db.exec(`CREATE TABLE IF NOT EXISTS session (id INTEGER PRIMARY KEY, account TEXT);
    CREATE TABLE IF NOT EXISTS session_aliases (alias TEXT PRIMARY KEY)`)
  const current = db.prepare('SELECT account FROM session WHERE id=1')
  const known = db.prepare('SELECT 1 FROM session_aliases WHERE alias=?')
  if (current.get()?.account === account && known.get(aliases[0])) return account
  return transaction(db, () => {
    const previous = current.get()
    check(!previous || previous.account === account || aliases.some(alias => known.get(alias)),
      'session_changed', 'No matching account aliases. Restore the previous aliases for this store. For another account, use a separate FREEBUBBLES_HOME and setup --state directory.')
    db.prepare('INSERT OR REPLACE INTO session VALUES (1, ?)').run(account)
    db.exec('DELETE FROM session_aliases')
    const add = db.prepare('INSERT OR IGNORE INTO session_aliases VALUES (?)')
    for (const alias of aliases) add.run(alias)
    return account
  })
}

function resolveChat(db, { members, title, conversation, isGroup, own }) {
  const group = conversation ? `group:${conversation.toLowerCase()}` : null
  const known = group && db.prepare('SELECT title, members FROM chats WHERE id=?').get(group)
  const id = isGroup || members.length > 1 || title?.trim() || known
    ? group ?? memberGroup(JSON.stringify(members))
    : members[0]
  return { id, title: title || givenTitle(known) || members.join(', '), members, group_id: conversation, own }
}

const givenTitle = row => row && row.title !== JSON.parse(row.members).join(', ') ? row.title : null

// The newest live message says who is in a chat, and which own address it uses. Our own sends only repeat what is stored.
// Earlier versions could open a copy of a group under its ID in lower case. The original, which sorts first, wins.
function saveChat(db, { group_id, own, ...chat }, { time, echo }) {
  const at = new Date(Math.min(Date.parse(time), Date.now())).toISOString()
  const known = db.prepare('SELECT seen, title FROM chats LEFT JOIN routes ON chat=id WHERE id=?').get(chat.id)
  if (known && (echo || known.seen > at)) return
  if (known && chat.id.startsWith('group:') && chat.title !== known.title) {
    const renamed = db.prepare(`SELECT 1 FROM events WHERE chat=? AND kind='rename_message'
      AND id NOT IN (SELECT id FROM import_loose) AND json_extract(data,'$.name')=?
      AND julianday(time)>=julianday(?)`).get(chat.id, known.title, at)
    if (renamed) chat.title = known.title
  }
  append(db, { chats: [chat], messages: [] })
  db.prepare(`INSERT INTO routes VALUES (?,?,?,?) ON CONFLICT(chat) DO UPDATE SET
    group_id=coalesce(min(excluded.group_id, group_id), excluded.group_id, group_id),
    own=coalesce(iif(excluded.group_id > group_id, NULL, excluded.own), iif(seen IS NULL, NULL, own)), seen=excluded.seen`).run(chat.id, group_id ?? null, own ?? null, at)
}

// Whether the joins and leaves after `since` contradict this list of people. The owner counts as `me`.
// Loose ones may be from another group, so they can add a contradiction but not take one away.
function disputed(db, chat, members, since, own) {
  const events = db.prepare(`SELECT e.kind, e.sender, e.data, iif(e.chat=$chat AND l.live, NULL, l.key) key
    FROM events e LEFT JOIN import_loose l ON l.id=e.id
    WHERE e.kind IN ('change_participants','group_action') AND e.time > $since AND (e.chat=$chat OR (l.key IS NOT NULL AND l.key IN (${maybeKeys})))
    ORDER BY e.time, e.seq`).all({ $chat: chat, $since: since ?? '' })
  return [null, ...new Set(events.map(({ key }) => key).filter(Boolean))]
    .some(key => contradicts(events.filter(event => event.key === null || event.key === key), members, own))
}

function contradicts(events, members, own) {
  const present = new Map()
  for (const { kind, sender, data } of events) {
    const { added = [], removed = [], code, handle } = JSON.parse(data) ?? {}
    if (kind === 'group_action') {
      if (!code) present.set(sender, false)
      continue
    }
    const note = (people, here) => people.forEach(person => present.set(own.includes(person) ? 'me' : person, here))
    note(code == null && Array.isArray(handle) ? handle : added, true)
    note(removed, false)
  }
  return [...present].some(([person, here]) => here !== (person === 'me' || members.includes(person)))
}

const partText = parts => {
  const text = parts.filter(part => part.type === 'text' || part.type === 'mention')
  return text.length ? text.map(part => part.text).join('') : null
}
const publicParts = parts => parts.map(({ source, ...part }) => part)
const partFiles = parts => parts.filter(part => part.type === 'attachment')
  .map(({ name, mime, size, idx, live_photo }) => ({ name, mime, size, part: idx, live_photo }))

function receivedParts(received, service) {
  const parts = []
  for (const [idx, part] of received.entries()) {
    const previous = parts.at(-1)
    if (service === 'sms' && part.mime?.toLowerCase() === 'application/smil') continue
    if (part.iris && previous?.type === 'attachment' && !previous.iris && !previous.live_photo) {
      const { name, size, source } = part
      Object.assign(previous, { live_photo: true, source: { ...previous.source, video: { name, size, source } } })
    } else parts.push({ ...part, idx: part.idx ?? idx })
  }
  return parts
}

function storeAttachments(db, message, parts) {
  const attachments = parts.filter(part => part.type === 'attachment')
  if (!attachments.length) return
  const put = db.prepare('INSERT OR REPLACE INTO attachments (message,part,name,mime,uti,size,source) VALUES (?,?,?,?,?,?,?)')
  const known = db.prepare('SELECT source FROM attachments WHERE message=? AND part=?')
  for (const { idx, name, mime, uti, size, source } of attachments) {
    // The file from iCloud that this part had. It only counts if it proves to be the same as the live one.
    const { cloud, guid } = JSON.parse(known.get(message, idx)?.source ?? '{}')
    put.run(message, idx, name, mime, uti, size, JSON.stringify({ ...source, ...(source.mmcs && cloud && { imported: { cloud, guid } }) }))
  }
}

function openChat(db, chat, { time, echo }) {
  saveChat(db, chat, { time, echo })
  const put = db.prepare('INSERT OR IGNORE INTO contacts VALUES (?,?)')
  for (const member of chat.members) put.run(member, member)
}

function insertMessage(db, { id, sender, time, echo }, chat, body) {
  openChat(db, chat, { time, echo })
  const { inserted } = append(db, { chats: [], messages: [{ id, chat: chat.id, sender, time, ...body }] })
  // Only for a message that is new here. The engine names no chat for an unsend, so its sender has to match.
  const early = inserted ? db.prepare("SELECT target, sender, time, data FROM events WHERE target=? AND kind='unsend' AND sender=? ORDER BY seq").all(id, sender) : []
  for (const event of early) recordUnsend(db, decodeEvent(event))
  if (sender === 'me') settleSend(db, id, { chat: chat.id, ...(body.service === 'sms' && { sms: 'pending' }) })
}

function settleSend(db, message, details) {
  return db.prepare(`UPDATE proposals SET state=?, result=? WHERE json_extract(result,'$.message')=? AND state IN ('sending','unknown')`)
    .run('accepted', JSON.stringify({ message, ...details, confirmed: true }), message).changes > 0
}

// The engine confirmed a send after the process that asked for it had stopped waiting.
function recordConfirm(db, { uuid, ok }) {
  const row = db.prepare(`SELECT action, expires, json_extract(result,'$.chat') chat FROM proposals WHERE json_extract(result,'$.message')=?
    AND state IN ('sending','unknown')`).get(uuid)
  if (!row || !ok) return false
  const { destination, text, files, target, reply_to = target, service, sender, ...action } = JSON.parse(row.action)
  const { members, id = row.chat ?? members[0], title = members.join(', ') } = destination
  insertMessage(db, { id: uuid, sender: 'me', time: new Date(row.expires - 300000).toISOString(), echo: true }, { id, title, members, ...(service !== 'sms' && { own: sender, group_id: row.chat?.slice('group:'.length).toUpperCase() }) }, {
    text: text ?? null, reply_to, service: service ?? 'imessage', reaction: reactionLabel(action), content: { part: action.part, reply_part: action.reply_part, ...(service === 'sms' && { sms: { is_phone: false, using_number: sender } }) },
    files: files?.map(({ name, size }, part) => ({ name, mime: typeOf(name).mime, size, part }))
  })
  const loose = looseItem(db, uuid)
  if (loose && !loose.live) moveLoose(db, uuid, loose.key, id)
  return true
}

function moveLoose(db, id, key, chat) {
  db.prepare('UPDATE messages SET chat=? WHERE id=?').run(chat, id)
  settleLoose(db, id, key, chat, true)
}

// The iPhone passes on the SMS it receives, so the engine names the owner as sender. Who wrote it is in `from_handle`,
// which is empty when the owner wrote it. The engine leaves out the `tel:` that its participants have.
function smsAuthor(from_handle, own) {
  const author = 'tel:' + from_handle.replace(/^tel:/, '')
  return own.includes(author) ? 'me' : author
}

function recordMessage(db, event, chat, own) {
  if (event.legacy) return insertMessage(db, event, chat, { ...payloads.legacy.parse(event.data), content: {} })
  const { reply_to, service, parts: received, effect, ...details } = payloads.message.parse(event.data)
  const parts = receivedParts(received, service)
  const content = Object.fromEntries(Object.entries({
    parts: publicParts(parts), effect: effects.get(effect) ?? effect, ...details
  }).filter(([, value]) => value != null))
  const writer = details.sms?.from_handle
  const sender = event.sender === 'me' && writer ? smsAuthor(writer, own) : event.sender
  storeAttachments(db, event.id, parts)
  insertMessage(db, { ...event, sender }, chat, { text: partText(parts), reply_to, service, content, files: partFiles(parts) })
  if (writer && !details.verification_failed) noteForwarding(db, true, event.time)
}

function recordReaction(db, event, chat) {
  check(event.target, 'invalid_input', 'The reaction has no target.')
  const { part, reaction, emoji, enable, app } = payloads.react.parse(event.data)
  const name = reaction === 'emoji' ? emoji || 'emoji' : reactions[reaction]
  insertMessage(db, event, chat, {
    text: null, reply_to: event.target, reaction: enable ? name : `-${name}`,
    content: { part: part ?? 0, ...(app != null && { app }) }
  })
}

// The parts that the sender of a message unsent. An import that left some out keeps `content` empty, so the events name them.
const unsentParts = (db, message) => db.prepare(`SELECT value part FROM messages, json_each(content,'$.unsent_parts') WHERE messages.id=?
  UNION SELECT json_extract(e.data,'$.part') FROM messages m JOIN events e ON e.target=m.id AND e.kind='unsend' AND e.sender=m.sender
    WHERE m.id=? AND m.content IS NULL AND m.unsent IS NOT NULL`).all(message, message).map(row => row.part)

// Which of the stored parts an unsend means. An import stores files apart from the parts, and its text as part 0. See textPart.
function storedPart({ files, content }, gone, part) {
  const listed = JSON.parse(files)
  if (isWhole(JSON.parse(content)?.parts ?? [], listed, gone)) return part
  return part === textPart([...listed.map(file => file.part), ...gone]) ? 0 : null
}

function replaceParts(db, target, part, replacement, time, field, at = part) {
  const row = db.prepare('SELECT text,files,content FROM messages WHERE id=?').get(target)
  if (!row) return null
  const content = JSON.parse(row.content) ?? { from_import: true }
  const parts = content.parts ?? (row.text === null ? [] : [{ type: 'text', idx: 0, text: row.text }])
  const previous = parts.filter(item => item.idx === at)
  const start = parts.findIndex(item => item.idx === at)
  let files = row.files
  if (start !== -1) {
    content.parts = [...parts.slice(0, start), ...publicParts(replacement),
      ...parts.slice(start).filter(item => item.idx !== at)]
    db.prepare('DELETE FROM attachments WHERE message=? AND part=?').run(target, part)
    storeAttachments(db, target, replacement)
    if ([...previous, ...replacement].some(item => item.type === 'attachment')) files = JSON.stringify(partFiles(content.parts))
  } else {
    content.parts = parts
  }
  const gone = unsentParts(db, target)
  if (gone.length) content.unsent_parts = gone
  db.prepare(`UPDATE messages SET content=?,text=?,files=?,${field}=? WHERE id=?`)
    .run(JSON.stringify(content), partText(content.parts), files, time, target)
  return previous
}

function recordEdit(db, event) {
  check(event.target, 'invalid_input', 'The edit has no target.')
  const { part, parts: received } = payloads.edit.parse(event.data)
  if (db.prepare("SELECT 1 FROM events WHERE target=? AND kind='unsend' AND sender=? AND json_extract(data,'$.part')=?").get(event.target, event.sender, part)) return { part, parts: [], previous: [] }
  const parts = received.map(item => ({ ...item, idx: item.idx ?? part }))
  const previous = replaceParts(db, event.target, part, parts, event.time, 'edited') ?? []
  return { part, parts: publicParts(parts), previous }
}

function recordUnsend(db, event) {
  check(event.target, 'invalid_input', 'The unsend has no target.')
  const { part } = payloads.unsend.parse(event.data)
  // Only for the one who wrote the message. For any other sender, what an import stored stays as it is.
  const own = db.prepare('SELECT files,content FROM messages WHERE id=? AND sender=?').get(event.target, event.sender)
  const gone = own && unsentParts(db, event.target)
  const known = replaceParts(db, event.target, part, [{ type: 'unsent', idx: part }], event.time, 'unsent', own ? storedPart(own, gone, part) : part)
  if (own) {
    db.prepare(`UPDATE messages SET content=json_set(content,'$.unsent_parts',json(?)),
      files=(SELECT json_group_array(json(value)) FROM json_each(files) WHERE json_extract(value,'$.part') IS NOT ?) WHERE id=?`)
      .run(JSON.stringify([...new Set([...gone, part])]), part, event.target)
    db.prepare('DELETE FROM attachments WHERE message=? AND part=?').run(event.target, part)
  }
  db.prepare(`UPDATE events SET data=json_set(data,'$.parts',json('[]'),'$.previous',json('[]'))
    WHERE kind='edit' AND target=? AND json_extract(data,'$.part')=? AND (? OR sender=?)`).run(event.target, part, Number(Boolean(known)), event.sender ?? null)
  return { part }
}

function recordRename(db, event, chat) {
  const { name = null } = payloads.rename_message.parse(event.data)
  const previous = db.prepare('SELECT title,members FROM chats WHERE id=?').get(chat.id)
  saveChat(db, { ...chat, title: name?.trim() ? name : chat.members.join(', ') }, event)
  return { name, previous: previous?.title ?? null }
}

function recordParticipants(db, event, chat, handles) {
  const { participants, group_version } = payloads.change_participants.parse(event.data)
  const members = [...new Set(participants.filter(handle => !handles.includes(handle)))].sort()
  const row = db.prepare('SELECT title,members FROM chats WHERE id=?').get(chat.id)
  const previous = row ? JSON.parse(row.members) : []
  saveChat(db, { ...chat, title: chat.title === chat.members.join(', ') ? members.join(', ') : chat.title, members }, event)
  return { members, added: members.filter(handle => !previous.includes(handle)),
    removed: previous.filter(handle => !members.includes(handle)), group_version }
}

function mark(field) {
  return (db, { id, time }) => Boolean(db.prepare(`UPDATE messages SET ${field}=coalesce(${field},?)
    WHERE id=? AND ${field} IS NULL`).run(time, id).changes)
}

// Who reported what stays, also before the message is here. The first report of each counts.
const isOwn = (handles, sender) => handles.some(handle => handle.toLowerCase() === sender)
function receipt(field) {
  const update = mark(field)
  return (db, event, chat, handles) => {
    const { id, time, data } = event
    const sender = event.sender.toLowerCase()
    const kept = !data.verification_failed && db.prepare('INSERT OR IGNORE INTO receipts VALUES (?,?,?,?)')
      .run(id, isOwn(handles, sender) ? 'me' : sender, field, time).changes
    return update(db, event) || Boolean(kept)
  }
}

const wrongSender = `sender='me' AND service='sms' AND content GLOB '*"from_handle":"[^"]*'`

// These indexes hold only the rows that may still need a repair, so a connect does not read the whole store to find none.
// They are part of the file: a row that an older version writes wrong gets in too, which a mark for "repaired" would miss.
// GLOB takes any text. A JSON function in an index would refuse to store a message whose content it cannot read.
function indexRepairs(db) {
  try {
    db.exec(`CREATE INDEX IF NOT EXISTS wrong_times ON messages(seq)
        WHERE time<'1971' OR read<'1971' OR delivered<'1971' OR edited<'1971' OR unsent<'1971';
      CREATE INDEX IF NOT EXISTS wrong_event_times ON events(seq) WHERE time<'1971';
      CREATE INDEX IF NOT EXISTS wrong_senders ON messages(seq) WHERE ${wrongSender}`)
  } catch (error) {
    if (!cannotStore(error)) throw error
  }
}

// Version 0.6.0 read the engine's milliseconds as nanoseconds, so live events got dates in January 1970.
// What is left of such a date is exact to 1000 seconds. An import from iCloud brings the exact time.
function repairTimes(db) {
  const columns = { messages: ['time', 'read', 'delivered', 'edited', 'unsent'], events: ['time'], sms_forwarding: ['time'] }
  for (const [table, names] of Object.entries(columns)) for (const name of names) {
    db.exec(`UPDATE ${table} SET ${name}=strftime('%Y-%m-%dT%H:%M:%SZ', round(unixepoch(${name},'subsec')*1000)*1000, 'unixepoch')
      WHERE ${name} < '1971'`)
  }
}

// Version 0.6.0 stored every SMS that the iPhone passed on as sent by the owner.
function repairSmsSenders(db, own) {
  const wrong = db.prepare(`SELECT id, json_extract(content,'$.sms.from_handle') writer FROM messages WHERE ${wrongSender}
    AND json_extract(content,'$.sms.from_handle')<>'' AND json_extract(content,'$.verification_failed') IS NULL`).all()
  const put = db.prepare('UPDATE messages SET sender=? WHERE id=?')
  for (const { id, writer } of wrong) put.run(smsAuthor(writer, own), id)
}

function noteForwarding(db, enabled, time) {
  const known = db.prepare('SELECT time FROM sms_forwarding WHERE id=1').get()
  if (known && Date.parse(known.time) > Date.parse(time)) return
  db.prepare('INSERT OR REPLACE INTO sms_forwarding VALUES (1,?,?)').run(Number(enabled), time)
}

function recordSmsActivation(db, event) {
  const { enabled, verification_failed } = payloads.enable_sms_activation.parse(event.data)
  if (event.sender === 'me' && !verification_failed) noteForwarding(db, enabled, event.time)
  return { enabled, ...(verification_failed && { verification_failed }) }
}

function setSmsSent(db, message, ok, requested) {
  return db.prepare(`UPDATE messages SET content=json_set(coalesce(content,'{"imported":true}'),'$.sms.sent',json(?))
    WHERE id=? AND sender='me' AND service='sms' AND (? OR json_type(content,'$.sms') IS NOT NULL)`)
    .run(String(ok), message, Number(requested)).changes
}

function recordSmsConfirm(db, event) {
  const { ok, verification_failed } = payloads.sms_confirm_sent.parse(event.data)
  if (verification_failed) return { ok, verification_failed }
  if (ok) noteForwarding(db, true, event.time)
  const message = event.target ?? event.id
  recordConfirm(db, { uuid: message, ok: true })
  const { changes } = db.prepare(`UPDATE proposals SET state=?, result=json_set(result,'$.sms',?)
    WHERE state='accepted' AND json_extract(result,'$.sms') IS NOT NULL AND json_extract(result,'$.message')=?`)
    .run(ok ? 'accepted' : 'failed', ok ? 'sent' : 'failed', message)
  event.target = setSmsSent(db, message, ok, changes) ? message : null
  return { ok }
}

const intake = {
  message: [recordMessage, 'messages'],
  react: [recordReaction, 'messages'],
  edit: [recordEdit, 'events'],
  unsend: [recordUnsend, 'events'],
  delivered: [receipt('delivered')],
  read: [receipt('read')],
  message_read_on_device: [mark('read')],
  mark_unread: [(db, { id }) => Boolean(db.prepare('UPDATE messages SET read=NULL WHERE id=? AND read IS NOT NULL').run(id).changes)],
  rename_message: [recordRename, 'events'],
  change_participants: [recordParticipants, 'events'],
  sms_confirm_sent: [recordSmsConfirm, 'events'],
  enable_sms_activation: [recordSmsActivation, 'events']
}
const generic = [(db, event) => event.data, 'events']

function eventJSON(data) {
  return JSON.stringify(data, function (key, value) {
    return key === 'source' && this.type === 'attachment' ? undefined : value
  })
}

const handleOf = value => (value.includes('@') ? 'mailto:' : 'tel:') + value.replace(/^(mailto:|tel:)/, '')
const isGroup = (kind, destination) => kind === 'groupsend' || Boolean(destination.id?.startsWith('group:'))
const chatOf = (kind, destination) => destination.id ?? (kind === 'direct' ? destination.members[0] : null)
const groupGuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

const destinationChanged = 'Nothing was sent. The account or the people in this chat changed. Check who is in it, then create a new request.'

const hasImportScope = db => db.prepare("SELECT 1 FROM sqlite_schema WHERE name='import_state'").get()
  && db.prepare("SELECT 1 FROM import_state WHERE phase IN ('changes', 'pending')").get()

export class OpenBubbles extends Reviewed {
  get mode() { return 'live' }
  get storage() { return 'openbubbles' }
  get fileLimit() { return sendLimit }
  get arrived() { return `NOT ${fromImport} AND json_extract(m.content,'$.imported') IS NULL` }
  #stopping = new AbortController()
  #sending = new Map()
  #saves = new Map()
  engine = new Engine()

  tapbackRetry(action, { implicit = false, claiming = false } = {}) {
    const { chat, target, part = 0 } = action
    const label = reactionLabel(action)
    const rows = this.db.prepare(`SELECT id, action, state, result FROM proposals
      WHERE json_extract(action,'$.kind')='tapback' AND json_extract(action,'$.account') IS ?
      AND json_extract(action,'$.chat')=? AND json_extract(action,'$.target')=?
      AND coalesce(json_extract(action,'$.part'),0)=?
      AND (state IN ('sending','unknown') OR (? AND expires>? AND state IN ('pending','accepted')))
      ORDER BY state IN ('sending','unknown') DESC, rowid DESC`)
      .all(this.account ?? null, chat, target, part, Number(implicit && !claiming), Date.now())
    for (const row of rows) {
      const same = reactionLabel(JSON.parse(row.action)) === label
      if (row.state === 'sending' || row.state === 'unknown') {
        check(!claiming && same, 'tapback_unconfirmed',
          'An earlier tapback on this message may have gone out. Check get_request with its request_id and get_message for the target. Do not send again while uncertain.',
          { request_id: row.id })
        return this.proposal(row.id)
      }
      if (!same) continue
      if (row.state === 'pending') return this.proposal(row.id)
      const latest = this.db.prepare(`SELECT id, reaction FROM messages WHERE chat=? AND reply_to=? AND sender='me'
        AND reaction IS NOT NULL AND coalesce(json_extract(content,'$.part'),0)=?
        ORDER BY unixepoch(time,'subsec') DESC, ${reactionSequence} DESC, seq DESC LIMIT 1`)
        .get(chat, target, part)
      if (latest?.reaction === label && latest.id === JSON.parse(row.result)?.message) return this.proposal(row.id)
      break
    }
  }

  propose(kind, { request_id, ...params }, state) {
    const action = { kind, ...params }
    return this.queue(request_id, { ...action, ...this.prepare(action) }, state)
  }

  // Only what is stored here by now can count. Who is in the group when Apple delivers, nobody can check.
  sameDestination(action) {
    const current = this.prepare(action)
    check(current.account === action.account && JSON.stringify(current.destination) === JSON.stringify(action.destination),
      'destination_changed', destinationChanged)
    return current
  }

  async decide(item, accept, { checkSend, expected } = {}) {
    if (!accept) return this.deny(item)
    const { destination } = item.action
    check(this.sameDestination(item.action).sender === item.action.sender, 'destination_changed', destinationChanged)
    const action = { ...item.action, uuid: randomUUID().toUpperCase() }
    let stopped
    const stopAs = (state, verify) => {
      try {
        verify()
      } catch (error) {
        stopped = state
        throw error
      }
    }
    action.checkSend = () => {
      if (checkSend) stopAs(item.state, checkSend)
      stopAs('failed', () => this.sameDestination(item.action))
    }
    const claimed = { message: action.uuid }
    if (action.kind === 'groupsend') {
      claimed.chat = action.service === 'sms' ? memberGroup(JSON.stringify(destination.members)) : `group:${randomUUID()}`
      action.group = claimed.chat
    }
    const finished = new AbortController()
    try {
      await this.write(() => {
        action.checkSend()
        this.claim(item, 'sending', () => {
          if (action.kind === 'tapback' && action.input) this.tapbackRetry(action, { claiming: true })
          return claimed
        }, expected)
        this.#sending.set(action.uuid, finished.signal)
      })
      const settle = (state, result, open = '') => this.db.prepare(`UPDATE proposals SET state=?,result=? WHERE id=? ${open}`)
        .run(state, JSON.stringify(result), item.id).changes
      let result
      try {
        result = await this.deliver(action)
      } catch (error) {
        const state = stopped ?? (error.code === 'engine_busy' ? item.state
          : { upload_failed: 'failed', unknown_file: 'failed', no_sms_phone: 'failed', phone_lookup_failed: 'failed' }[error.code] ?? 'unknown')
        if (await retryBusy(this.db, () => settle(state, state === 'unknown' ? claimed : null, "AND state='sending'"))) throw error
        return this.proposal(item.id)
      }
      await retryBusy(this.db, () => transaction(this.db, () => {
        if (result.sms === 'pending') result.sms = this.relayed(result.message)
        settle(result.sms === 'failed' ? 'failed' : 'accepted', result)
      }))
      return this.proposal(item.id)
    } finally {
      this.#sending.delete(action.uuid)
      finished.abort()
      if (action.files) await retryBusy(this.db, () => this.dropUploads()).catch(() => {})
    }
  }

  async sendOutcome(item, signal) {
    if (item.action.held_by) item = this.proposal(item.action.held_by)
    if (item.state !== 'sending') return item
    const message = item.result?.message
    const finished = this.#sending.get(message)
    if (!finished) return item
    const until = AbortSignal.any(signal ? [finished, signal] : [finished])
    if (!until.aborted) await new Promise(resolve => until.addEventListener('abort', resolve, { once: true }))
    signal?.throwIfAborted()
    const current = this.proposal(item.id)
    if (current.state === 'pending' || (current.state === 'sending' && current.result?.message !== message)) return item
    return current
  }

  async connect(state = sessionPath(), enroll) {
    const { engine } = this
    const ready = Promise.withResolvers()
    try {
      await engine.start(state, async event => {
        if (await ready.promise) await this.receive(event, engine)
      }, { allowEmpty: Boolean(enroll), owner: Boolean(this.lock), standby: () => !enroll && this.receiverStarting(),
        receiveBatch: async events => await ready.promise && this.receiveBatch(events, engine) })
      if (enroll) await enroll(engine)
      const status = await engine.call('status')
      if (!status?.connected) throw problem(status?.problem ?? 'not_signed_in')
      if (engine.child) await this.write(() => indexRepairs(this.db))
      if (engine.child) await this.write(() => transaction(this.db, () => repairTimes(this.db)))
      this.handles = handles.parse(status.handles)
      this.account = await this.write(() => bindAccount(this.db, this.handles))
      if (engine.child) await this.write(() => transaction(this.db, () => repairSmsSenders(this.db, this.handles)))
      if (engine.child) {
        engine.recordedStart = () => this.outage()?.since
        engine.outageStart = engine.recordedStart()
        engine.look()
      }
      if (this.stays) {
        await this.observe(engine)
        await engine.share(this.handles)
      }
    } catch (error) {
      ready.resolve(false)
      throw error
    }
    ready.resolve(true)
    await engine.received
    if (engine.failure) throw engine.failure
    engine.ready = true
    if (!engine.child) return
    this.write(() => this.dropUploads()).catch(() => {})
    this.indexSearch(engine).catch(() => {})
  }

  receiverStarting() {
    if (!receiverRunning()) return false
    const row = this.db.prepare('SELECT problem FROM receiver').get()
    if (row?.problem) {
      const { code, message } = JSON.parse(row.problem)
      throw new Problem(code, message)
    }
    return true
  }

  online() {
    if (this.engine.ready && !this.engine.failure) return
    return this.connecting ??= this.reconnect().finally(() => { this.connecting = undefined })
  }

  async reconnect() {
    if (this.engine.failure) {
      await this.engine.exited()
      if (this.ended) throw this.engine.failure
      this.engine = new Engine()
    }
    try {
      await this.connect()
      await this.observe(this.engine)
    } catch (cause) {
      const error = cause instanceof Problem ? cause : problem('engine_error')
      this.engine.close(error)
      if (!this.ended) await this.report(error)
      throw error
    }
  }

  outage() {
    const row = this.db.prepare('SELECT problem FROM receiver').get()
    return row?.problem ? JSON.parse(row.problem) : undefined
  }

  // The outages that ended lately, newest first. `since` is the `problem_since` of each. Nothing notes who was told, so an answer
  // that gets lost, or another client, takes nothing away.
  endedOutages() {
    return this.db.prepare('SELECT since, until, recovery FROM outages WHERE coalesce(checked, until) > ? AND since IS NOT ? ORDER BY since DESC')
      .all(new Date(Date.now() - outagesShownMs).toISOString(), this.outage()?.since ?? null)
  }

  // What others sent from `since` on and before `until`, and only an import brought, by chat. A message that also came live, even
  // later, is not here. One that fits two outages belongs to the one that began last. An import stores each time in the same form.
  recovered({ since, until }, matching) {
    const instant = `(SELECT ${messageTime} FROM (SELECT ? time))`
    const rows = this.db.prepare(`SELECT chat, seq, messages, last_added FROM (
        SELECT chat, seq, instant, count(*) OVER (PARTITION BY chat) messages, max(seq) OVER (PARTITION BY chat) last_added,
          row_number() OVER (PARTITION BY chat ORDER BY instant DESC, seq DESC) place
        FROM (SELECT chat, seq, ${messageTime} instant FROM messages m WHERE ${messageTime} >= ${instant} AND ${messageTime} < ${instant}
          AND sender<>'me' AND reaction IS NULL AND ${fromImport}
          AND NOT EXISTS (SELECT 1 FROM outages o WHERE o.since > ? AND o.since <= m.time AND o.until > m.time)))
      WHERE place=1 ORDER BY instant DESC, seq DESC`).all(since, until, since)
    const message = this.db.prepare(`SELECT ${messageFields} ${fromMessages} WHERE m.seq=?`)
    return rows.filter(({ chat }) => !matching || matching.has(chat))
      .map(({ chat, seq, ...counts }) => ({ ...counts, seq, row: () => ({ ...this.chat(chat), last: this.decode(message.get(seq)) }) }))
  }

  async observe(engine) {
    if (!engine.child) return
    engine.look()
    const { problem: code } = engine
    await this.report(code && problem(code), engine)
  }

  // One outage keeps its start through every retry and restart, also when its reason changes. So whoever tells the owner can do it once.
  // Of several processes, the first to see it records it. Only the receiver, if one runs, changes or ends it.
  async report(error, engine = this.engine) {
    const now = error && (engine.problemSince ?? new Date().toISOString())
    const start = known => error && (known?.since ?? now)
    const same = known => known?.code === error?.code && known?.since === start(known)
    let known = this.outage()
    if (!same(known)) {
      await retryBusy(this.db, () => transaction(this.db, () => {
        known = this.outage()
        if (same(known) || (!this.lock && receiverRunning() && (known || !error))) return
        const row = error ? JSON.stringify({ code: error.code, message: error.message, since: start(known) }) : null
        this.db.prepare('INSERT OR REPLACE INTO receiver VALUES (1,?)').run(row)
        if (!error && known?.since) this.db.prepare(`INSERT INTO outages (since, until) VALUES (?,?)
          ON CONFLICT(since) DO UPDATE SET until=excluded.until, checked=NULL, recovery=NULL`).run(known.since, new Date().toISOString())
      })).catch(() => {})
    }
    engine.outageStart = start(known)
  }

  // Reconnects until the process ends. Of several processes, the one with the lock runs the engine and the others use it.
  async stayOnline({ owner = false, onOwner, onProblem = () => {} } = {}) {
    this.stays = true
    for (let delay = 1000; !this.ended; delay = Math.min(delay * 2, 30000)) {
      try {
        if (owner) this.lock ??= processLock(receiverLock)
        if (this.lock) await repairAdapter()
        await this.online()
        if (this.ended) return
        if (this.lock) {
          onOwner?.()
          onOwner = undefined
        }
        delay = 500
        await this.watch(this.engine)
      } catch (error) {
        if (this.ended) return
        onProblem(error)
      }
      if (!this.ended) await waitForInterval(delay, this.#stopping.signal, owner)
    }
  }

  async watch(engine) {
    while (!engine.failure) {
      await waitForInterval(checkEveryMs, engine.closeSignal)
      if (engine.failure || !engine.child) continue
      await engine.share(this.handles)
      await engine.call('status').catch(() => {})
      if (!engine.failure) await this.observe(engine)
      this.reportUnread(engine)
    }
  }

  // What was confirmed to Apple is stored by now, unless the engine could not read it. Apple does not send it again.
  reportUnread(engine) {
    if (engine.failure || engine.messages.busy) return
    const stored = this.db.prepare('SELECT 1 FROM messages WHERE id IN ($id, lower($id)) UNION ALL SELECT 1 FROM events WHERE id IN ($id, lower($id))')
    const lost = [...engine.confirmed.read()].filter(id => !stored.get({ id })).length
    if (!lost) return
    process.emitWarning(`The engine could not read ${lost === 1 ? 'a message' : `${lost} messages`} that Apple delivered, such as a reaction to a link. A later catch-up from iCloud can still bring what is missing.`)
  }

  async end() {
    this.ended = true
    this.#stopping.abort()
    await Promise.race([this.engine.yield(), sleep(15000, undefined, { ref: false })])
  }

  async indexSearch(engine) {
    while (!engine.failure && searchBacklog(this.db)) {
      const start = performance.now()
      await this.write(() => indexSearchChunk(this.db))
      await sleep(performance.now() - start)
    }
  }

  write(change, engine = this.engine) {
    return retryBusy(this.db, () => {
      if (engine.failure) throw engine.failure
      return change()
    })
  }

  // One commit for all, then the acknowledgements. If this fails, nothing is stored and the caller uses receive() for each event.
  async receiveBatch(events, engine) {
    const changes = await this.write(() => transaction(this.db, () => this.recordAll(events)), engine)
    engine.blocked = false
    if (changes.some(Boolean)) engine.notifyChange()
    for (const { ack } of events) if (ack) engine.ack(ack)
    return true
  }

  async receive(event, engine = this.engine) {
    let changed
    while (changed === undefined) {
      try {
        changed = await this.write(() => this.record(event), engine)
      } catch (error) {
        if (!cannotStore(error)) throw error
        engine.blocked = true
        engine.look()
        await sleep(2000, undefined, { ref: false })
      }
    }
    engine.blocked = false
    if (changed) engine.notifyChange()
    if (event.ack) engine.ack(event.ack)
  }

  arriveModified(event, chat) {
    openChat(this.db, chat, event)
    this.db.prepare(`INSERT INTO messages (id, chat, sender, time, text, reply_to, files, reaction, service, content, edited, unsent)
      SELECT ?, ?, sender, time, text, reply_to, files, reaction, service, json_remove(content,'$.from_import'), edited, unsent
      FROM messages WHERE id=? || ' (imported)'`).run(event.id, chat.id, event.id)
  }

  // An import can bring a message before the engine delivers it. It still has to reach whoever waits for new messages.
  takeImported(id) {
    return this.db.prepare(`UPDATE messages AS m SET id=id || ' (imported)' WHERE id=? AND NOT (${this.arrived})
      RETURNING chat, read, delivered, reaction, json_extract(content,'$.sms.sent') smsSent`).get(id)
  }

  replaceImported(id, { read, delivered, reaction, smsSent }) {
    const sameTapback = reaction && this.db.prepare(`SELECT old.seq FROM messages old JOIN messages m ON m.id=?
      WHERE old.id=? || ' (imported)' AND old.sender='me' AND m.sender=old.sender
        AND m.chat=old.chat AND m.reply_to=old.reply_to AND m.reaction=old.reaction
        AND coalesce(json_extract(m.content,'$.part'),0)=coalesce(json_extract(old.content,'$.part'),0)
        AND unixepoch(m.time,'subsec')=unixepoch(old.time,'subsec')`).get(id, id)
    if (sameTapback) this.db.prepare("UPDATE messages SET content=json_set(content,'$.reaction_seq',?) WHERE id=?").run(sameTapback.seq, id)
    if (smsSent != null) setSmsSent(this.db, id, Boolean(smsSent), true)
    this.db.prepare('UPDATE messages SET read=?, delivered=? WHERE id=?').run(read, delivered, id)
    this.db.prepare("DELETE FROM messages WHERE id=? || ' (imported)'").run(id)
  }

  // A receipt that comes before its message changes no message. After a crash both could come again, and then it would.
  recordAll(events) {
    const message = this.db.prepare('SELECT 1 FROM messages WHERE id=?')
    const early = []
    const changes = events.map(event => {
      if (intake[event.event]?.length === 1 && !message.get(event.id)) early.push(event.id)
      return this.record(event, (db, change) => change())
    })
    check(!early.some(id => message.get(id)), 'early_receipt', 'Store these events one by one.')
    return changes
  }

  record(input, within = transaction) {
    if (input.event === 'send_confirm') return within(this.db, () => recordConfirm(this.db, input))
    const { event: kind, ack, id, members, sender, title, time, conversation, isGroup, target, own, ...data } = frame.parse(input)
    const event = { kind: kind ?? 'message', legacy: (kind ?? 'message') === 'message' && data.parts === undefined,
      id, sender, time, echo: sender === 'me' && !ack, target: target ?? null, data }
    const [apply, table] = Object.hasOwn(intake, event.kind) ? intake[event.kind] : generic
    return within(this.db, () => {
      if (!table) return apply(this.db, event, null, this.handles ?? [])
      const known = this.db.prepare(table === 'messages'
        ? "SELECT json_extract(content,'$.from_import') modified FROM messages WHERE id=?"
        : 'SELECT 1 FROM events WHERE id=?').get(id)
      const loose = known && looseItem(this.db, id, table)
      const waiting = loose && !loose.live
      const imported = known && table === 'messages' && this.takeImported(id)
      if (known && !imported && !waiting) return false
      const found = resolveChat(this.db, { members, title, conversation, isGroup, own: data.service === 'sms' ? null : own })
      if (waiting && !imported && (table === 'messages' || isHash(found.id))) return this.settleWaiting(event, table, apply, loose, found)
      if (waiting && !imported) this.db.prepare('DELETE FROM events WHERE id=?').run(id)
      const chat = imported && !loose && imported.chat !== found.id ? { ...this.chat(imported.chat), own: found.own } : found
      const result = imported && known.modified ? this.arriveModified(event, chat) : apply(this.db, event, chat, this.handles ?? [])
      if (table === 'events') this.db.prepare('INSERT INTO events (id,kind,chat,sender,time,target,data) VALUES (?,?,?,?,?,?,?)')
        .run(id, event.kind, chat.id, sender, time, event.target, eventJSON(result))
      if (imported) this.replaceImported(id, imported)
      if (loose) settleLoose(this.db, id, loose.key, chat.id, Boolean(imported))
      return true
    })
  }

  // An edit that came before its message stays, and the message only goes to its chat.
  // A join or leave without a group ID stays where it is, because it still says something about that group.
  settleWaiting(event, table, apply, { key }, chat) {
    if (table === 'events') {
      apply(this.db, event, chat, this.handles ?? [])
      return true
    }
    openChat(this.db, chat, event)
    moveLoose(this.db, event.id, key, chat.id)
    return true
  }

  async checked() {
    if (this.engine.child) this.engine.look()
    else await this.engine.call('status')
    return this.status()
  }

  // An empty result can mean that nobody wrote, or that nothing could arrive. Whoever returns one adds this.
  // It asks over a connection of its own, because a send refuses to start during another request.
  async health(local, offlineStep) {
    const { engine } = this
    const own = engine.child && engine.ready && !engine.failure
    if (own) engine.look()
    const answer = own ? { problem: engine.problem, problem_since: engine.problemSince } : await Engine.ask()
    if (answer && !answer.problem) return {}
    const fault = answer ? problem(answer.problem) : this.outage()
    if (fault) return { problem: fault.message, problem_since: answer ? answer.problem_since : fault.since,
      ...(fault.code === 'offline' && offlineStep && { next: offlineStep }) }
    return !local || answer === null || this.stays || receiverRunning() ? {} : { problem: problem('not_running').message }
  }

  status() {
    if (this.engine.failure) throw this.engine.failure
    const { problem: code, problemSince } = this.engine
    return { ...super.status(), live: true, connected: code !== 'offline', engine: 'openbubbles', handles: this.handles,
      ...(code && { problem: problem(code).message, problem_since: problemSince }),
      ...(this.engine.skipped && { skipped_events: this.engine.skipped }) }
  }

  keychain() {
    return this.engine.call('keychain-status').then(keychainFields, error => {
      if (this.engine.failure || !(error instanceof Problem)) throw error
      return { keychain: 'unknown', keychain_reason: error.reason ?? error.code, history: 'unknown' }
    })
  }

  async smsAnswer(id) {
    const deadline = performance.now() + smsAnswerMs
    for (;;) {
      const change = this.engine.failure ? undefined : this.engine.nextChange()
      const item = this.proposal(id)
      const left = deadline - performance.now()
      if (item.result.sms !== 'pending' || left <= 0) return item
      await changeOrTimeout(change, Math.min(left, 1000))
    }
  }

  relayed(message) {
    const row = this.db.prepare("SELECT json_extract(content,'$.sms.sent') sent FROM messages WHERE id=?").get(message)
    return { 1: 'sent', 0: 'failed' }[row?.sent] ?? 'pending'
  }

  async sms() {
    try {
      const { numbers } = await this.engine.call('sms-status', { only_status: true })
      if (!numbers.length) return smsFields('no_phone')
      return smsFields(this.db.prepare('SELECT 1 FROM sms_forwarding WHERE enabled=1').get() ? 'on' : 'off')
    } catch (error) {
      if (this.engine.failure || !(error instanceof Problem)) throw error
      return smsFields('unknown')
    }
  }

  // Earlier versions stored contact numbers without their country code.
  async repairContacts() {
    if (this.db.prepare('PRAGMA user_version').get().user_version) return
    if (this.db.prepare("SELECT 1 FROM contacts WHERE handle GLOB 'tel:[0-9]*' AND length(handle)>10 AND name<>handle LIMIT 1").get()) await this.syncContacts()
  }

  // Only the owner turns this on. Names that came once with setup are no permission to read them again. A new revision when it
  // stops keeps a list that is still on its way from being saved, also if the owner turns it on again.
  setContactRefresh(auto) {
    return this.write(() => auto
      ? this.db.prepare('INSERT INTO contact_refresh (id,auto,tried) VALUES (1,1,?) ON CONFLICT(id) DO UPDATE SET auto=1, tried=excluded.tried').run(new Date().toISOString())
      : this.db.exec('UPDATE contact_refresh SET auto=0, revision=revision+1 WHERE auto=1'))
  }

  contactRefresh() {
    return this.db.prepare('SELECT auto, revision, last FROM contact_refresh').get() ?? { auto: 0, revision: 0 }
  }

  contactRefreshFields() {
    const { auto, last } = this.contactRefresh()
    return auto ? { contact_refresh: 'daily', last_contact_refresh: last } : {}
  }

  // The time of a try is stored before it starts, so a restart or a failure does not repeat it at once.
  async refreshContacts() {
    if (!this.contactRefresh().auto) return
    const now = Date.now()
    const at = age => new Date(now - age).toISOString()
    const { changes } = await this.write(() => this.db.prepare(`UPDATE contact_refresh SET tried=$now WHERE auto=1
      AND coalesce(last BETWEEN $day AND $now, 0)=0 AND coalesce(tried BETWEEN $pause AND $now, 0)=0`)
      .run({ $now: at(0), $day: at(86400000), $pause: at(4 * 3600000) }))
    if (changes) await this.syncContacts({ daily: true })
  }

  // Each list from iCloud is complete, so the one that was asked for last counts. If another process saved one since this one asked,
  // nobody knows which is newer, so it asks again. An empty list removes the names only if the owner asked for exactly this import.
  async syncContacts({ daily = false, clear = false } = {}) {
    const allowed = () => check(!daily || this.contactRefresh().auto, 'refresh_stopped', 'The daily refresh of names is off.')
    for (;;) {
      const { revision } = this.contactRefresh()
      const result = await this.engine.call('contacts-sync', {}, allowed)
      const contacts = z.array(z.object({ handle: z.string().min(1), name: z.string().min(1) })).parse(result.contacts)
      if (!contacts.length && !clear) return 0
      const saved = await this.write(() => this.saveContacts(contacts, revision))
      if (saved) return contacts.length
    }
  }

  saveContacts(contacts, revision) {
    return transaction(this.db, () => {
      if (this.contactRefresh().revision !== revision) return false
      this.db.exec(`DELETE FROM contacts;
        INSERT OR IGNORE INTO contacts SELECT value, value FROM chats, json_each(chats.members);
        INSERT OR IGNORE INTO contacts SELECT sender, sender FROM messages WHERE sender <> 'me'`)
      const put = this.db.prepare('INSERT OR REPLACE INTO contacts VALUES (?,?)')
      for (const { handle, name } of contacts) put.run(handle, name)
      this.db.prepare(`INSERT INTO contact_refresh (id,revision,last) VALUES (1,1,?)
        ON CONFLICT(id) DO UPDATE SET revision=revision+1, last=excluded.last`).run(new Date().toISOString())
      this.db.exec('PRAGMA user_version=1')
      return true
    })
  }

  // Asks again for a page that failed, because two failed attempts in a row make the import drop every page it has.
  // A send cannot start during a request, so the pause lasts at least as long as the request did.
  async historyPage(method, params, patience, onDispatch) {
    const { engine } = this
    const start = performance.now()
    let failed
    for (let pause = 1000; ; pause = Math.min(pause * 2, 60000)) {
      const asked = performance.now()
      try {
        return await engine.call(method, params, onDispatch)
      } catch (error) {
        const now = performance.now()
        failed ??= now
        if (error.code !== 'history_failed' || !params.token || now - start >= patience) throw Object.assign(error, { waited: now - failed })
        await waitForInterval(Math.max(pause, now - asked), engine.closeSignal, true)
      }
    }
  }

  async syncHistory(options) {
    const started = new Date().toISOString()
    let published
    try {
      return await this.importHistory(options, () => {
        published = true
        this.noteCatchUp('INSERT OR REPLACE INTO catch_up VALUES (1,?,NULL)', started)
      })
    } catch (error) {
      if (!published && !this.ended && error.code !== 'import_busy') {
        this.noteCatchUp('INSERT INTO catch_up VALUES (1,NULL,?) ON CONFLICT(id) DO UPDATE SET failing_since=coalesce(failing_since,excluded.failing_since)', started)
      }
      throw error
    }
  }

  noteCatchUp(change, time) {
    retryBusy(this.db, () => this.db.prepare(change).run(time)).catch(() => {})
  }

  async importHistory({ since, attachments = false, changes = false, patience = 1000 } = {}, onPublished) {
    if (changes && !hasImportScope(this.db)) since = this.db.prepare('SELECT time FROM messages ORDER BY julianday(time) LIMIT 1').get()?.time
    const workerData = { path: this.db.location(), since, changes, account: this.account,
      attachments: attachments && directory('openbubbles/attachments') }
    const lock = processLock('import.lock')
    check(lock, 'import_busy', 'Old messages are already being imported. freebubbles status says when that is done.')
    const worker = new Worker(new URL('./history.js', import.meta.url), { workerData })
    let lost = false
    try {
      for await (const [request] of on(worker, 'message', { close: ['exit'] })) {
        if (request.published !== undefined) {
          onPublished()
          if (request.published) this.engine.notifyChange()
          continue
        }
        if (!request.method) return request
        const { method, phase, ...params } = request
        let result, dispatched = false
        try {
          result = await this.historyPage(method, params, patience, () => { dispatched = true })
          lost = false
        } catch (error) {
          if (error.code === 'engine_closed' && !dispatched && params.token && this.db.isOpen) {
            this.db.exec('PRAGMA busy_timeout=0')
            try {
              this.db.prepare('UPDATE import_state SET stalled=stalled-1 WHERE phase=? AND token=? AND done=0 AND stalled>0')
                .run(phase, params.token)
            } catch {} finally {
              this.db.exec('PRAGMA busy_timeout=5000')
            }
          }
          if (method !== 'history-download' || !(error instanceof Problem)) throw error
          // One file may end the engine. After two in a row the cause is something else.
          const again = lost
          lost = Boolean(this.engine.failure)
          if (lost && again) throw error
          if (lost) await this.online()
          result = { error: { code: error.code, reason: error.reason } }
        }
        worker.postMessage(result)
      }
    } catch (error) {
      if (error instanceof Problem) throw error
    } finally {
      await worker.terminate()
      lock.close()
    }
    throw new Problem('history_failed', 'Could not import history. Check the free disk space, then run freebubbles history import again.')
  }

  prepare({ kind, chat, address, members, title, target, reply_to, files, service = 'imessage', sender: chosen, ...rest }) {
    check(['direct', 'send', 'groupsend', 'reply', 'tapback', 'read', 'typing'].includes(kind), 'unsupported_action',
      'Live mode supports texts, files, replies, tapbacks, read receipts and typing only.')
    const quoted = kind === 'reply' ? target : reply_to
    checkAction({ ...rest, reply_to: quoted })
    const destination = kind === 'direct' ? { members: [handleOf(address)] }
      : kind === 'groupsend' ? { members: members.map(handleOf).toSorted(), ...(title && { title }) }
      : this.chat(chat)
    check(!isUnplaced(destination.id), 'history_only',
      'Nothing was sent. This chat only holds old messages. iCloud does not say which group they are from, so nobody knows who would get it. Use the current chat with these people instead.')
    const peers = destination.members
    const group = isGroup(kind, destination)
    check(!['direct', 'groupsend'].includes(kind) || !peers.some(peer => /^tel:\d{7}/.test(peer)), 'no_country_code',
      'This contact is saved without a country code, so the number may be wrong. Ask the owner for the full number, like +14165550123, and send to that.')
    check(peers.length && peers.every(peer => /^(tel:|mailto:)/.test(peer)), 'unsupported_action', 'Choose a chat with phone or email recipients.')
    if (kind === 'typing') check(this.serviceOf(chat) !== 'sms', 'unsupported_action', 'SMS does not show typing.')
    if (group && kind !== 'read') {
      const guid = kind !== 'groupsend' && groupGuid.test(destination.id.slice(6))
      check(service === 'sms' ? !guid && !title && peers.length >= 2 : kind === 'groupsend' || guid, 'unsupported_action',
        service === 'sms' ? 'SMS groups have no name and cannot reuse an iMessage group. Send to its members instead.'
          : 'This group has no known group ID. Send to its members or use sms.')
      const route = guid && this.route(chat)
      check(!guid || (route?.group_id && !disputed(this.db, chat, peers, route.seen, this.handles)), 'members_unknown',
        'Nothing was sent. It is not certain who is in this group now. Try again after the next message in the group.')
      check(new Set(peers).size === peers.length && !peers.some(peer => this.handles.includes(peer)) &&
        (kind !== 'groupsend' || peers.length >= 2), 'unsupported_action', 'Choose at least two distinct recipients other than your own addresses.')
    } else if (!group) {
      check(peers.length === 1 && (kind === 'direct' || peers[0] === chat), 'unsupported_action', 'Choose a one-to-one or group chat.')
    }
    check(service !== 'sms' || peers.every(peer => peer.startsWith('tel:')), 'unsupported_action', 'SMS needs phone numbers.')
    check(service !== 'sms' || !quoted, 'unsupported_action', 'SMS has no replies. Send the text without reply_to.')
    for (const message of [reply_to, target]) {
      if (message) this.requireMessage(chat, message)
    }
    const about = quoted ?? (kind === 'tapback' ? target : undefined)
    if (about) {
      this.requireBubble(chat, about, kind === 'tapback')
      this.requirePart(this.message({ chat, target: about }), this.partOf({ ...rest, kind, chat, target: about }))
    }
    const sender = service === 'sms' ? this.smsNumber(chat, chosen) : !group && this.handles.includes(peers[0]) ? peers[0] : this.ownAddress(chatOf(kind, destination))
    if (kind !== 'read') return { account: this.account, sender, destination }
    const latest = target ?? this.latestReceived(chat)
    return { account: this.account, sender, destination, target: latest, own_devices: this.readsPrivately({ ...rest, kind, chat, destination, target: latest }) }
  }

  route(chat) {
    return this.db.prepare('SELECT group_id, own, seen FROM routes WHERE chat=?').get(chat)
  }

  // Without a live message the route comes from iCloud, whose last used address is often out of date.
  liveAddress(chat) {
    const route = this.route(chat)
    return route?.seen ? route.own : null
  }

  ownAddress(chat) {
    return [this.liveAddress(chat), ...this.numbers, this.route(chat)?.own, ...this.handles].find(own => this.handles.includes(own))
  }

  // The sending address, if no live message shows that the chat uses it.
  unusualSender({ kind, destination, sender, service }) {
    const chat = chatOf(kind, destination)
    const usual = service === 'sms' ? this.chatNumber(chat) : this.liveAddress(chat)
    return sender !== usual && !destination.members.includes(sender) ? sender : null
  }

  get numbers() { return this.handles.filter(handle => handle.startsWith('tel:')) }

  smsNumber(chat, chosen) {
    const number = [chosen, this.chatNumber(chat)].find(item => this.numbers.includes(item)) ?? this.numbers[0]
    check(number, 'no_sms_phone', smsFields('no_phone').sms_next)
    return number
  }

  chatNumber(chat) {
    return chat && this.db.prepare(`SELECT json_extract(content,'$.sms.using_number') number FROM messages
      WHERE chat=? AND service='sms' ${newestFirst} LIMIT 1`).get(chat)?.number
  }

  async smsSender(chat) {
    if (this.numbers.length < 2 || this.numbers.includes(this.chatNumber(chat))) return
    const { numbers } = await this.engine.call('sms-status')
    return numbers[0]
  }

  latestReceived(chat) {
    const row = this.db.prepare(`SELECT id FROM messages WHERE chat=? AND sender<>'me' AND reaction IS NULL
      ORDER BY ${messageTime} DESC, seq DESC LIMIT 1`).get(chat)
    check(row, 'unknown_message', 'This chat has no received message to mark read.')
    return row.id
  }

  async push({ kind, destination, sender, service = 'imessage', group: created, checkSend }, request) {
    const own = kind === 'read' && request.participants
    const group = !own && service === 'imessage' && isGroup(kind, destination) ? {
      ...(destination.title && destination.title !== destination.members.join(', ') && { group_name: destination.title }),
      group_id: created?.slice('group:'.length).toUpperCase() ?? this.route(destination.id)?.group_id
    } : {}
    checkSend()
    const result = await this.engine.call('push', { ...request, ...group, participants: own || destination.members, sender })
    check(result?.message, 'unconfirmed', 'Send not recorded. Check history before retrying.')
    return result
  }

  firstPart(message) {
    return this.db.prepare('SELECT min(part) part FROM attachments WHERE message=?').get(message).part
  }

  attachment({ chat, target, part = this.firstPart(target) }, limit) {
    const row = this.db.prepare(`SELECT a.* FROM attachments a
      JOIN messages m ON m.id=a.message WHERE m.chat=? AND a.message=? AND a.part=?`).get(chat, target, part)
    checkAttachment(row, limit)
    return row
  }

  async withAttachment(ref, limit, use, signal) {
    const row = this.attachment(ref, limit)
    return inWorkFolder(async temp => {
      const { video, imported, ...source } = JSON.parse(row.source)
      const reused = await copySaved(this.db, row, { ...source, imported }, limit, temp)
      let result
      if (!reused && source.cloud) await this.fetchCloud(row, temp, signal)
      else if (!reused) result = await this.engine.call('download', { source, path: temp, limit: limit.size }, undefined, signal)
      const info = lstatSync(temp, { throwIfNoEntry: false })
      check(info?.isFile() && (reused || source.cloud || info.size === result?.size) && info.size <= limit.size,
        'download_failed', 'The attachment could not be downloaded. It may have expired. Try again later.')
      return use(temp, { name: row.name, mime: row.mime, size: info.size }, video)
    })
  }

  async fetchCloud(row, temp, signal) {
    let failure
    for (const { record, source, size } of cloudRecords(this.db, JSON.parse(row.source))) {
      try {
        await this.engine.call('history-download', { files: { [record]: temp } }, undefined, signal)
        if (!lstatSync(temp, { throwIfNoEntry: false })?.isFile()) throw problem('download_failed')
        if (!await intact(this.db, record, temp)) throw problem('download_failed', 'wrong_checksum')
        if (source) await this.useRecord(row, source, size)
        return
      } catch (error) {
        if (!recordFailed(error)) throw error
        failure ??= error
        rmSync(temp, { force: true })
      }
    }
    throw failure
  }

  // Meanwhile the part can be unsent or replaced by its live copy, and then it stays that way. The file opens even if the disk is full.
  async useRecord({ message, part, source: previous }, source, size) {
    try {
      await this.write(() => this.db.prepare(`UPDATE attachments SET source=?, size=?, state='remote', path=NULL, digest=NULL
        WHERE message=? AND part=? AND source=?`).run(source, size, message, part, previous))
    } catch (error) {
      if (!cannotStore(error)) throw error
    }
  }

  // A client can stop waiting for a large file and ask again. That call takes over the save that nobody waits for any more.
  // A finished one is only kept for a short time, so that a later request saves a new copy.
  async saveAttachment({ signal, ...ref }) {
    const { message, part, source } = this.attachment(ref, { size: saveLimit })
    const key = createHash('sha256').update(JSON.stringify([message, part, source, ref.out])).digest('hex')
    let save = this.#saves.get(key)
    if (!save?.signal?.aborted || !unchanged(save.files)) {
      const files = new Map()
      save = { files, result: this.downloadTo(ref, path => files.set(path, stamp(path))) }
      this.#saves.set(key, save)
    }
    save.signal = signal
    const forget = () => {
      clearTimeout(save.timer)
      if (this.#saves.get(key) === save) this.#saves.delete(key)
    }
    let result
    try {
      result = await save.result
      return result
    } finally {
      if (!save.signal?.aborted || !result || result.problem) forget()
      else save.timer ??= setTimeout(forget, unclaimedMs).unref()
    }
  }

  async downloadTo({ out, ...ref }, placed) {
    const row = this.attachment(ref, { size: saveLimit })
    const chosen = out && destination(out, undefined, path => lacksJpeg(row, path))
    return this.withAttachment(ref, { size: saveLimit }, async (temp, found, video) => {
      const file = chosen ? found : { ...found, name: nameOf(row) }
      // Made first, so that the photo and its JPEG get their names right after each other.
      const made = await makeJpeg(file, temp, `${temp}.jpg`)
      const target = chosen ?? destination(out ?? freeName(file.name), file.name)
      const resumed = unfinishedPhoto(file, temp, target, chosen ? undefined : file.name)
      check(resumed || !lstatSync(target, { throwIfNoEntry: false }), 'file_exists',
        'That file already exists and could not be matched to this photo. It was not changed. Choose a new name.')
      const path = resumed ?? target
      if (!resumed) place(temp, path)
      placed(path)
      const jpeg = made ? placeBeside(`${temp}.jpg`, path, '.jpg') : undefined
      if (jpeg) placed(jpeg)
      const extra = video && await this.saveVideo(video, path, `${temp}.mov`, resumed)
      if (extra?.video) placed(extra.video)
      const problem = [resumed && !jpeg && 'The photo was already saved, but its JPEG could not be made.', extra?.problem].filter(Boolean).join(' ')
      return { ...found, path, jpeg, ...extra, ...(problem && { problem }) }
    })
  }

  async saveVideo({ name, source }, path, temp, resumed) {
    try {
      await this.engine.call('download', { source, path: temp, limit: saveLimit })
      return { video: placeBeside(temp, path, /\.(mov|mp4)$/i.test(name) ? extname(name) : '.mov', resumed) }
    } catch (error) {
      if (this.engine.failure || !(error instanceof Problem) || error.code === 'save_incomplete') throw error
      return { problem: 'The photo is saved, but its video could not be downloaded.' }
    }
  }

  async requirePhone(number) {
    const { numbers } = await this.engine.call('sms-status', { number })
    if (!numbers.includes(number)) throw problem('no_sms_phone')
  }

  async upload(files, work, parts) {
    for (const [idx, { digest, name }] of files.entries()) {
      const bytes = this.staged(digest)
      check(bytes, 'unknown_file', 'The owner must stage this file in the same mode first.')
      const path = join(work, String(idx))
      writeFileSync(path, bytes, { flag: 'wx', mode: 0o600 })
      const { upload } = await this.engine.call('upload', { path, name, ...typeOf(name) })
      check(typeof upload === 'string', 'upload_failed', 'The file could not be uploaded. Nothing was sent. Check the network and try again.')
      parts.push({ type: 'attachment', idx, upload })
    }
    // What already arrived can be a join or a leave. It is stored first, because the send then looks at who is in the group.
    await this.engine.received
  }

  async releaseUploads(parts) {
    const uploads = parts.flatMap(part => part.upload ?? [])
    if (uploads.length) await this.engine.call('release-uploads', { uploads }).catch(() => {})
  }

  async deliver(action) {
    const { kind, service = 'imessage' } = action
    const handlers = { tapback: this.react, read: this.markRead, typing: this.type }
    if (kind in handlers) return handlers[kind].call(this, action)
    const reply_to = kind === 'reply' ? action.target : action.reply_to
    const request = {
      kind: 'message', uuid: action.uuid, ...(service !== 'imessage' && { service }),
      ...(reply_to && { reply_to, reply_part: action.reply_part?.includes(':') ? action.reply_part : this.replyPart(action.chat, reply_to, this.partOf(action)) })
    }
    const work = mkdtempSync(join(tmpdir(), 'freebubbles-'))
    const parts = []
    try {
      if (service === 'sms' && action.files) await this.requirePhone(action.sender)
      await this.upload(action.files ?? [], work, parts)
      if (action.text) parts.push({ type: 'text', idx: parts.length, text: action.text })
      const result = await this.push(action, { ...request, parts })
      return { ...this.confirmed(action, result), ...(service === 'sms' && { sms: result.sms }) }
    } catch (error) {
      await this.releaseUploads(parts)
      throw error
    } finally {
      rmSync(work, { recursive: true, force: true })
    }
  }

  confirmed({ kind, destination }, result) {
    const row = result.confirmed === true && this.db.prepare('SELECT chat FROM messages WHERE id=?').get(result.message)
    const expected = chatOf(kind, destination) ?? row?.chat
    check(row && row.chat === expected, 'unconfirmed', 'Send not recorded. Check history before retrying.')
    return { message: result.message, chat: row.chat, confirmed: true }
  }

  async react(action) {
    const { text } = this.db.prepare('SELECT text FROM messages WHERE chat=? AND id=?').get(action.chat, action.target)
    const result = await this.push(action, {
      kind: 'react', uuid: action.uuid, target: action.target, part: action.part ?? 0, enable: !action.remove, text: text ?? '',
      reaction: action.reaction === 'love' ? 'heart' : action.reaction, emoji: action.emoji
    })
    return this.confirmed(action, result)
  }

  async markRead(action) {
    const result = await this.push(action, { kind: 'read', target: action.target, ...(this.readsPrivately(action) && { participants: [action.sender] }) })
    check(result.sent === true, 'unconfirmed', 'The read receipt was not confirmed.')
    const marked = await this.write(() => this.db.prepare(`UPDATE messages SET read=? WHERE chat=? AND sender<>'me' AND reaction IS NULL
      AND read IS NULL AND (${messageTime},seq) <= (SELECT ${messageTime},seq FROM messages WHERE chat=? AND id=?)`)
      .run(new Date().toISOString(), action.chat, action.chat, action.target).changes)
    return { chat: action.chat, target: action.target, sent: true, marked }
  }

  async type(action) {
    const typing = !action.stop
    const result = await this.push(action, { kind: 'typing', typing })
    check(result.sent === true, 'unconfirmed', 'The typing indicator was not confirmed.')
    return { chat: action.chat, typing, sent: true }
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

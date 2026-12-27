import { check, messageTime, Problem } from './data.js'
import { isUnplaced, writersOf } from './unplaced.js'

const email = /^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/
const fold = text => text.normalize('NFKD').toLowerCase().replace(/(\p{Script=Latin})\p{M}+/gu, '$1').normalize('NFC')
  .replace(/\s+/g, ' ').trim()
const words = text => fold(text).split(/[^\p{L}\p{N}\p{M}]+/u).filter(Boolean)
const matches = (name, parts, prefix = false) => {
  const have = words(name)
  return parts.every(part => have.some(word => prefix ? word.startsWith(part) : word === part))
}

// How well a name fits a search, best first, or undefined. Case and accents count as little as in sending.
// 0: the same name. 1: its whole words, in any order, which sending also accepts. 2: the start of a word. 3: any part.
export function nameRank(text) {
  const wanted = fold(text)
  const parts = words(text)
  return name => {
    const folded = fold(name ?? '')
    if (!parts.every(part => folded.includes(part))) return
    if (folded === wanted) return 0
    if (parts.length && matches(folded, parts)) return 1
    if (folded.includes(wanted)) return ` ${folded}`.includes(` ${wanted}`) ? 2 : 3
  }
}

const countryCode = /^(1|7|2[07]|3[0-469]|4[013-9]|5[1-8]|6[0-6]|8[1246]|9[0-58]|\d{3})/
const digits = text => text.replace(/\D/g, '')
export const bare = handle => handle.replace(/^(tel:|mailto:)/, '')

export function handleOf(value) {
  const text = bare(value.trim())
  if (email.test(text)) return `mailto:${text.toLowerCase()}`
  const phone = text.replace(/[\s().-]/g, '')
  return /^\+[1-9]\d{6,14}$/.test(phone) ? `tel:${phone}` : null
}

const localPhone = value => /^[\d\s().-]+$/.test(value) && digits(value).length >= 7

const refresh = ' If this person is in iCloud Contacts, the owner can run freebubbles setup --contacts on this machine. It replaces the local contact list. To refresh it every day, the owner can run freebubbles contacts --auto in a terminal.'

export class People {
  // With `few`, only a search by name or number reads all contacts. The people in a few messages are looked up one by one.
  constructor(db, me = [], { few = false, refreshable = false } = {}) {
    this.db = db
    this.me = me
    this.hint = refreshable ? refresh : ''
    if (few) this.found = new Map()
    else this.load()
  }

  load() {
    this.allContacts = this.db.prepare('SELECT handle, name FROM contacts').all()
    this.allNames = new Map(this.allContacts.filter(c => c.name && c.name !== c.handle).map(c => [c.handle, c.name]))
  }

  get contacts() {
    if (!this.allContacts) this.load()
    return this.allContacts
  }

  get names() {
    if (!this.allNames) this.load()
    return this.allNames
  }

  saved(handle) {
    if (this.allNames) return this.allNames.get(handle)
    if (!this.found.has(handle)) {
      this.nameOf ??= this.db.prepare('SELECT name FROM contacts WHERE handle=?')
      const name = this.nameOf.get(handle)?.name
      this.found.set(handle, name && name !== handle ? name : undefined)
    }
    return this.found.get(handle)
  }

  get chats() {
    return this.allChats ??= this.db.prepare('SELECT id, title, members FROM chats').all()
      .map(chat => ({ ...chat, members: JSON.parse(chat.members) }))
  }

  // The chat with each person. When two chats have the same person, the first one counts.
  get directs() {
    return this.directChats ??= new Map(this.chats.filter(chat => !this.isGroup(chat) && typeof chat.members[0] === 'string').toReversed()
      .map(chat => [handleOf(chat.members[0]) ?? chat.members[0], chat]))
  }

  // `me` always means the owner, so a contact saved under that name shows as a phone or email.
  name(handle) {
    const name = handle === 'me' ? 'me' : this.saved(handle)
    return name && (handle === 'me' || fold(name) !== 'me') ? name : bare(handle)
  }

  isGroup({ id, members }) {
    return members.length !== 1 || id.startsWith('group:')
  }

  title(chat) {
    if (isUnplaced(chat.id)) return `${chat.title || this.list(writersOf(this.db, chat.id)) || 'Old group'} (old messages, members unknown)`
    const named = chat.title && ![chat.id, chat.members.join(', ')].includes(chat.title)
    if (named && (this.isGroup(chat) || !this.saved(chat.members[0]))) return chat.title
    return this.list(chat.members) || (chat.id?.startsWith('group:') ? 'Group, members unknown' : chat.id)
  }

  list(handles) {
    const names = handles.slice(0, 4).map(handle => this.name(handle)).join(', ')
    return handles.length > 4 ? `${names} and ${handles.length - 4} more` : names
  }

  chat(id) {
    this.chatById ??= this.db.prepare('SELECT id, title, members FROM chats WHERE id=?')
    const row = this.chatById.get(id)
    return row && { ...row, members: JSON.parse(row.members) }
  }

  direct(handle) {
    return this.chat(handle) ?? this.directs.get(handleOf(handle) ?? handle)
  }

  newest(id) {
    this.newestMessage ??= this.db.prepare(`SELECT time, ${messageTime} instant, seq FROM messages WHERE chat=? ORDER BY ${messageTime} DESC, seq DESC LIMIT 1`)
    return this.newestMessage.get(id)
  }

  last(id) {
    return this.newest(id)?.time
  }

  known() {
    return new Set([...this.contacts.map(c => c.handle), ...this.chats.flatMap(chat => chat.members)])
  }

  byName(text, exactly) {
    const wanted = fold(text)
    const parts = words(text)
    const people = [...this.names].map(([handle, name]) => ({ handle, name }))
    const groups = this.chats.filter(chat => !isUnplaced(chat.id) && this.title(chat) === chat.title).map(chat => ({ chat, name: chat.title }))
    const all = [...people, ...groups].map(entry => ({ ...entry, folded: fold(entry.name) }))
    const exact = all.filter(entry => entry.folded === wanted)
    if (exact.some(entry => entry.handle) || !parts.length || wanted === 'me') return exact
    const whole = all.filter(entry => entry.handle && matches(entry.folded, parts))
    if (exact.length || exactly) return [...exact, ...whole]
    return all.filter(entry => matches(entry.folded, parts, true))
  }

  byPhone(text, exactly) {
    const typed = digits(text)
    const mine = this.me.find(handle => handle.startsWith('tel:'))
    const code = mine && countryCode.exec(digits(mine))[0]
    const full = code === '1' ? [typed.length === 10 ? `1${typed}` : typed] : [code + typed, code + typed.replace(/^0/, '')]
    const fits = exactly ? number => code && full.includes(number) : number => number.endsWith(typed.replace(/^0+/, ''))
    return [...this.known()].filter(handle => handleOf(handle)?.startsWith('tel:') && fits(digits(handle)))
      .map(handle => ({ handle, name: this.name(handle) }))
  }

  destinations(entries, exactly) {
    const found = new Map()
    for (const person of Map.groupBy(entries, entry => entry.chat ? entry.chat.id : entry.name).values()) {
      const targets = person.map(entry => entry.chat ? entry : { ...entry, chat: this.direct(entry.handle) })
      const phones = person.filter(entry => entry.handle?.startsWith('tel:')).length
      const active = exactly && phones > 1 ? targets : targets.filter(target => target.chat)
      for (const target of active.length ? active : targets) found.set(target.chat?.id ?? target.handle, target)
    }
    return [...found.values()]
  }

  candidates(targets) {
    return targets.map(({ chat, handle, name }) => ({ name: chat ? this.title(chat) : name,
      ...(chat ? { chat: chat.id, ...(this.isGroup(chat) && { members: chat.members.map(member => this.name(member)) }), last: this.last(chat.id)?.replace(/\.\d+/, '') }
        : { handle: bare(handle) }) }))
      .sort((a, b) => (b.last ?? '').localeCompare(a.last ?? '')).slice(0, 10)
  }

  suggest(text) {
    const parts = words(text)
    return this.candidates(this.destinations([...this.names].map(([handle, name]) => ({ handle, name }))
      .filter(({ name }) => parts.some(part => part.length > 2 && fold(name).includes(part.slice(0, 3))))).slice(0, 5))
  }

  find(value, exactly) {
    const text = value.trim()
    const chat = this.chat(text)
    if (chat) return { chat }
    const handle = handleOf(text)
    if (handle) return { handle, chat: this.direct(handle) }
    const phone = localPhone(text)
    const entries = phone ? this.byPhone(text, exactly) : this.byName(text, exactly)
    const parts = phone || exactly ? [] : words(text)
    const named = parts.length ? entries.filter(({ name }) => matches(name, parts)) : []
    const narrow = named.length < entries.length && named.some(entry => entry.handle)
    const targets = this.destinations(narrow ? named : entries, exactly || narrow)
    if (targets.length === 1) return targets[0]
    if (targets.length) {
      throw new Problem('ambiguous', `${targets.length} matches. Ask which one, then use its chat or handle.`,
        { candidates: this.candidates(targets) })
    }
    const near = exactly ? this.candidates(this.destinations(phone ? this.byPhone(text) : this.byName(text))) : []
    if (phone) {
      throw new Problem('not_found', `${near.length ? 'That may be one of these.' : 'No contact has that number.'} Add the country code, like +14165550123.`,
        near.length ? { candidates: near } : undefined)
    }
    const candidates = near.length ? near : this.suggest(text)
    throw new Problem('not_found', (candidates.length ? 'No exact match. Did you mean one of these?'
      : 'No contact or chat has that name. Try find_contact or list_chats, or use a phone number or email.') + this.hint,
    candidates.length ? { candidates } : undefined)
  }

  findChat(value, exactly) {
    const { chat } = this.find(value, exactly)
    check(chat, 'no_chat', 'You have no direct chat with that person yet.')
    return chat
  }

  handles(value) {
    if (value.trim().toLowerCase() === 'me') return ['me']
    const handle = handleOf(value) ?? (this.known().has(value) ? value : null)
    if (handle) return [...this.known(), handle].filter(item => (handleOf(item) ?? item) === handle)
    const entries = (localPhone(value) ? this.byPhone(value) : this.byName(value)).filter(entry => entry.handle)
    const names = new Set(entries.map(entry => entry.name))
    if (names.size === 1) return entries.map(entry => entry.handle)
    check(names.size === 0, 'ambiguous', `${names.size} people match. Ask which one, then use a handle.`,
      { candidates: entries.slice(0, 10).map(({ name, handle }) => ({ name, handle: bare(handle) })) })
    throw new Problem('not_found', 'No contact has that name. Try find_contact, or use a phone number or email.' + this.hint)
  }

  groups(members, title) {
    return this.chats.filter(chat => this.isGroup(chat) && chat.members.toSorted().join() === members.join() &&
      (!title || chat.title === title)).map(chat => ({ instant: '', seq: 0, ...this.newest(chat.id), chat }))
      .toSorted((a, b) => b.instant.localeCompare(a.instant) || b.seq - a.seq).map(({ chat }) => chat)
  }

  group(members, { title, sms }) {
    const guid = /^group:[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/
    return this.groups(members, title).find(chat => !chat.id.startsWith('group:') || guid.test(chat.id) === !sms)
  }

  member(value) {
    const { chat, handle } = this.find(value, true)
    check(!chat || !this.isGroup(chat), 'invalid_recipient', 'A list of recipients takes people, not a group chat.')
    return handle ?? chat.members[0]
  }
}

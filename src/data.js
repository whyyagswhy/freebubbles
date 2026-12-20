import { createHash } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { closeSync, mkdirSync, openSync, readSync, statfsSync, statSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { z } from 'zod'

export class Problem extends Error {
  constructor(code, message) {
    super(message)
    this.code = code
  }
}

export function check(ok, code, message) {
  if (!ok) throw new Problem(code, message)
}

export function dataPath(mode) {
  const root = process.env.FREEBUBBLES_HOME || join(homedir(), '.local', 'share', 'freebubbles')
  return join(root, mode)
}

export function directory(mode) {
  const dir = dataPath(mode)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const info = statSync(dir)
  check(info.uid === process.getuid() && !(info.mode & 0o077), 'unsafe_directory',
    'Use an owner-only data directory (mode 0700).')
  return dir
}

export function transaction(db, change) {
  db.exec('BEGIN IMMEDIATE')
  try {
    const result = change()
    db.exec('COMMIT')
    return result
  } catch (err) {
    db.exec('ROLLBACK')
    throw err
  }
}

export async function retryBusy(db, write, { worker = false } = {}) {
  for (;;) {
    if (!worker) db.exec('PRAGMA busy_timeout=0')
    try {
      return write()
    } catch (error) {
      if (error.code !== 'ERR_SQLITE_ERROR' || (error.errcode & 255) !== 5) throw error
    } finally {
      if (!worker) db.exec('PRAGMA busy_timeout=5000')
    }
    await sleep(100)
  }
}

export const id = z.string().trim().min(1).max(512)
const contact = z.strictObject({ handle: id, name: id })
const chat = z.strictObject({ id, title: id, members: z.array(id).max(256) })
const message = z.strictObject({
  id, chat: id, sender: id, time: z.iso.datetime({ offset: true }),
  text: z.string().max(65536).nullable(),
  reply_to: id.optional(),
  files: z.array(id).max(64).optional(),
  reaction: id.optional()
})
const archive = z.strictObject({ chats: z.array(chat).min(1), messages: z.array(message) })

export const handles = z.array(z.string().min(1)).min(1)
export const incoming = z.object({
  id: z.string().min(1), members: handles, sender: z.string().min(1),
  title: z.string().nullish(), conversation: z.string().nullish(), isGroup: z.boolean().optional(),
  time: z.iso.datetime(), text: z.string()
})
export const memberGroup = members => 'group:' + createHash('sha256').update(members).digest('hex')

export const messageTime = `coalesce(strftime('%Y%m%d%H%M%S',time),'') ||
  CASE WHEN substr(time,20,1)='.' THEN
    rtrim(substr(time,21,length(time)-iif(substr(time,-1)='Z',21,26)),'0')
  ELSE '' END`

const indexes = `CREATE INDEX IF NOT EXISTS by_chat ON messages(chat, seq);
  CREATE INDEX IF NOT EXISTS by_chat_time ON messages(chat, ${messageTime}, seq)`

function messageTable(mode) {
  return `CREATE TABLE IF NOT EXISTS messages (
    seq INTEGER PRIMARY KEY, id TEXT, chat TEXT REFERENCES chats(id),
    sender TEXT, time TEXT, text TEXT, reply_to TEXT, files TEXT, reaction TEXT,
    UNIQUE(${mode === 'offline' ? 'id, chat' : 'id'})
  )`
}

function preserveChatLinks(db) {
  const legacy = db.prepare(`SELECT 1 FROM pragma_index_list('messages') i
    WHERE i.origin='u' AND (SELECT group_concat(name) FROM pragma_index_info(i.name))='id'`).get()
  if (!legacy) return
  db.exec(`ALTER TABLE messages RENAME TO old_messages;
    ${messageTable('offline')};
    INSERT INTO messages SELECT * FROM old_messages;
    DROP TABLE old_messages;
    ${indexes}`)
}

function canUseWal(path) {
  const [major, minor, patch] = process.versions.sqlite.split('.').map(Number)
  if (major * 1000000 + minor * 1000 + patch < 3051003) return false
  const { type } = statfsSync(path)
  if (process.platform === 'darwin') return type === 26
  const local = { ext: 0xef53, xfs: 0x58465342, btrfs: 0x9123683e, tmpfs: 0x01021994, overlay: 0x794c7630 }
  return process.platform === 'linux' && Object.values(local).includes(type)
}

export function openDatabase(mode) {
  const path = join(directory(mode), 'store.sqlite')
  closeSync(openSync(path, 'a', 0o600))
  const db = new DatabaseSync(path, { timeout: 5000 })
  if (canUseWal(path)) db.exec('PRAGMA journal_mode=WAL')
  db.exec(`
    PRAGMA trusted_schema = OFF;
    PRAGMA foreign_keys = ON;
    CREATE TABLE IF NOT EXISTS chats (id TEXT PRIMARY KEY, title TEXT, members TEXT);
    ${messageTable(mode)};
    ${indexes};
    CREATE TABLE IF NOT EXISTS contacts (handle TEXT PRIMARY KEY, name TEXT);
    CREATE TABLE IF NOT EXISTS proposals (
      id TEXT PRIMARY KEY, action TEXT, expires INTEGER, state TEXT, result TEXT
    );
    CREATE TABLE IF NOT EXISTS uploads (digest TEXT PRIMARY KEY, bytes BLOB);
    CREATE TABLE IF NOT EXISTS consents (
      id TEXT PRIMARY KEY, details TEXT, expires INTEGER, allowed INTEGER DEFAULT 0
    );
  `)
  if (mode === 'demo') {
    transaction(db, () => {
      if (db.prepare('SELECT 1 FROM chats LIMIT 1').get()) return
      append(db, {
        chats: [{ id: 'picnic', title: 'Synthetic picnic', members: ['sam', 'jo'] }],
        messages: [
          { id: 'm1', chat: 'picnic', sender: 'sam', time: '2026-01-01T12:00:00Z', text: 'Bring pears?' },
          { id: 'm2', chat: 'picnic', sender: 'jo', time: '2026-01-01T12:01:00Z', text: 'Yes!', reply_to: 'm1' }
        ]
      })
    })
  }
  return db
}

export function append(db, data) {
  const putChat = db.prepare(`INSERT INTO chats VALUES (?,?,?)
    ON CONFLICT(id) DO UPDATE SET title=excluded.title, members=excluded.members`)
  const putMessage = db.prepare(`INSERT INTO messages
    (id,chat,sender,time,text,reply_to,files,reaction) VALUES (?,?,?,?,?,?,?,?)
    ON CONFLICT DO NOTHING`)
  let inserted = 0
  for (const c of data.chats) putChat.run(c.id, c.title, JSON.stringify(c.members))
  for (const m of data.messages) {
    const { id, chat, sender, time, text, reply_to, files, reaction } = m
    const result = putMessage.run(id, chat, sender, time, text, reply_to ?? null,
      JSON.stringify(files ?? []), reaction ?? null)
    inserted += result.changes
  }
  return { chats: data.chats.length, inserted }
}

function readJSON(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    throw new Problem('invalid_file', 'Expected a readable UTF-8 JSON file.')
  }
}

export function importContacts(db, path) {
  const entries = z.array(contact).min(1).parse(readJSON(path))
  return transaction(db, () => {
    const put = db.prepare('INSERT OR REPLACE INTO contacts VALUES (?,?)')
    for (const item of entries) put.run(item.handle, item.name)
    return { contacts: entries.length }
  })
}

function importData(db, input) {
  const data = archive.parse(input)
  const chats = new Set(data.chats.map(c => c.id))
  check(chats.size === data.chats.length && data.messages.every(m => chats.has(m.chat)) &&
    new Set(data.messages.map(m => m.id)).size === data.messages.length,
  'invalid_archive', 'Use unique IDs and include each referenced chat.')
  data.messages.sort((a, b) => Date.parse(a.time) - Date.parse(b.time))
  return transaction(db, () => append(db, data))
}

export function importArchive(db, path) {
  return importData(db, readJSON(path))
}

const imsgRow = z.object({
  guid: id, chat_guid: id, chat_name: z.string().optional(), participants: z.array(id),
  sender: z.string(), is_from_me: z.boolean(), created_at: z.string(), text: z.string(),
  reply_to_guid: id.optional(), attachments: z.array(z.object({ transfer_name: z.string().optional() })).default([])
})

function* imsgLines(path) {
  const chunk = Buffer.allocUnsafe(64 * 1024)
  const pending = Buffer.allocUnsafe(4 * 1024 * 1024)
  const fd = openSync(path, 'r')
  let length = 0
  let line = 1
  try {
    let size
    while ((size = readSync(fd, chunk)) > 0) {
      const bytes = chunk.subarray(0, size)
      for (let start = 0; start < size;) {
        const newline = bytes.indexOf(10, start)
        const end = newline < 0 ? size : newline
        if (length || newline < 0) {
          check(length + end - start <= pending.length,
            'invalid_export', `Line ${line} of the imsg export exceeds 4 MiB.`)
          bytes.copy(pending, length, start, end)
          length += end - start
        }
        if (newline < 0) break
        yield [line++, length ? pending.toString('utf8', 0, length) : bytes.toString('utf8', start, end)]
        length = 0
        start = end + 1
      }
    }
    if (length) yield [line, pending.toString('utf8', 0, length)]
  } finally {
    closeSync(fd)
  }
}

export function importImsg(db, path) {
  db.exec('BEGIN')
  let attached = false
  try {
    db.exec("ATTACH DATABASE '' AS imsg_export")
    attached = true
    db.exec(`
      CREATE TABLE imsg_export.chats (id TEXT PRIMARY KEY, title TEXT, members TEXT, invalid_line INTEGER);
      CREATE TABLE imsg_export.messages (
        line INTEGER PRIMARY KEY, id TEXT UNIQUE, chat TEXT, sender TEXT, time TEXT,
        text TEXT, reply_to TEXT, files TEXT
      );
      CREATE INDEX imsg_export.message_order ON messages(${messageTime})
    `)
    const putChat = db.prepare(`INSERT INTO imsg_export.chats VALUES (?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET title=excluded.title, members=excluded.members, invalid_line=excluded.invalid_line`)
    const putMessage = db.prepare(`INSERT INTO imsg_export.messages VALUES (?,?,?,?,?,?,?,?)
      ON CONFLICT(id) DO NOTHING`)
    for (const [line, raw] of imsgLines(path)) {
      if (!raw.trim()) continue
      let row, msg
      try {
        row = imsgRow.parse(JSON.parse(raw))
        msg = message.parse({
          id: row.guid, chat: row.chat_guid, sender: row.is_from_me ? 'me' : row.sender || 'unknown',
          text: row.text, time: row.created_at, reply_to: row.reply_to_guid,
          files: row.attachments.map(a => a.transfer_name || '[attachment]')
        })
      } catch {
        throw new Problem('invalid_export', `Expected imsg history --json on line ${line}.`)
      }
      const title = row.chat_name?.trim() || msg.chat
      const members = row.participants
      const validChat = chat.safeParse({ id: msg.chat, title, members }).success
      putChat.run(msg.chat, title, JSON.stringify(members), validChat ? null : line)
      const { changes } = putMessage.run(line, msg.id, msg.chat, msg.sender, msg.time,
        msg.text, msg.reply_to ?? null, JSON.stringify(msg.files))
      check(changes, 'invalid_archive', `Duplicate message ID on line ${line}. Use unique IDs.`)
    }
    const { chats, invalid_line } = db.prepare(`SELECT count(*) AS chats, min(invalid_line) AS invalid_line
      FROM imsg_export.chats`).get()
    check(chats, 'invalid_input', 'Choose a nonempty imsg history --json export.')
    check(invalid_line === null, 'invalid_export', `Expected imsg history --json on line ${invalid_line}.`)
    db.exec(`INSERT INTO main.chats (id,title,members)
      SELECT id,title,members FROM imsg_export.chats ORDER BY rowid
      ON CONFLICT(id) DO UPDATE SET title=excluded.title, members=excluded.members`)
    const { changes: inserted } = db.prepare(`INSERT INTO main.messages
      (id,chat,sender,time,text,reply_to,files,reaction)
      SELECT id,chat,sender,time,text,reply_to,files,NULL FROM imsg_export.messages
      ORDER BY ${messageTime},line ON CONFLICT DO NOTHING`).run()
    db.exec('COMMIT')
    return { chats, inserted }
  } catch (err) {
    if (db.isTransaction) db.exec('ROLLBACK')
    throw err
  } finally {
    if (attached) db.exec('DETACH DATABASE imsg_export')
  }
}

const typedHeader = Buffer.from('\x04\x0bstreamtyped', 'latin1')
const stringRun = Buffer.from([0x84, 0x01, 0x2b])
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

function attributedText(blob) {
  if (!(blob instanceof Uint8Array)) return null
  const bytes = Buffer.from(blob.buffer, blob.byteOffset, blob.byteLength)
  if (!bytes.subarray(0, typedHeader.length).equals(typedHeader)) return null
  const header = bytes.subarray(0, 256)
  const root = header.indexOf('NSAttributedString')
  const marker = header.indexOf(stringRun)
  const string = header.indexOf('NSString')
  if (root < 0 || string <= root || marker < string + 8 || marker > string + 14) return null
  let offset = marker + stringRun.length
  let length = bytes[offset++]
  if (length === 0x81 || length === 0x82) {
    const width = length === 0x81 ? 2 : 4
    if (offset + width > bytes.length) return null
    length = bytes.readUIntLE(offset, width)
    offset += width
  } else if (length > 0x7f) return null
  if (!length || bytes[offset + length] !== 0x86) return null
  try {
    return utf8.decode(bytes.subarray(offset, offset + length))
  } catch {
    return null
  }
}

function appleTime(date) {
  if (date === null) return null
  const seconds = date > -1000000000000n && date < 1000000000000n
  const nanos = seconds ? date * 1000000000n : date
  const fraction = (nanos % 1000000000n + 1000000000n) % 1000000000n
  const whole = Number((nanos - fraction) / 1000000000n) + 978307200
  const iso = new Date(whole * 1000).toISOString().slice(0, -5)
  return fraction ? `${iso}.${String(fraction).padStart(9, '0')}Z` : `${iso}Z`
}

export function importMessagesDB(db, path) {
  let source
  let importing = false
  try {
    source = new DatabaseSync(path, { readOnly: true })
    source.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON; BEGIN')
    const tables = source.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all()
    const has = name => tables.some(t => t.name === name)
    check(['message', 'chat', 'handle', 'chat_message_join', 'chat_handle_join'].every(has),
      'invalid_snapshot', 'Expected a complete, trusted Messages chat.db copy.')
    const cols = source.prepare('PRAGMA table_info(message)').all().map(c => c.name)
    const field = name => cols.includes(name) ? `m.${name}` : 'NULL'
    const chats = source.prepare(`
      SELECT c.guid id, coalesce(nullif(c.display_name,''), c.chat_identifier, c.guid) title,
        (SELECT json_group_array(h.id) FROM chat_handle_join j
         JOIN handle h ON h.ROWID=j.handle_id WHERE j.chat_id=c.ROWID) members
      FROM chat c WHERE c.guid IS NOT NULL`).all()
    const files = has('attachment') && has('message_attachment_join') ?
      `(SELECT json_group_array(coalesce(a.transfer_name,'[attachment]'))
        FROM message_attachment_join f JOIN attachment a ON a.ROWID=f.attachment_id
        WHERE f.message_id=m.ROWID)` : "'[]'"
    const rows = source.prepare(`
      SELECT m.guid id, c.guid chat,
        CASE WHEN m.is_from_me THEN 'me' ELSE coalesce(h.id,'unknown') END sender,
        CAST(m.date AS INTEGER) time, m.text,
        CASE WHEN m.text IS NULL OR m.text='' THEN ${field('attributedBody')} END body,
        ${field('thread_originator_guid')} reply_to,
        ${field('associated_message_type')} kind, ${field('associated_message_guid')} target,
        ${files} files
      FROM message m JOIN chat_message_join j ON m.ROWID=j.message_id
      JOIN chat c ON c.ROWID=j.chat_id LEFT JOIN handle h ON m.handle_id=h.ROWID
      WHERE m.guid IS NOT NULL AND c.guid IS NOT NULL ORDER BY m.date,m.ROWID`)
    rows.setReadBigInts(true)
    let without_text = 0
    let decoded_bodies = 0
    function* messages() {
      for (const row of rows.iterate()) {
        const text = row.text || attributedText(row.body)
        if (!text) without_text++
        else if (!row.text) decoded_bodies++
        yield {
          ...row, text, time: appleTime(row.time),
          reaction: row.kind ? `${row.kind}:${row.target ?? ''}` : null,
          files: JSON.parse(row.files)
        }
      }
    }
    importing = true
    const result = transaction(db, () => {
      preserveChatLinks(db)
      return append(db, {
        chats: chats.map(c => ({ ...c, members: JSON.parse(c.members) })), messages: messages()
      })
    })
    return { ...result, without_text, decoded_bodies }
  } catch (err) {
    if (!importing && err.code === 'ERR_SQLITE_ERROR') {
      throw new Problem('invalid_snapshot', 'Cannot read this Messages snapshot. Check the path and permissions, then use a complete SQLite backup of chat.db.')
    }
    throw err
  } finally {
    source?.close()
  }
}

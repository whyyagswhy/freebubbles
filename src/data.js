import { createCipheriv, createHash } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { closeSync, constants, createReadStream, createWriteStream, lstatSync, mkdirSync, openSync, readSync, statfsSync, statSync, readFileSync } from 'node:fs'
import { open } from 'node:fs/promises'
import { homedir, userInfo } from 'node:os'
import { dirname, join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { setTimeout as sleep } from 'node:timers/promises'
import { z } from 'zod'

export class Problem extends Error {
  constructor(code, message, details) {
    super(message)
    this.code = code
    this.details = details
  }
}

export function check(ok, code, message, details) {
  if (!ok) throw new Problem(code, message, details)
}

// The size in iCloud can be wrong for a whole file, so only the checksum counts. Many records have none, and it can be shorter than a whole MD5.
export async function intact(db, record, path) {
  const listed = db.prepare('SELECT md5 FROM import_checksums WHERE record=?').get(record)
  if (!listed) return true
  const hash = createHash('md5')
  for await (const chunk of createReadStream(path)) hash.update(chunk)
  return hash.digest('hex').startsWith(listed.md5)
}

// An import can end after a file is complete and before the store says so. A part of a file looks the same on disk, so only a checksum
// that iCloud lists for this record of this file shows that it is whole. iCloud has the first 8 bytes of the MD5.
export async function provenWhole(db, { record, guid }, path) {
  const listed = db.prepare(`SELECT 1 FROM import_checksums c JOIN import_records r ON r.record=c.record
    WHERE c.record=? AND r.guid=? AND length(c.md5)>=16`).get(record, guid)
  return Boolean(listed) && intact(db, record, path)
}

// Apple encrypts a live file with a key of its own, and the signature in the message is made from the encrypted bytes. So a copy that
// gives the same signature with that key is the same file. A signature of another kind never matches. The engine takes the largest version.
export async function provenLive(versions, path) {
  const { signature, key, size } = versions.reduce((largest, version) => version.size > largest.size ? version : largest)
  if (statSync(path).size !== size) return false
  const cipher = createCipheriv('aes-256-ctr', Buffer.from(key, 'base64'), Buffer.alloc(16))
  const hash = createHash('sha1').update('com.apple.XattrObjectSalt\0com.apple.DataObjectSalt\0')
  for await (const chunk of createReadStream(path)) hash.update(cipher.update(chunk))
  return Buffer.concat([Buffer.of(0x81), hash.digest()]).equals(Buffer.from(signature, 'base64'))
}

export async function savedDigest(path, copy, limit) {
  const folder = dirname(path)
  const parent = lstatSync(folder)
  if (!parent.isDirectory()) return null
  const entry = lstatSync(path)
  if (!entry.isFile() || entry.nlink !== 1 || (copy && (!entry.size || entry.size > limit))) return null
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const info = await file.stat()
    const current = lstatSync(folder)
    if (current.dev !== parent.dev || current.ino !== parent.ino || info.dev !== entry.dev || info.ino !== entry.ino) return null
    const hash = createHash('sha256')
    const input = file.createReadStream({ autoClose: false, end: limit })
    if (copy) await pipeline(input.on('data', chunk => hash.update(chunk)), createWriteStream(copy, { mode: 0o600 }))
    else for await (const chunk of input) hash.update(chunk)
    return hash.digest('hex')
  } finally {
    await file.close()
  }
}

// iCloud can list a file again under another record, and only a download shows which record still has the file. So all of them stay
// known, and the one that worked last comes first. The ID of the file has to be the same, so this never leads to another file.
export function cloudRecords(db, { cloud, guid = null }) {
  const others = db.prepare('SELECT record, size FROM import_records WHERE guid=? AND record<>? ORDER BY rowid DESC').all(guid, cloud)
  return [{ record: cloud, guid }, ...others.map(({ record, size }) => ({ record, guid, size, source: JSON.stringify({ cloud: record, guid }) }))]
}

// Another record does not help against a lost connection or a limit.
export const recordFailed = ({ code, reason }) => code === 'download_failed' && !/^(http:|too_many_requests$)/.test(reason)

export const savedFile = (folder, record) => join(folder, createHash('sha256').update(record).digest('hex'))

// A container can run with a user ID that has no entry in the user database. Then there is no name, and nothing may guess one.
export function accountName() {
  try {
    return userInfo().username
  } catch (error) {
    if (error.info?.code !== 'ENOENT') throw error
  }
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
    if (db.isTransaction) db.exec('ROLLBACK')
    throw err
  }
}

// Locks that end with the process, however it ends. The wait covers other processes that only look.
export function processLock(name, timeout = 200) {
  const db = new DatabaseSync(join(directory('openbubbles'), name), { timeout })
  try {
    db.exec('BEGIN EXCLUSIVE')
    return db
  } catch (error) {
    db.close()
    if (!isBusy(error)) throw error
  }
}

export function lockHeld(name) {
  const db = new DatabaseSync(join(directory('openbubbles'), name), { timeout: 0 })
  try {
    db.prepare('SELECT count(*) FROM sqlite_schema').get()
    return false
  } catch (error) {
    if (!isBusy(error)) throw error
    return true
  } finally {
    db.close()
  }
}

const sqliteError = (error, codes) => error?.code === 'ERR_SQLITE_ERROR' && codes.includes(error.errcode & 255)
const isBusy = error => sqliteError(error, [5])
export const cannotStore = error => sqliteError(error, [7, 8, 10, 11, 13, 14, 26])

export async function retryBusy(db, write, { worker = false } = {}) {
  for (;;) {
    if (!worker) db.exec('PRAGMA busy_timeout=0')
    try {
      return write()
    } catch (error) {
      if (!isBusy(error)) throw error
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

const string = z.string()
const identifier = string.min(1)
const index = z.int().nonnegative()
const source = z.union([
  z.object({ inline: z.base64() }),
  z.object({ mmcs: z.array(z.object({
    signature: z.base64(), object: string, url: string, key: z.base64(), size: index
  })) })
])
const parts = z.array(z.discriminatedUnion('type', [
  z.object({
    type: z.literal('text'), idx: index.nullish(), text: string,
    format: z.array(z.enum(['bold', 'italic', 'underline', 'strikethrough'])).nullish(),
    animation: z.enum(['big', 'small', 'shake', 'nod', 'explode', 'ripple', 'bloom', 'jitter']).nullish()
  }),
  z.object({ type: z.literal('mention'), idx: index.nullish(), handle: string, text: string }),
  z.object({ type: z.literal('object'), idx: index.nullish(), object: string }),
  z.object({ type: z.literal('attachment'), idx: index.nullish(), name: string, mime: string, uti: string,
    size: index, iris: z.boolean().nullish(), source })
]))

export const frame = z.looseObject({
  event: identifier.nullish(), ack: identifier.nullish(), id: identifier,
  sender: identifier, members: handles, time: z.iso.datetime(),
  title: string.nullish(), isGroup: z.boolean().nullish(), conversation: string.nullish(),
  target: identifier.nullish(), own: identifier.nullish()
})

export const effects = new Map(Object.entries({
  'com.apple.MobileSMS.expressivesend.impact': 'slam',
  'com.apple.MobileSMS.expressivesend.loud': 'loud',
  'com.apple.MobileSMS.expressivesend.gentle': 'gentle',
  'com.apple.MobileSMS.expressivesend.invisibleink': 'invisible_ink',
  'com.apple.messages.effect.CKEchoEffect': 'echo',
  'com.apple.messages.effect.CKSpotlightEffect': 'spotlight',
  'com.apple.messages.effect.CKHappyBirthdayEffect': 'balloons',
  'com.apple.messages.effect.CKConfettiEffect': 'confetti',
  'com.apple.messages.effect.CKHeartEffect': 'love',
  'com.apple.messages.effect.CKLasersEffect': 'lasers',
  'com.apple.messages.effect.CKFireworksEffect': 'fireworks',
  'com.apple.messages.effect.CKSparklesEffect': 'celebration'
}))
export const reactions = {
  heart: 'love', like: 'like', dislike: 'dislike', laugh: 'laugh',
  emphasize: 'emphasize', question: 'question', sticker: 'sticker', extension: 'extension'
}

export const reactionLabel = ({ reaction, emoji, remove }) =>
  reaction && (remove ? '-' : '') + (reaction === 'emoji' ? emoji : reaction)

export const payloads = {
  legacy: z.object({ text: string }),
  message: z.object({
    service: z.enum(['imessage', 'sms']), parts, effect: string.nullish(), subject: string.nullish(),
    reply_to: identifier.nullish(), reply_part: string.nullish(),
    sms: z.object({ is_phone: z.boolean(), using_number: string.nullish(), from_handle: string.nullish() }).nullish(),
    app: z.object({ name: string.nullish(), bundle_id: string.nullish() }).nullish(),
    voice: z.boolean().nullish(), scheduled: index.nullish(), verification_failed: z.boolean().nullish()
  }),
  react: z.object({
    part: index.nullish(), reaction: z.enum([...Object.keys(reactions), 'emoji']),
    emoji: string.nullish(), enable: z.boolean(), app: string.nullish()
  }),
  edit: z.object({ part: index, parts }),
  unsend: z.object({ part: index }),
  rename_message: z.object({ name: string.nullish() }),
  change_participants: z.object({ participants: z.array(identifier), group_version: index }),
  sms_confirm_sent: z.object({ ok: z.boolean(), verification_failed: z.boolean().nullish() }),
  enable_sms_activation: z.object({ enabled: z.boolean(), verification_failed: z.boolean().nullish() })
}

export const messageTime = `coalesce(strftime('%Y%m%d%H%M%S',time),'') ||
  CASE WHEN substr(time,20,1)='.' THEN
    rtrim(substr(time,21,length(time)-iif(substr(time,-1)='Z',21,26)),'0')
  ELSE '' END`

const indexes = `CREATE INDEX IF NOT EXISTS by_chat ON messages(chat, seq);
  CREATE INDEX IF NOT EXISTS by_chat_time ON messages(chat, ${messageTime}, seq);
  CREATE INDEX IF NOT EXISTS by_time ON messages(${messageTime}, seq, chat, reaction);
  CREATE INDEX IF NOT EXISTS row_count ON messages(1)`

const searchTriggers = `
  CREATE TRIGGER IF NOT EXISTS search_insert AFTER INSERT ON messages WHEN new.text IS NOT NULL BEGIN
    INSERT INTO message_search(rowid, text) VALUES (new.seq, new.text || char(1,1));
  END;
  CREATE TRIGGER IF NOT EXISTS search_update AFTER UPDATE OF text ON messages WHEN new.text IS NOT old.text BEGIN
    DELETE FROM message_search WHERE rowid=old.seq;
    INSERT INTO message_search(rowid, text) SELECT new.seq, new.text || char(1,1) WHERE new.text IS NOT NULL;
  END;
  CREATE TRIGGER IF NOT EXISTS search_delete AFTER DELETE ON messages BEGIN
    DELETE FROM message_search WHERE rowid=old.seq;
  END`

const messageExtras = ['service', 'content', 'edited', 'unsent', 'delivered', 'read']
const messageColumns = ['seq', 'id', 'chat', 'sender', 'time', 'text', 'reply_to', 'files', 'reaction', ...messageExtras].join(',')

function messageTable(mode) {
  return `CREATE TABLE IF NOT EXISTS messages (
    seq INTEGER PRIMARY KEY, id TEXT, chat TEXT REFERENCES chats(id),
    sender TEXT, time TEXT, text TEXT, reply_to TEXT, files TEXT, reaction TEXT,
    ${messageExtras.map(name => `${name} TEXT`).join(', ')},
    UNIQUE(${mode === 'offline' ? 'id, chat' : 'id'})
  )`
}

function migrateMessages(db) {
  const missing = () => {
    const columns = new Set(db.prepare('PRAGMA table_info(messages)').all().map(c => c.name))
    return messageExtras.filter(name => !columns.has(name))
  }
  if (missing().length) transaction(db, () => {
    for (const name of missing()) db.exec(`ALTER TABLE messages ADD COLUMN ${name} TEXT`)
  })
}

function preserveChatLinks(db) {
  const legacy = db.prepare(`SELECT 1 FROM pragma_index_list('messages') i
    WHERE i.origin='u' AND (SELECT group_concat(name) FROM pragma_index_info(i.name))='id'`).get()
  if (!legacy) return
  db.exec(`ALTER TABLE messages RENAME TO old_messages;
    ${messageTable('offline')};
    INSERT INTO messages (${messageColumns}) SELECT ${messageColumns} FROM old_messages;
    DROP TABLE old_messages;
    ${indexes};
    ${unreadIndex};
    ${searchTriggers}`)
}

// Each send and tapback looks for an earlier one like it. That works without these indexes, only slower. So on a full disk or in a busy store the next start tries again.
function indexRepeats(db) {
  db.exec('PRAGMA busy_timeout = 0')
  try {
    db.exec(`CREATE INDEX IF NOT EXISTS repeated_requests ON proposals(json_extract(action,'$.input'));
      CREATE INDEX IF NOT EXISTS repeated_tapbacks ON proposals(json_extract(action,'$.target')) WHERE json_extract(action,'$.kind')='tapback'`)
  } catch {}
  db.exec('PRAGMA busy_timeout = 5000')
}

// The iPhone said that it did not send this SMS of the owner, so the other person did not get it.
export const failedSms = "CASE WHEN sender='me' AND service='sms' THEN json_extract(content,'$.sms.sent') IS 0 ELSE 0 END"
export const unreadRow = "sender<>'me' AND reaction IS NULL AND read IS NULL AND content IS NOT NULL"
// Live messages have `content`. An edit also gives it to an imported one, which still did not arrive live.
const unmarkedImport = "(content IS NULL OR coalesce(edited, unsent) IS NOT NULL AND json_extract(content,'$.from_import') IS NOT NULL)"
export const fromImport = `(${unmarkedImport} OR json_extract(content,'$.imported') IS NOT NULL)`
export const unreadLive = `${unreadRow} AND NOT ${unmarkedImport}`
// Only what Apple delivered here counts, so this shows that receiving worked. An import or an own send does not.
export const lastReceived = db => db.prepare(`SELECT time FROM messages WHERE sender<>'me' AND NOT ${fromImport} ORDER BY seq DESC LIMIT 1`).get()?.time
// Up to version 0.6.3 an imported message also ended the count of unread ones. What such a version imported, which is in no range,
// still does, so that an update does not bring back old messages as unread.
export const endsUnread = `(sender='me' AND NOT ${failedSms} OR read IS NOT NULL OR ${unmarkedImport}
  AND seq > coalesce((SELECT last FROM import_ranges WHERE first <= seq ORDER BY first DESC LIMIT 1), 0))`
const unreadIndex = `CREATE INDEX IF NOT EXISTS unread ON messages(chat) WHERE ${unreadRow}`

function prepareSearch(db) {
  const ready = db.prepare("SELECT 1 FROM sqlite_schema WHERE name='search_backlog'")
  if (ready.get()) return
  transaction(db, () => {
    if (ready.get()) return
    db.exec(`CREATE VIRTUAL TABLE message_search USING fts5(
        text, content='', contentless_delete=1, detail=none, tokenize='trigram');
      CREATE VIRTUAL TABLE message_terms USING fts5vocab(message_search, instance);
      ${searchTriggers};
      CREATE TABLE search_backlog (id INTEGER PRIMARY KEY CHECK (id=1), last INTEGER);
      INSERT INTO search_backlog SELECT 1, coalesce(max(seq),0) FROM messages`)
  })
}

// Only a search uses this index, and it works without it. So a full disk or a busy store only means that the next import tries again.
export function indexSenders(db) {
  try {
    db.exec("CREATE INDEX IF NOT EXISTS by_sender ON messages(sender) WHERE sender<>'me'")
  } catch {
    try { db.exec('PRAGMA wal_checkpoint(TRUNCATE)') } catch {} // Gives back the disk space that the failed build took.
  }
}

// A wait works without this index, only slower. So a full disk or a busy store must not stop the store from opening, and the next start tries again.
function indexUnsettled(db) {
  try {
    db.exec("CREATE INDEX IF NOT EXISTS unsettled_sends ON proposals(expires) WHERE state IN ('sending','unknown')")
  } catch {}
}

// The same goes for the reactions to one message, which the chat list looks up for each chat.
function indexReactions(db) {
  try {
    db.exec('CREATE INDEX IF NOT EXISTS reactions_to ON messages(chat, reply_to) WHERE reaction IS NOT NULL')
  } catch {}
}

// And for a search for files. Few messages have one, so it does not read the others.
function indexFiles(db) {
  try {
    db.exec(`CREATE INDEX IF NOT EXISTS with_files ON messages(${messageTime}, seq, chat, sender, files) WHERE files<>'[]'`)
  } catch {}
}

export const searchBacklog = db => db.prepare('SELECT last FROM search_backlog').get().last

export function indexSearchChunk(db, rows = 2000) {
  return transaction(db, () => {
    const last = searchBacklog(db)
    const first = db.prepare(`SELECT min(seq) first FROM
      (SELECT seq FROM messages WHERE seq<=? ORDER BY seq DESC LIMIT ?)`).get(last, rows).first ?? 0
    db.prepare(`INSERT OR REPLACE INTO message_search(rowid, text) SELECT seq, text || char(1,1) FROM messages
      WHERE seq BETWEEN ? AND ? AND text IS NOT NULL ORDER BY seq`).run(first, last)
    const next = Math.max(first - 1, 0)
    db.prepare('UPDATE search_backlog SET last=?').run(next)
    return next > 0
  })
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
    PRAGMA busy_timeout = 60000;
    PRAGMA trusted_schema = OFF;
    PRAGMA foreign_keys = ON;
    CREATE TABLE IF NOT EXISTS chats (id TEXT PRIMARY KEY, title TEXT, members TEXT);
    ${messageTable(mode)};
    CREATE TABLE IF NOT EXISTS events (
      seq INTEGER PRIMARY KEY, id TEXT UNIQUE, kind TEXT NOT NULL, chat TEXT,
      sender TEXT, time TEXT, target TEXT, data TEXT
    );
    CREATE INDEX IF NOT EXISTS events_by_chat ON events(chat, seq);
    CREATE INDEX IF NOT EXISTS events_by_target ON events(target);
    CREATE TABLE IF NOT EXISTS attachments (
      message TEXT, part INTEGER, name TEXT, mime TEXT, uti TEXT, size INTEGER, source TEXT,
      PRIMARY KEY (message, part)
    );
    CREATE TABLE IF NOT EXISTS import_checksums (record TEXT PRIMARY KEY, md5 TEXT);
    CREATE TABLE IF NOT EXISTS import_records (record TEXT PRIMARY KEY, guid TEXT, size INTEGER);
    CREATE INDEX IF NOT EXISTS import_records_guid ON import_records(guid);
    CREATE TABLE IF NOT EXISTS import_ranges (first INTEGER PRIMARY KEY, last INTEGER);
    CREATE TABLE IF NOT EXISTS import_loose (id TEXT PRIMARY KEY, key TEXT, live INTEGER);
    CREATE TABLE IF NOT EXISTS import_links (key TEXT, chat TEXT, PRIMARY KEY (key, chat));
    CREATE TABLE IF NOT EXISTS routes (chat TEXT PRIMARY KEY, group_id TEXT, own TEXT, seen TEXT);
    CREATE TABLE IF NOT EXISTS contacts (handle TEXT PRIMARY KEY, name TEXT);
    CREATE TABLE IF NOT EXISTS contact_refresh (id INTEGER PRIMARY KEY CHECK (id=1), auto INTEGER NOT NULL DEFAULT 0,
      revision INTEGER NOT NULL DEFAULT 0, last TEXT, tried TEXT);
    CREATE TABLE IF NOT EXISTS proposals (
      id TEXT PRIMARY KEY, action TEXT, expires INTEGER, state TEXT, result TEXT
    );
    CREATE INDEX IF NOT EXISTS sent_messages ON proposals(json_extract(result,'$.message'));
    CREATE TABLE IF NOT EXISTS on_message (
      id INTEGER PRIMARY KEY CHECK (id=1), command TEXT, cwd TEXT, path TEXT, cursor INTEGER,
      last_run TEXT, last_error TEXT
    );
    CREATE TABLE IF NOT EXISTS on_message_tries (seq INTEGER PRIMARY KEY, tries INTEGER, error TEXT, time TEXT);
    CREATE TABLE IF NOT EXISTS sms_forwarding (id INTEGER PRIMARY KEY CHECK (id=1), enabled INTEGER, time TEXT);
    CREATE TABLE IF NOT EXISTS receipts (message TEXT, sender TEXT, kind TEXT, time TEXT, PRIMARY KEY (message, sender, kind));
    CREATE TABLE IF NOT EXISTS uploads (digest TEXT PRIMARY KEY, bytes BLOB);
    CREATE TABLE IF NOT EXISTS request_uploads (digest TEXT PRIMARY KEY, request TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS transfers (
      id TEXT PRIMARY KEY, connection TEXT NOT NULL, first TEXT UNIQUE NOT NULL, request TEXT NOT NULL, target TEXT NOT NULL, shown TEXT NOT NULL,
      digest TEXT, name TEXT, size INTEGER, received INTEGER NOT NULL DEFAULT 0, created INTEGER NOT NULL, touched INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS originals (
      id TEXT PRIMARY KEY, connection TEXT NOT NULL, chat TEXT NOT NULL, message TEXT NOT NULL, part INTEGER NOT NULL,
      version TEXT, digest TEXT, size INTEGER, created INTEGER NOT NULL, touched INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS receiver (id INTEGER PRIMARY KEY CHECK (id=1), problem TEXT);
    CREATE TABLE IF NOT EXISTS catch_up (id INTEGER PRIMARY KEY CHECK (id=1), last TEXT, failing_since TEXT);
    CREATE TABLE IF NOT EXISTS outages (since TEXT PRIMARY KEY, until TEXT, checked TEXT, recovery TEXT);
    CREATE TABLE IF NOT EXISTS first_import (id INTEGER PRIMARY KEY CHECK (id=1), time TEXT);
  `)
  migrateMessages(db)
  db.exec(`${indexes}; ${unreadIndex}`)
  prepareSearch(db)
  db.exec('PRAGMA busy_timeout = 5000')
  indexUnsettled(db)
  indexReactions(db)
  indexFiles(db)
  if (mode !== 'openbubbles') while (searchBacklog(db)) indexSearchChunk(db)
  if (mode === 'demo') {
    transaction(db, () => {
      if (db.prepare('SELECT 1 FROM chats LIMIT 1').get()) return
      append(db, {
        chats: [{ id: 'picnic', title: 'Synthetic picnic', members: ['sam', 'jo'] }],
        messages: [
          { id: 'm1', chat: 'picnic', sender: 'sam', time: '2026-01-01T12:00:00Z', text: 'Bring pears?', content: {} },
          { id: 'm2', chat: 'picnic', sender: 'jo', time: '2026-01-01T12:01:00Z', text: 'Yes!', reply_to: 'm1', content: {} }
        ]
      })
      db.exec("INSERT INTO contacts VALUES ('sam', 'Sam Rivera'), ('jo', 'Jo Park')")
    })
  }
  indexRepeats(db)
  return db
}

export function append(db, data) {
  const putChat = db.prepare(`INSERT INTO chats VALUES (?,?,?)
    ON CONFLICT(id) DO UPDATE SET title=excluded.title, members=excluded.members`)
  const putMessage = db.prepare(`INSERT INTO messages
    (id,chat,sender,time,text,reply_to,files,reaction,service,content) VALUES (?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT DO NOTHING`)
  let inserted = 0
  for (const c of data.chats) putChat.run(c.id, c.title, JSON.stringify(c.members))
  for (const m of data.messages) {
    const { id, chat, sender, time, text, reply_to, files, reaction, service, content } = m
    const result = putMessage.run(id, chat, sender, time, text, reply_to ?? null,
      JSON.stringify(files ?? []), reaction ?? null, service ?? null, content == null ? null : JSON.stringify(content))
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

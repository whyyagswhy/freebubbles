import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { chmodSync, lstatSync, renameSync, rmSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { parentPort, workerData } from 'node:worker_threads'
import { z } from 'zod'
import { check, cloudRecords, fromImport, handles, indexSenders, intact, memberGroup, messageTime, provenWhole, reactionLabel, recordFailed, retryBusy, savedDigest, savedFile, transaction } from './data.js'
import { currentChat, indexReplies, isEvent, noteLoose, oldSenders, placeHistory, readAhead } from './unplaced.js'

const text = z.string().min(1)
const part = z.int().nonnegative()
const cloudChat = z.object({
  id: text, keys: handles, old_keys: z.array(text).default([]), members: z.array(text), title: z.string().nullish(), service: z.string().nullish(),
  group_id: z.string().nullish(), own: z.string().nullish()
})
const common = {
  id: text, chat: text, sender: text, time: z.iso.datetime(), service: z.string().nullish(),
  direct: z.string().regex(/^(tel:|mailto:).+/).optional()
}
const cloudItem = z.preprocess(item => ({ kind: 'message', ...item }), z.discriminatedUnion('kind', [
  z.object({ ...common, kind: z.literal('message'), text: z.string().nullish(),
    files: z.array(z.union([text, z.object({ id: text, part: part })])).default([]), reply_to: z.string().nullish() }),
  z.object({ ...common, kind: z.literal('reaction'), reaction: text, reply_to: text, part: part.default(0) }),
  z.object({ ...common, kind: z.literal('event'), event: text, target: z.string().nullish(),
    data: z.record(z.string(), z.unknown()).default({}) })
]))
const cloudFile = z.object({
  record: text, id: text, name: z.string().nullish(), mime: z.string().nullish(), uti: z.string().nullish(),
  size: z.number().int().nonnegative().nullish(),
  md5: z.string().regex(/^[0-9a-f]{8,32}$/i).toLowerCase().nullish().catch(null)
})

function prepareStore(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS import_state (phase TEXT PRIMARY KEY, token TEXT, done INTEGER, stalled INTEGER);
    CREATE TABLE IF NOT EXISTS import_chats (id TEXT PRIMARY KEY, title TEXT, members TEXT, group_id TEXT, own TEXT);
    CREATE TABLE IF NOT EXISTS import_keys (key TEXT PRIMARY KEY, chat TEXT);
    CREATE INDEX IF NOT EXISTS import_keys_lower ON import_keys(lower(key));
    CREATE TABLE IF NOT EXISTS import_items (id TEXT PRIMARY KEY, chat TEXT, direct TEXT, kind TEXT, sender TEXT,
      time TEXT, service TEXT, text TEXT, reply_to TEXT, reaction TEXT, files TEXT, event TEXT, target TEXT, data TEXT);
    CREATE TABLE IF NOT EXISTS import_pages AS SELECT * FROM import_items WHERE false;
    CREATE TABLE IF NOT EXISTS import_files (id TEXT PRIMARY KEY, record TEXT, name TEXT, mime TEXT, uti TEXT, size INTEGER);
    INSERT INTO import_records SELECT record, id, coalesce(size, 0) FROM import_files
      WHERE NOT EXISTS (SELECT 1 FROM import_records) ON CONFLICT DO NOTHING`)
  const missing = (table, ...names) => {
    const columns = db.prepare('SELECT name FROM pragma_table_info(?)').all(table).map(c => c.name)
    return names.filter(name => !columns.includes(name)).map(name => db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} TEXT`))
  }
  missing('attachments', 'path', 'state', 'digest')
  // Up to version 0.6 the current and the earlier IDs of a chat were not told apart.
  const mixed = !db.prepare("SELECT 1 FROM sqlite_schema WHERE name='import_unchecked'").get()
  if (mixed) db.exec(`CREATE TABLE import_unchecked (id TEXT PRIMARY KEY);
    INSERT OR IGNORE INTO import_links SELECT lower(key), chat FROM import_keys WHERE chat GLOB 'group:*';
    DELETE FROM import_keys`)
  if (missing('import_chats', 'group_id', 'own').length || mixed) db.exec("DELETE FROM import_state WHERE phase='history-chats'")
}

const staging = ['import_state', 'import_chats', 'import_keys', 'import_items', 'import_pages', 'import_files']
const discard = db => db.exec(staging.map(table => `DELETE FROM ${table};`).join(''))
// The IDs are random, so with an index each page of messages would write parts of all of it again. The first time through the list,
// the items go to import_pages, without an index. After the last page it becomes import_items. The phase has a name of its own,
// so that an earlier version that takes over in between reads the list from the start.
const firstPages = 'history-pages'
const phaseExists = (db, phase) => Boolean(db.prepare('SELECT 1 FROM import_state WHERE phase=?').get(phase))
function useFirstPages(db) {
  if (!phaseExists(db, firstPages)) return
  db.exec(`DELETE FROM import_pages WHERE rowid IN (SELECT rowid FROM
      (SELECT rowid, row_number() OVER (PARTITION BY id ORDER BY rowid) copy FROM import_pages) WHERE copy>1);
    DROP TABLE import_items;
    ALTER TABLE import_pages RENAME TO import_items;
    CREATE UNIQUE INDEX import_items_id ON import_items(id);
    UPDATE import_state SET phase='history-messages' WHERE phase='${firstPages}'`)
}
const lastImport = db => db.prepare("SELECT token since FROM import_state WHERE phase='changes'").get()

async function request(method, params) {
  parentPort.postMessage({ method, ...params })
  const [result] = await once(parentPort, 'message')
  return result
}

async function stage(db, method, schema, save, phase = method) {
  const state = db.prepare('SELECT token, done, coalesce(stalled, 0) stalled FROM import_state WHERE phase=?')
  const record = db.prepare(`INSERT INTO import_state VALUES (?,?,?,?)
    ON CONFLICT(phase) DO UPDATE SET token=excluded.token, done=excluded.done, stalled=excluded.stalled`)
  const resumed = state.get(phase)
  if (resumed?.done) return
  if (resumed?.token) await retryBusy(db, () => record.run(phase, resumed.token, 0, resumed.stalled + 1), { worker: true })
  const page = z.object({ items: z.array(z.unknown()), next: z.string().min(1).nullable(), token: z.string().min(1).nullish() })
  let token = resumed?.token ?? undefined
  do {
    const { items, next, token: latest } = page.parse(await request(method, { token, phase }))
    check(next !== token, 'history_failed', 'The iCloud history download stopped advancing.')
    await retryBusy(db, () => transaction(db, () => {
      for (const item of items) {
        const parsed = schema.safeParse(item)
        if (parsed.success) save(parsed.data)
      }
      record.run(phase, next ?? latest ?? null, next === null ? 1 : 0, 0)
    }), { worker: true })
    token = next
  } while (token)
}

async function fetchFile(db, record, path) {
  const result = await request('history-download', { files: { [record]: path } })
  try {
    const entry = lstatSync(path, { throwIfNoEntry: false })
    const retry = !result?.error || recordFailed(result.error)
    if (!entry?.isFile() || entry.nlink !== 1) return { retry }
    if (result?.error || !await intact(db, record, path)) {
      discardTransfer(path, entry)
      return { retry }
    }
    chmodSync(path, 0o600)
    return { digest: await savedDigest(path), entry }
  } catch {
    return {}
  }
}

function discardTransfer(path, entry) {
  const current = lstatSync(path, { throwIfNoEntry: false })
  if (current?.nlink === 1 && current.dev === entry.dev && current.ino === entry.ino) rmSync(path)
}

async function leftFile(db, listed, path) {
  try {
    const digest = await savedDigest(path)
    if (!digest || !await provenWhole(db, listed, path)) return
    chmodSync(path, 0o600)
    return digest
  } catch {}
}

async function fetchAny(db, directory, row, publish) {
  const records = cloudRecords(db, JSON.parse(row.source)).map(listed => ({ ...listed, path: savedFile(directory, listed.record) }))
  for (const { path, source, size, ...listed } of records) {
    const digest = await leftFile(db, listed, path)
    if (digest) return publish({ state: 'downloaded', path, digest, source, size })
  }
  for (const { record, path, source, size } of records) {
    const existing = lstatSync(path, { throwIfNoEntry: false })
    if (existing && (!existing.isFile() || existing.nlink !== 1)) continue
    const target = existing ? `${path}.${randomUUID()}.part` : path
    try {
      const { digest, retry, entry } = await fetchFile(db, record, target)
      if (digest) return await publish({ state: 'downloaded', path, digest, source, size }, { target, record, entry })
      if (!retry) return
    } finally {
      if (existing) rmSync(target, { force: true })
    }
  }
}

async function download(db, directory) {
  const pending = db.prepare(`SELECT message, part, state, source FROM attachments
    WHERE json_extract(source,'$.cloud') IS NOT NULL AND coalesce(state,'') <> 'downloaded' ORDER BY state IS 'failed', rowid`).all()
  // Meanwhile a part can be unsent or replaced by its live copy. Then this file is no longer the one that the part has.
  const mark = db.prepare(`UPDATE attachments SET state=?, path=?, digest=?, source=coalesce(?, source), size=coalesce(?, size)
    WHERE message=? AND part=? AND source=?`)
  const referenced = db.prepare(`SELECT 1 FROM attachments WHERE path=? OR json_extract(source,'$.cloud')=?
    OR json_extract(source,'$.imported.cloud')=? OR coalesce(json_extract(source,'$.guid'),json_extract(source,'$.imported.guid'))
      =(SELECT guid FROM import_records WHERE record=?) LIMIT 1`)
  const markAll = (rows, { state, path = null, digest = null, source = null, size = null }, transfer) => rows.length && retryBusy(db, () => transaction(db, () => {
    const count = rows.reduce((marked, row) => marked + mark.run(state, path, digest, source, size, row.message, row.part, row.source).changes, 0)
    if (transfer) {
      const { target, record, entry } = transfer
      const needed = count || referenced.get(path, record, record, record)
      if (target !== path && needed) renameSync(target, path)
      if (target === path && !needed) discardTransfer(path, entry)
    }
    return count
  }), { worker: true })
  let downloaded = 0
  let failed = 0
  for (const rows of Map.groupBy(pending, row => row.source).values()) {
    // Before the attempt, so that a file that ends the import comes last in the next one.
    await markAll(rows.filter(({ state }) => state !== 'failed'), { state: 'failed' })
    const count = await fetchAny(db, directory, rows[0], (file, transfer) => markAll(rows, file, transfer))
    if (count !== undefined) downloaded += count
    else failed += await markAll(rows, { state: 'failed' })
  }
  return { downloaded_attachments: downloaded, failed_attachments: failed }
}

function reconcileGroups(db) {
  const groups = db.prepare(`SELECT DISTINCT c.id, c.members FROM history h
    JOIN messages m ON m.id=h.id JOIN chats c ON c.id=m.chat
    WHERE h.chat LIKE 'group:%' AND h.chat<>m.chat AND m.chat NOT GLOB 'history:*'`).all()
  const move = db.prepare(`UPDATE messages AS m SET chat=h.chat FROM history h
    WHERE m.chat=? AND m.id=h.id AND h.chat LIKE 'group:%'`)
  const prune = db.prepare(`DELETE FROM chats WHERE id=? AND NOT EXISTS (SELECT 1 FROM messages WHERE chat=chats.id)
    AND NOT EXISTS (SELECT 1 FROM temp.fresh f JOIN temp.history h ON h.id=f.id WHERE h.chat=chats.id)`)
  for (const { id, members } of groups) {
    if (id.startsWith('group:') && id !== memberGroup(members)) continue
    move.run(id)
    prune.run(id)
  }
}

// Live messages say best who is in a group. iCloud fills in the rest, and what is newer there.
// If the two name other people and no join or leave says why, the group ID goes, which stops sends.
// The own address comes from iCloud only while `seen` is empty, so before the first live message.
function routeFromCloud(db, missed) {
  const cloud = db.prepare(`SELECT i.id chat, i.title, i.members, i.group_id, i.own, c.members known, c.title shown
    FROM import_chats i JOIN chats c ON c.id=i.id WHERE i.id=? AND i.members<>'[]'`)
  const rename = db.prepare('UPDATE chats SET members=?, title=? WHERE id=?')
  const use = ({ chat, title, members, known, shown }) => {
    const names = list => JSON.parse(list).join(', ')
    if (members !== known) rename.run(members, title || (shown === names(known) ? names(members) : shown), chat)
  }
  // Without a list of members from iCloud, a new message from someone else still shows that the list here is out of date.
  // So does one that only a proof put here, whatever iCloud's list says.
  const stranger = db.prepare(`UPDATE routes SET group_id=NULL WHERE chat=? AND EXISTS (SELECT 1 FROM messages m JOIN chats c ON c.id=m.chat
    WHERE m.chat=routes.chat AND (${messageTime}) >= strftime('%Y%m%d%H%M', routes.seen)
      AND m.time > routes.seen AND m.sender<>'me' AND m.sender NOT IN (SELECT value FROM json_each(c.members))
      AND (? OR m.id IN (SELECT id FROM import_loose)))`)
  for (const { chat, changed } of missed) {
    const row = cloud.get(chat)
    if (row && row.members !== row.known) {
      if (changed) use(row)
      else db.prepare('UPDATE routes SET group_id=NULL WHERE chat=?').run(chat)
    }
    stranger.run(chat, row ? 0 : 1)
  }
  db.exec(`INSERT INTO routes SELECT id, group_id, own, NULL FROM import_chats WHERE true ON CONFLICT(chat) DO UPDATE SET
    own=iif(seen IS NULL, coalesce(excluded.own, own), iif(excluded.group_id < group_id, NULL, own)),
    group_id=iif(seen IS NULL, excluded.group_id, coalesce(min(group_id, excluded.group_id), group_id))`)
  for (const { chat } of db.prepare("SELECT chat FROM routes WHERE seen IS NULL AND chat LIKE 'group:%'").all()) {
    const row = cloud.get(chat)
    if (row) use(row)
  }
  db.exec(`UPDATE chats AS c SET title=i.title FROM import_chats i JOIN routes r ON r.chat=i.id
    WHERE c.id=i.id AND i.id GLOB 'group:*' AND c.members=i.members AND i.members<>'[]'
      AND c.title<>i.title AND trim(i.title)<>'' AND EXISTS (
        SELECT 1 FROM events e WHERE e.chat=i.id AND e.kind='rename_message'
          AND e.id NOT IN (SELECT id FROM import_loose) AND json_extract(e.data,'$.name')=i.title
          AND (r.seen IS NULL OR julianday(e.time)>julianday(r.seen))
          AND NOT EXISTS (SELECT 1 FROM events other WHERE other.chat=e.chat AND other.kind='rename_message'
            AND other.id<>e.id AND julianday(other.time)>=julianday(e.time)))`)
}

const currentTapbacks = `SELECT h.id message, h.chat, h.reply_to target, h.reaction,
    json_extract(h.data,'$.part') part
  FROM temp.history h CROSS JOIN messages m ON m.id=h.id
  WHERE h.kind='reaction' AND h.sender='me' AND h.service='imessage' AND NOT h.loose
    AND (h.direct IS NULL OR h.direct=h.chat)
    AND m.chat=h.chat AND m.sender=h.sender AND m.reply_to=h.reply_to AND m.reaction=h.reaction
    AND json_extract(m.content,'$.part')=json_extract(h.data,'$.part')`

const placedTapbacks = `SELECT m.id message, m.chat, m.reply_to target, m.reaction,
    json_extract(m.content,'$.part') part
  FROM temp.settled s CROSS JOIN messages m ON m.id=s.id
  WHERE m.chat=s.chat AND m.sender='me' AND m.service='imessage' AND m.reaction IS NOT NULL
    AND json_extract(m.content,'$.history_account')=?`

function settleTapbacks(db, account, source, ...bindings) {
  if (!account) return
  const receipts = db.prepare(`SELECT p.id, p.action, r.* FROM (${source}) r
    CROSS JOIN proposals p ON json_extract(p.result,'$.message')=r.message
    WHERE p.state IN ('sending','unknown') AND json_extract(p.action,'$.kind')='tapback'`).all(...bindings)
  const settle = db.prepare("UPDATE proposals SET state='accepted', result=? WHERE id=?")
  for (const { id, action, message, chat, target, reaction, part } of receipts) {
    const pending = JSON.parse(action)
    if (pending.account !== account || pending.chat !== chat || pending.target !== target ||
        (pending.part ?? 0) !== part || reactionLabel(pending) !== reaction) continue
    settle.run(JSON.stringify({ message, chat, confirmed: true }), id)
  }
}

const takenBack = part => `EXISTS (SELECT 1 FROM events e WHERE e.target=h.id AND e.kind='unsend' AND e.sender=h.sender AND json_extract(e.data,'$.part')=${part})`
// iCloud does not say which part the text is. textPart in parts.js follows the same rule.
const textPart = `(SELECT CASE WHEN min(part) IS NOT 0 THEN 0 WHEN max(part) < count(DISTINCT part) THEN count(DISTINCT part) END
  FROM (SELECT json_extract(value,'$.part') part FROM json_each(h.files)))`
const imported = "(m.content IS NULL OR json_extract(m.content,'$.imported') IS NOT NULL)"
const droppedFile = `(${imported} AND m.unsent IS NOT NULL AND json_extract(j.value,'$.part') NOT IN (SELECT json_extract(k.value,'$.part') FROM json_each(m.files) k))`
const unsentFile = `json_extract(j.value,'$.part') IN (SELECT value FROM json_each(m.content,'$.unsent_parts'))`

// An outage is only done once the list of messages was read to its end after it ended, and if this import goes back far enough.
// Before the first import nobody knows what was here already, so what came with that one says nothing about an outage.
function settleOutages(db, outages, { since, first }) {
  const now = new Date().toISOString()
  if (first) db.prepare('INSERT OR IGNORE INTO first_import VALUES (1,?)').run(now)
  const start = [since && new Date(since).toISOString(), db.prepare('SELECT time FROM first_import').get()?.time].filter(Boolean).sort().at(-1) ?? ''
  const settle = db.prepare('UPDATE outages SET checked=?, recovery=? WHERE since=? AND until=?')
  for (const outage of outages) settle.run(now, outage.since >= start ? 'done' : 'unknown', outage.since, outage.until)
}

function publish(db, since, workerAccount, first, outages) {
  const account = workerAccount && db.prepare('SELECT account FROM session WHERE id=1').get()?.account === workerAccount
    ? workerAccount : null
  db.exec(`PRAGMA cache_size=-32768; DROP TABLE IF EXISTS temp.history; DROP TABLE IF EXISTS temp.places; DROP TABLE IF EXISTS temp.fresh;
    CREATE TEMP TABLE places (key TEXT PRIMARY KEY, chat TEXT);
    INSERT INTO places SELECT key, ${currentChat('k.key')} FROM (SELECT DISTINCT chat key FROM import_items) k;
    CREATE TEMP TABLE history AS SELECT i.*, lower(i.chat) key, i.chat IN (SELECT key FROM import_keys) exact, coalesce(p.chat, i.direct) resolved FROM import_items i
      JOIN places p ON p.key=i.chat;
    ALTER TABLE temp.history ADD COLUMN loose INTEGER;
    UPDATE temp.history SET loose=resolved IS NULL, chat=coalesce(resolved, 'history:' || key)`)
  if (since) db.prepare(`DELETE FROM temp.history WHERE julianday(time) < julianday(?)
    AND coalesce(event,'') NOT IN ('change_participants','group_action')`).run(since)
  db.exec(`CREATE TEMP TABLE fresh (id TEXT PRIMARY KEY);
    INSERT INTO fresh SELECT id FROM temp.history h
      WHERE iif(kind='event', NOT EXISTS (SELECT 1 FROM events WHERE id=h.id), NOT EXISTS (SELECT 1 FROM messages WHERE id=h.id)) ORDER BY id`)
  noteLoose(db)
  const put = db.prepare('INSERT OR IGNORE INTO chats VALUES (?,?,?)')
  const contact = db.prepare('INSERT OR IGNORE INTO contacts VALUES (?,?)')
  let imported_chats = 0
  const chats = [
    ...db.prepare('SELECT id, title, members FROM import_chats ORDER BY rowid').all(),
    ...db.prepare(`SELECT DISTINCT chat id, NULL title, iif(chat GLOB 'history:*', '[]', json_array(chat)) members FROM temp.history
      WHERE chat NOT IN (SELECT id FROM import_chats UNION SELECT id FROM chats)
        AND (chat NOT GLOB 'history:*' OR id IN (SELECT id FROM temp.fresh)) ORDER BY chat`).all()
  ]
  for (const { id, title, members } of chats) {
    const list = JSON.parse(members)
    imported_chats += put.run(id, title || list.join(', '), members).changes
    for (const member of list) contact.run(member, member)
  }
  reconcileGroups(db)
  const file = `json_object('name', f.name, 'mime', f.mime, 'size', f.size, 'part', json_extract(j.value,'$.part'))`
  const files = `(SELECT json_group_array(${file}) FROM json_each(h.files) j
    LEFT JOIN import_files f ON f.id=json_extract(j.value,'$.id'))`
  const messages = db.prepare(`INSERT OR IGNORE INTO messages
    (id,chat,sender,time,text,reply_to,files,reaction,service,content)
    SELECT id, chat, sender, time, text, reply_to, ${files}, reaction, service,
      CASE WHEN kind='reaction' THEN json_patch(json_object('part', json_extract(data,'$.part'), 'imported', json('true')),
        iif(loose AND sender='me' AND service='imessage' AND ? IS NOT NULL, json_object('history_account', ?), '{}')) END
    FROM temp.history h WHERE kind IN ('message','reaction') ORDER BY time, id`).run(account, account).changes
  db.exec(`UPDATE messages AS m SET time=h.time FROM temp.history h
    WHERE h.id=m.id AND m.time LIKE '%:%:__Z' AND unixepoch(m.time)%1000=0 AND abs(unixepoch(h.time)-unixepoch(m.time)) <= 1000`)
  const missingFile = `(SELECT ${file} FROM json_each(h.files) j JOIN import_files f ON f.id=json_extract(j.value,'$.id')
    WHERE json_extract(k.value,'$.name') IS NULL AND json_extract(j.value,'$.part')=json_extract(k.value,'$.part'))`
  db.exec(`UPDATE messages AS m SET files=(
    SELECT json_group_array(json(coalesce(${missingFile}, k.value))) FROM json_each(m.files) k)
    FROM temp.history h WHERE h.id=m.id AND h.kind='message' AND ${fromImport}
    AND EXISTS (SELECT 1 FROM json_each(m.files) f WHERE json_extract(f.value,'$.name') IS NULL)`)
  // The sender took these back before this import brought them. What was stored before stays as it is.
  db.exec(`UPDATE messages AS m SET unsent=h.unsent,
      text=iif(${takenBack(textPart)}, NULL, m.text),
      files=(SELECT json_group_array(json(f.value)) FROM json_each(m.files) f WHERE NOT ${takenBack("json_extract(f.value,'$.part')")})
    FROM (SELECT h.id, h.sender, h.files, max(e.time) unsent FROM temp.history h
      CROSS JOIN events e ON e.target=h.id AND e.kind='unsend' AND e.sender=h.sender WHERE h.kind='message' GROUP BY h.id) h
    WHERE m.id=h.id AND m.id IN (SELECT id FROM temp.fresh)`)
  const events = db.prepare(`INSERT OR IGNORE INTO events (id,kind,chat,sender,time,target,data)
    SELECT id, event, chat, sender, time, target, data FROM temp.history WHERE kind='event' ORDER BY time, id`).run().changes
  placeHistory(db, () => settleTapbacks(db, account, placedTapbacks, account))
  settleTapbacks(db, account, currentTapbacks)
  db.exec(`INSERT OR IGNORE INTO contacts SELECT sender, sender FROM (${oldSenders(db)})`)
  // What came before the chat record is compared with its list of members later.
  db.exec(`INSERT OR IGNORE INTO temp.fresh SELECT id FROM import_unchecked;
    CREATE TEMP TABLE newer AS SELECT f.id, r.chat, 0 changed FROM temp.fresh f CROSS JOIN messages m ON m.id=f.id JOIN routes r ON r.chat=m.chat AND m.time > r.seen
      UNION ALL SELECT f.id, r.chat, e.kind IN ('change_participants','group_action') AND f.id IN (SELECT id FROM temp.history WHERE exact) FROM temp.fresh f CROSS JOIN events e ON e.id=f.id
        JOIN routes r ON r.chat=e.chat AND e.time > r.seen WHERE ${isEvent('e.id')};
    DELETE FROM import_unchecked;
    INSERT OR IGNORE INTO import_unchecked SELECT id FROM newer WHERE chat NOT IN (SELECT id FROM import_chats WHERE members<>'[]')`)
  const missed = db.prepare(`SELECT chat, max(changed) changed FROM (
    SELECT chat, changed FROM temp.newer
    UNION ALL
    SELECT i.id, 0 FROM import_chats i JOIN routes r ON r.chat=i.id
    WHERE i.id GLOB 'group:*' AND i.members='[]' AND r.seen IS NOT NULL AND r.group_id IS NOT NULL
  ) GROUP BY chat`).all()
  routeFromCloud(db, missed)
  const attachments = db.prepare(`INSERT INTO attachments (message,part,name,mime,uti,size,source,state)
    SELECT h.id, json_extract(j.value,'$.part'), f.name, f.mime, f.uti, f.size,
      json_object('cloud', f.record, 'guid', f.id), 'remote'
    FROM temp.history h JOIN json_each(h.files) j JOIN import_files f ON f.id=json_extract(j.value,'$.id')
    WHERE h.kind='message' AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.id=h.id AND (${droppedFile} OR ${unsentFile})) ON CONFLICT(message, part) DO NOTHING`).run().changes
  // An item whose file has not arrived yet waits for the next import.
  db.prepare(`DELETE FROM import_items AS i WHERE julianday(time) < julianday(?) OR
    NOT EXISTS (SELECT 1 FROM json_each(i.files) j WHERE json_extract(j.value,'$.id') NOT IN (SELECT id FROM import_files))`).run(since ?? null)
  db.exec(`DROP TABLE temp.history; DROP TABLE temp.places; DROP TABLE temp.fresh; DROP TABLE temp.newer;
    UPDATE import_state SET done=0, stalled=0;
    DELETE FROM import_state WHERE phase IN ('changes', 'pending')`)
  db.prepare("INSERT INTO import_state (phase, token) VALUES ('changes', ?)").run(since ?? null)
  settleOutages(db, outages, { since, first })
  if (messages) db.prepare('INSERT INTO import_ranges SELECT max(seq)-?+1, max(seq) FROM messages').run(messages)
  return {
    imported_chats, imported_messages: messages,
    ...(events && { imported_events: events }), ...(attachments && { imported_attachments: attachments })
  }
}

// After a full import, the tokens and the date limit stay, so that the next request with `changes` brings only what is new in iCloud.
async function importHistory(db, { since, attachments, changes, account }) {
  const { cutoff, first } = await retryBusy(db, () => transaction(db, () => {
    prepareStore(db)
    const last = lastImport(db)
    const stalled = db.prepare('SELECT 1 FROM import_state WHERE stalled >= ?').get(last ? 6 : 1)
    const saved = changes && (last ?? db.prepare("SELECT token since FROM import_state WHERE phase='pending'").get())
    const cutoff = saved ? saved.since : since
    if (stalled || (last && !changes)) discard(db)
    if (phaseExists(db, 'history-messages')) db.prepare('DELETE FROM import_state WHERE phase=?').run(firstPages)
    if (!phaseExists(db, firstPages)) db.exec('DELETE FROM import_pages')
    if (stalled || !last || !changes) db.prepare("INSERT OR REPLACE INTO import_state (phase, token) VALUES ('pending', ?)").run(cutoff ?? null)
    return { cutoff, first: !changes && !last }
  }), { worker: true })
  indexReplies(db)
  indexSenders(db)
  const chat = db.prepare(`INSERT INTO import_chats VALUES (?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET
    title=excluded.title, members=iif(excluded.members='[]' AND excluded.id NOT GLOB 'group:*', members, excluded.members),
    group_id=excluded.group_id, own=coalesce(excluded.own, own)
    WHERE group_id IS NULL OR excluded.group_id <= group_id`)
  const key = db.prepare('INSERT OR REPLACE INTO import_keys VALUES (?,?)')
  const oldKey = db.prepare('INSERT OR IGNORE INTO import_links VALUES (lower(?),?)')
  await stage(db, 'history-chats', cloudChat, ({ id, keys, old_keys, members, title, service, group_id, own }) => {
    chat.run(id, title ?? null, JSON.stringify(members), group_id ?? null, service === 'sms' ? null : own ?? null)
    for (const name of keys) key.run(name, id)
    for (const name of old_keys) oldKey.run(name, id)
  })
  const listed = phaseExists(db, 'history-messages')
  // A list that an interrupted import had finished can be from before an outage ended.
  const outages = db.prepare("SELECT 1 FROM import_state WHERE phase IN ('history-messages', ?) AND done").get(firstPages) ? []
    : db.prepare('SELECT since, until FROM outages WHERE recovery IS NULL').all()
  const item = db.prepare(`INSERT OR IGNORE INTO ${listed ? 'import_items' : 'import_pages'} VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
  await stage(db, 'history-messages', cloudItem, m => item.run(m.id, m.chat, m.direct ?? null, m.kind, m.sender,
    new Date(m.time).toISOString(), m.service ?? null, m.text ?? null, m.reply_to ?? null, m.reaction ?? null,
    JSON.stringify((m.files ?? []).map((file, idx) => typeof file === 'string' ? { id: file, part: idx } : file)),
    m.event ?? null, m.target ?? null, JSON.stringify(m.kind === 'reaction' ? { part: m.part } : m.data ?? {})), listed ? undefined : firstPages)
  await retryBusy(db, () => transaction(db, () => useFirstPages(db)), { worker: true })
  const file = db.prepare('INSERT OR REPLACE INTO import_files VALUES (?,?,?,?,?,?)')
  const checksum = db.prepare('INSERT OR REPLACE INTO import_checksums VALUES (?,?)')
  const noChecksum = db.prepare('DELETE FROM import_checksums WHERE record=?')
  const known = db.prepare(`INSERT INTO import_records VALUES (?,?,?)
    ON CONFLICT(record) DO UPDATE SET guid=excluded.guid, size=excluded.size
    WHERE guid<>excluded.guid OR size<>excluded.size`)
  await stage(db, 'history-attachments', cloudFile, f => {
    file.run(f.id, f.record, f.name ?? null, f.mime ?? null, f.uti ?? null, f.size ?? null)
    if (f.md5) checksum.run(f.record, f.md5)
    else noChecksum.run(f.record)
    known.run(f.record, f.id, f.size ?? 0)
  })
  readAhead(db)
  const result = await retryBusy(db, () => transaction(db, () => publish(db, cutoff, account, first, outages)), { worker: true })
  parentPort.postMessage({ published: result.imported_messages + (result.imported_events ?? 0) })
  return attachments ? { ...result, ...await download(db, attachments) } : result
}

const db = new DatabaseSync(workerData.path, { timeout: 5000 })
try {
  db.exec('PRAGMA trusted_schema=OFF; PRAGMA foreign_keys=ON')
  parentPort.postMessage(await importHistory(db, workerData))
} finally {
  db.close()
}

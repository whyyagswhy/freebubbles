import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { closeSync, constants, existsSync, openSync, readFileSync, rmSync, writeSync } from 'node:fs'
import { stagedPath } from './attachments.js'
import { check, retryBusy, transaction } from './data.js'
import { initialize } from './grants.js'
import { bubbles, describeBubble } from './parts.js'
import { bare } from './people.js'
import { act, checkNamed, draftSend, fingerprint } from './send.js'
import { requestView } from './view.js'

// A part as text, with the rest of the request around it, stays below the size that the server accepts for any request.
export const partSize = 90 * 1024
const bytesLife = 30 * 60000
const cardLife = 24 * 3600000
const recordLife = 30 * 24 * 3600000
const openCards = 50
const stagedFiles = 4
const answerWithin = 20000

const sha256 = value => createHash('sha256').update(value).digest('hex')
const running = new Map()

const change = ({ db }, write) => retryBusy(db, () => transaction(db, write))
const destination = (provider, { kind, params }) => provider.prepare({ kind, ...params }).destination

function find({ provider: { db }, connection }, draft) {
  const row = db.prepare('SELECT * FROM transfers WHERE id=? AND connection=?').get(sha256(draft), connection)
  check(row, 'card_expired', 'This card no longer works. Ask for a new one in the chat.')
  return { ...row, target: JSON.parse(row.target) }
}

function forgetBytes({ db, storage }, { id }) {
  rmSync(stagedPath(storage, id), { force: true })
  db.prepare('UPDATE transfers SET digest=NULL, name=NULL, size=NULL, received=0 WHERE id=?').run(id)
}

function recipientView(shown, people, sms) {
  const { members } = shown
  const name = people.title(shown)
  const entry = member => ({ name: people.name(member), ...(people.name(member) !== bare(member) && { address: bare(member) }) })
  return { name, ...(members.length === 1 && entry(members[0]).address && { address: entry(members[0]).address }),
    ...(members.length > 1 && { members: members.slice(0, 20).map(entry), more: Math.max(members.length - 20, 0) || undefined }), sms }
}

const waitingForFile = 'Nothing has been sent yet. The owner chooses one file in the card and presses Send there. Do not ask for a link, a path or the contents of the file.'

export async function openCard(context, { to, text, reply_to, reply_part, sms, title }) {
  const { provider, people, connection } = context
  const { db } = provider
  const [kind, { text: caption, files, ...params }, named] = await draftSend({ ...context, loaded: [] }, { to, text, reply_to, reply_part, sms, title })
  const shown = destination(provider, { kind, params })
  checkNamed(named, shown)
  const draft = randomBytes(24).toString('base64url')
  const request = randomUUID()
  await change(provider, () => {
    const old = db.prepare(`SELECT id FROM transfers WHERE connection=? AND request NOT IN (SELECT id FROM proposals)
      ORDER BY created DESC, rowid DESC LIMIT -1 OFFSET ?`).all(connection, openCards - 1)
    for (const row of old) {
      forgetBytes(provider, row)
      db.prepare('DELETE FROM transfers WHERE id=?').run(row.id)
    }
    db.prepare('INSERT INTO transfers (id,connection,first,request,target,shown,created,touched) VALUES (?,?,?,?,?,?,?,?)')
      .run(sha256(draft), connection, request, request, JSON.stringify({ kind, params, caption }), JSON.stringify(shown), Date.now(), Date.now())
  })
  return { state: 'waiting_for_file', to: people.title(shown), request_id: request,
    next: `${waitingForFile} When the owner says it is done, check get_request.`, card: { draft } }
}

// An agent asks about the first request ID. A new try after a failure has another one.
export function followCard({ db }, id) {
  const row = db.prepare('SELECT request, created FROM transfers WHERE first=?').get(id)
  if (!row) return { id }
  if (db.prepare('SELECT 1 FROM proposals WHERE id=?').get(row.request)) return { id: row.request }
  const open = row.created > Date.now() - cardLife
  return { waiting: { state: open ? 'waiting_for_file' : 'expired', request_id: id,
    next: open ? waitingForFile : 'Nothing was sent. The card is too old. Show a new one if it still matters.' } }
}

const canRetry = item => ['failed', 'expired'].includes(item.state)

function outcome({ provider, people }, { id, request }) {
  const item = provider.known(request)
  if (!item) return { state: running.has(id) ? 'sending' : 'ready' }
  if (running.has(id) && ['preparing', 'sending'].includes(item.state)) return { state: 'sending', request_id: request }
  const { state, expires, delivered, read, next } = requestView(item, people, provider)
  return { state, request_id: request, expires, delivered, read, next, ...(canRetry(item) && { retry: true }) }
}

export function cardStatus(context, { draft }) {
  const { provider, people } = context
  const row = find(context, draft)
  const { target: { params, caption }, created } = row
  const state = outcome(context, row)
  check(state.state !== 'ready' || created > Date.now() - cardLife, 'card_expired', 'This card no longer works. Ask for a new one in the chat.')
  const quoted = params.reply_to && provider.message({ chat: params.chat, target: params.reply_to })
  const part = quoted && provider.partOf(params)
  const words = quoted && bubbles(quoted).find(bubble => bubble.part === part)?.text?.trim()
  return { to: recipientView(JSON.parse(row.shown), people, params.service === 'sms'), people: sha256(row.shown), text: caption, reply_to: words?.slice(0, 200),
    reply_about: quoted && !words ? describeBubble(quoted, part, people.name(quoted.sender)) : undefined,
    most: provider.fileLimit, part_size: partSize, ...state }
}

function writePart({ storage }, { id, received }, bytes) {
  const file = openSync(stagedPath(storage, id), constants.O_WRONLY | constants.O_CREAT | constants.O_NOFOLLOW, 0o600)
  try {
    for (let at = 0; at < bytes.length;) at += writeSync(file, bytes, at, bytes.length - at, received + at)
  } finally {
    closeSync(file)
  }
}

export async function takePart(context, { draft, digest, name, size, offset, data, discard }) {
  const { provider } = context
  const { db } = provider
  const bytes = Buffer.from(data ?? '', 'base64')
  return change(provider, () => {
    const row = find(context, draft)
    const item = provider.known(row.request)
    check(!running.has(row.id) && (!item || canRetry(item)), 'already_sent', 'This card already sent its file.')
    check(row.created > Date.now() - cardLife, 'card_expired', 'This card no longer works. Ask for a new one in the chat.')
    if (discard) {
      forgetBytes(provider, row)
      return { received: 0 }
    }
    check(size <= provider.fileLimit, 'too_large', `Choose a file up to ${provider.fileLimit / 1024 ** 2} MiB.`)
    if (row.digest !== digest || row.size !== size) {
      const { staged } = db.prepare('SELECT count(*) staged FROM transfers WHERE digest IS NOT NULL AND id<>?').get(row.id)
      check(staged < stagedFiles, 'busy', 'Other files are still being sent. Try again in a few minutes.')
      forgetBytes(provider, row)
      Object.assign(row, { received: 0 })
    }
    const fits = offset === row.received && row.received + bytes.length <= size
    if (fits) writePart(provider, row, bytes)
    const received = row.received + (fits ? bytes.length : 0)
    db.prepare('UPDATE transfers SET digest=?, name=?, size=?, received=?, touched=? WHERE id=?')
      .run(digest, name, size, received, Date.now(), row.id)
    return { received }
  })
}

function finishedFile(provider, row, digest) {
  check(row.digest === digest && row.received === row.size, 'upload_incomplete', 'The file is not complete yet.')
  let bytes
  try { bytes = readFileSync(stagedPath(provider.storage, row.id)) } catch {}
  if (bytes && sha256(bytes) === digest) return { name: row.name, digest, bytes }
  forgetBytes(provider, row)
  check(false, 'upload_incomplete', 'The file did not arrive intact. It has to be uploaded again.')
}

async function dispatch(context, row, { digest, people, text, again }) {
  const { provider } = context
  const { target: { kind, params } } = row
  const file = finishedFile(provider, row, digest)
  const current = () => {
    const shown = JSON.stringify(destination(provider, row.target))
    provider.db.prepare('UPDATE transfers SET shown=? WHERE id=?').run(shown, row.id)
    return shown
  }
  const shown = current()
  check(sha256(shown) === people, 'destination_changed', 'Nothing was sent. The people in this chat changed.')
  const args = { ...params, text }
  const input = fingerprint('send', args, [file])
  const twin = !again && provider.recent(input)
  if (twin && twin.id !== row.request) return { state: 'repeated', earlier: requestView(twin, context.people, provider).state }
  const staged = provider.mode === 'demo' ? provider.keep(file) : file
  const draft = () => [kind, { ...params, text, files: [{ digest, name: staged.name }] }, JSON.parse(shown).members.toSorted()]
  try {
    await act({ ...context, loaded: [file], draft }, 'send', { request_id: row.request, ...args })
  } catch (error) {
    if (error.code === 'destination_changed') current()
    throw error
  }
}

export async function sendStaged(context, { draft, digest, people, text, again, retry }) {
  const { provider } = context
  const { db } = provider
  let row = find(context, draft)
  const item = provider.known(row.request)
  if (item && retry === row.request && canRetry(item) && !running.has(row.id)) {
    await change(provider, () => db.prepare('UPDATE transfers SET request=? WHERE id=? AND request=?').run(randomUUID(), row.id, retry))
    row = find(context, draft)
  }
  if (!running.has(row.id)) {
    if (provider.known(row.request)) return outcome(context, row)
    check(row.created > Date.now() - cardLife, 'card_expired', 'This card no longer works. Ask for a new one in the chat.')
    const send = dispatch(context, row, { digest, people, text: text?.trim() ? text : undefined, again })
    running.set(row.id, send)
    send.catch(() => {}).finally(() => {
      running.delete(row.id)
      return sweep(provider)
    }).catch(() => {})
  }
  let timer
  const late = new Promise(resolve => { timer = setTimeout(resolve, answerWithin, { state: 'sending' }) })
  try {
    return await Promise.race([running.get(row.id), late]) ?? outcome(context, find(context, draft))
  } finally {
    clearTimeout(timer)
  }
}

// Bytes go as soon as no request needs them, and after half an hour in any case. What was sent stays known for a month, so that a card
// that is opened again cannot send twice.
export async function sweep(provider) {
  const { db } = provider
  initialize(db)
  const find = db.prepare('SELECT t.*, t.connection IN (SELECT secret FROM remote_access) connected FROM transfers t WHERE id=?')
  const plan = id => {
    const row = find.get(id)
    if (!row || running.has(id)) return {}
    const item = provider.known(row.request)
    const needed = item && ['pending', 'preparing', 'sending'].includes(item.state)
    const idle = row.touched < Date.now() - bytesLife
    // A process that stopped between the write and the record leaves bytes that only the folder knows.
    const staged = row.digest || existsSync(stagedPath(provider.storage, id))
    return { bytes: staged && (idle || (!needed && (!row.connected || (item && !canRetry(item))))),
      record: !needed && (!row.connected || row.touched < Date.now() - recordLife) }
  }
  for (const { id } of db.prepare('SELECT id FROM transfers').all()) {
    const { bytes, record } = plan(id)
    if (!bytes && !record) continue
    await change(provider, () => {
      const { bytes, record } = plan(id)
      if (bytes) forgetBytes(provider, { id })
      if (record) db.prepare('DELETE FROM transfers WHERE id=?').run(id)
    })
  }
}

export function keepSwept(provider) {
  const run = () => sweep(provider).catch(() => {})
  const timer = setInterval(run, 60000).unref()
  run()
  return () => {
    clearInterval(timer)
    return run()
  }
}

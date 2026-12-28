import { createHash, randomBytes } from 'node:crypto'
import { chmodSync, closeSync, constants, copyFileSync, existsSync, openSync, readFileSync, readSync, rmSync, statSync } from 'node:fs'
import { kindOf, nameOf, partSize, portableName, sendLimit, stagedPath, typeOf } from './attachments.js'
import { check, Problem, retryBusy, transaction } from './data.js'
import { initialize } from './grants.js'
import { shrink } from './photo.js'
import { isoSeconds } from './view.js'

// More than this in one message made Chromium close the page of the app.
const most = sendLimit
const cardLife = 30 * 24 * 3600000
const bytesLife = 30 * 60000
const openCards = 50
const stagedFiles = 4
const answerWithin = 5000

const sha256 = value => createHash('sha256').update(value).digest('hex')
const change = ({ db }, write) => retryBusy(db, () => transaction(db, write))
const place = ({ chat, message, part }) => ({ chat, target: message, part })
const version = ({ name, source, digest }) => sha256(JSON.stringify([name, source ?? digest]))
// A name can hold marks that show it in another order, which would hide what kind of file it is.
const nameFor = file => portableName(nameOf({ ...file, name: file.name?.replace(/[\p{Cc}\p{Bidi_Control}]/gu, '') }))
const typeFor = file => file.mime || typeOf(nameFor(file)).mime
const livePhoto = (files, part) => files.find(item => item.part === part)?.live_photo
const downloading = new Map()

function find({ provider: { db }, connection }, draft) {
  const row = db.prepare('SELECT * FROM originals WHERE id=? AND connection=? AND created>?').get(sha256(draft), connection, Date.now() - cardLife)
  check(row, 'card_expired', 'This card no longer works. Ask for a new one in the chat.')
  return row
}

function forgetBytes({ db, storage }, { id }) {
  rmSync(stagedPath(storage, id), { force: true })
  db.prepare('UPDATE originals SET digest=NULL, size=NULL, version=NULL WHERE id=?').run(id)
}

// The file as the message has it now. Its sender can take it back at any time, and then the copy for the card goes too.
async function current(provider, row) {
  try {
    return provider.attachment(place(row), { size: Infinity })
  } catch (error) {
    if (!(error instanceof Problem)) throw error
    await change(provider, () => forgetBytes(provider, row))
    throw new Problem('file_gone', 'This file is no longer in the message. It was unsent or replaced.')
  }
}

export async function openOriginal({ provider, people, connection }, { message, part }) {
  const { chat, target } = provider.locate(message)
  const file = provider.attachment({ chat, target, part }, { size: Infinity })
  const { sender, files } = provider.message({ chat, target })
  const draft = randomBytes(24).toString('base64url')
  await change(provider, () => {
    for (const old of provider.db.prepare('SELECT id FROM originals WHERE connection=? ORDER BY created DESC, rowid DESC LIMIT -1 OFFSET ?').all(connection, openCards - 1)) {
      forgetBytes(provider, old)
      provider.db.prepare('DELETE FROM originals WHERE id=?').run(old.id)
    }
    provider.db.prepare('INSERT INTO originals (id,connection,chat,message,part,created,touched) VALUES (?,?,?,?,?,?,?)')
      .run(sha256(draft), connection, chat, target, file.part, Date.now(), Date.now())
  })
  const original = livePhoto(files, file.part) ? 'the still image of this Live Photo without its video' : 'the original'
  const next = file.size > most
    ? `This file is too large to save from the card. The limit is ${most / 1024 ** 2} MiB.`
    : `The owner can save ${original} only if this app supports downloads from cards.`
  return { name: nameFor(file), size: file.size, from: people.name(sender),
    next: `${next} Do not offer a link or a path instead.`, card: { draft } }
}

export async function describeOriginal({ provider, people, connection }, { draft }) {
  const row = find({ provider, connection }, draft)
  const file = await current(provider, row)
  const { sender, time, files } = provider.message({ chat: row.chat, target: row.message })
  return { name: nameFor(file), type: typeFor(file), size: file.size, photo: kindOf(file) === 'photo' || undefined,
    live_photo: livePhoto(files, file.part), from: sender === 'me' ? undefined : people.name(sender), time: isoSeconds(time),
    version: version(file), most, part_size: partSize }
}

function isStaged(provider, row, file) {
  return row.digest && row.version === version(file) && statSync(stagedPath(provider.storage, row.id), { throwIfNoEntry: false })?.size === row.size
}

// The file can be replaced during the download, and another record of it can be found. Then the download starts again.
async function stage(provider, row) {
  for (;;) {
    const before = version(await current(provider, row))
    await provider.withAttachment(place(row), { size: most }, async temp => {
      const bytes = readFileSync(temp)
      if (version(await current(provider, row)) !== before) return
      chmodSync(temp, 0o600)
      await change(provider, () => {
        const { changes } = provider.db.prepare('UPDATE originals SET digest=?, size=?, version=?, touched=? WHERE id=?').run(sha256(bytes), bytes.length, before, Date.now(), row.id)
        if (!changes) return
        copyFileSync(temp, stagedPath(provider.storage, row.id))
        for (const old of provider.db.prepare('SELECT id FROM originals WHERE digest IS NOT NULL ORDER BY touched DESC, rowid DESC LIMIT -1 OFFSET ?').all(stagedFiles)) forgetBytes(provider, old)
      })
    })
    if (version(await current(provider, row)) === before) return
  }
}

// A slow download goes on while the card asks again. A failed one is reported once, and the next request tries again.
async function waitForBytes(provider, row) {
  let work = downloading.get(row.id)
  if (!work) {
    work = stage(provider, row)
    downloading.set(row.id, work)
    const forget = () => { if (downloading.get(row.id) === work) downloading.delete(row.id) }
    work.then(forget, () => setTimeout(forget, 60000).unref())
  }
  let timer
  const late = new Promise(resolve => { timer = setTimeout(resolve, answerWithin, true) })
  try {
    return !await Promise.race([work, late])
  } catch (error) {
    downloading.delete(row.id)
    await current(provider, row)
    throw error
  } finally {
    clearTimeout(timer)
  }
}

function readPart(path, offset, length) {
  const bytes = Buffer.alloc(length)
  const file = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    return bytes.subarray(0, readSync(file, bytes, 0, length, offset))
  } finally {
    closeSync(file)
  }
}

export async function readOriginal(context, { draft, preview, offset, length, digest, version: shown }) {
  const { provider } = context
  // The message can change during every wait, so this comes again after each one. The first answer must be for the file that the card shows,
  // and the later ones for the same bytes.
  const look = async () => {
    const row = find(context, draft)
    const file = await current(provider, row)
    check(!(file.size > most), 'too_large', `The limit is ${most / 1024 ** 2} MiB.`)
    const staged = isStaged(provider, row, file)
    check(digest ? !staged || digest === row.digest : shown === version(file), 'file_changed', 'This file changed in the message. Look at it again before you save it.')
    return { row, file, staged }
  }
  const { id, touched } = find(context, draft)
  if (touched < Date.now() - 60000) await change(provider, () => provider.db.prepare('UPDATE originals SET touched=? WHERE id=?').run(Date.now(), id))
  let seen = await look()
  if (!seen.staged && await waitForBytes(provider, seen.row)) seen = await look()
  const { row, file, staged } = seen
  if (!staged) return { state: 'downloading' }
  const path = stagedPath(provider.storage, id)
  if (preview) {
    check(kindOf(file) === 'photo', 'not_a_photo', 'Only a photo has a preview.')
    const image = await shrink(path)
    await look()
    return { card: { image } }
  }
  return { digest: row.digest, size: row.size, offset, card: { data: readPart(path, offset, length).toString('base64') } }
}

// The copy for a card goes after half an hour without use, or as soon as the message no longer has the file or the app is removed.
export async function sweepOriginals(provider) {
  const { db } = provider
  initialize(db)
  const find = db.prepare('SELECT o.*, o.connection IN (SELECT secret FROM remote_access) connected FROM originals o WHERE id=?')
  const plan = id => {
    const row = find.get(id)
    if (!row) return {}
    const staged = !downloading.has(id) && (row.digest || existsSync(stagedPath(provider.storage, id)))
    return { row, staged, ended: !row.connected || row.created < Date.now() - cardLife, idle: staged && row.touched < Date.now() - bytesLife }
  }
  for (const { id } of db.prepare('SELECT id FROM originals').all()) {
    const { row, staged, ended, idle } = plan(id)
    if (!ended && !idle) {
      if (staged) await current(provider, row).catch(() => {})
      continue
    }
    await change(provider, () => {
      const { ended, idle } = plan(id)
      if (ended || idle) forgetBytes(provider, { id })
      if (ended) db.prepare('DELETE FROM originals WHERE id=?').run(id)
    })
  }
}

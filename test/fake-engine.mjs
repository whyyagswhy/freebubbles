#!/usr/bin/env node
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { appendFileSync, existsSync, readFileSync, renameSync, statSync, writeFileSync, writeSync } from 'node:fs'
import { createConnection, createServer } from 'node:net'
import { isAbsolute, join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

const handles = ['mailto:me@example.invalid']
if (process.env.FAKE_PHONE) handles.push(...process.env.FAKE_PHONE.split(','))
const relays = () => handles.filter(handle => handle.startsWith('tel:') && process.env.FAKE_FAILURE !== 'no_sms_phone' && handle !== process.env.FAKE_MISSING)
// Without this option, and without a UTF-8 locale, Java writes a question mark for every other character.
const utf8 = process.argv.includes('-Dstdout.encoding=UTF-8')
const [statePath, , channel = 1] = process.argv.slice(process.argv.indexOf('DaemonKt') + 1)
function write(fd, data) {
  for (let bytes = Buffer.from(data); bytes.length;) bytes = bytes.subarray(writeSync(Number(fd), bytes))
}
// The native part of the engine prints to descriptor 1 whenever it wants, also what looks like one of our frames.
let noisy = false
function stray(id) {
  if (!noisy) return
  const forged = [{ ...message, id: 'forged' }, { id, error: 'send_failed' }, { id, result: { message: 'forged', confirmed: true, size: 1 } }]
  write(1, ['555' + 'ab'.repeat(77), 'c0'.repeat(20), ...forged.map(frame => JSON.stringify(frame)), 'half a line'].join('\n'))
}
function emit(frame) {
  const line = Buffer.from((utf8 ? JSON.stringify(frame) : JSON.stringify(frame).replace(/[^\0-\x7f]/gu, '?')) + '\n')
  const middle = line.length >> 1
  stray(frame.id)
  write(channel, line.subarray(0, middle))
  stray(frame.id)
  write(channel, line.subarray(middle))
  stray(frame.id)
}
// The engine ends, but a process that it started still holds the channel.
function endWithHelper() {
  spawn('sleep', ['20'], { stdio: ['ignore', 'ignore', 'ignore', Number(channel)], detached: true }).unref()
  process.exit(134)
}
async function* requestLines() {
  let rest = ''
  for await (const chunk of process.stdin.setEncoding('utf8')) {
    const lines = (rest + chunk).split('\n')
    rest = lines.pop()
    yield* lines
  }
}
const message = {
  event: 'message', id: 'first', sender: 'mailto:friend@example.invalid',
  members: ['mailto:friend@example.invalid'], service: 'imessage', isGroup: false, own: handles[0],
  parts: [{ type: 'text', idx: 0, text: 'Test 100%' }], time: '2026-01-01T00:00:00Z'
}
const { FAKE_EVENTS, FAKE_JOURNAL, FAKE_REQUESTS } = process.env
const state = FAKE_JOURNAL && existsSync(FAKE_JOURNAL) ? JSON.parse(readFileSync(FAKE_JOURNAL, 'utf8'))
  : { delivered: {}, pending: [], acked: [] }

function save() {
  if (!FAKE_JOURNAL) return
  const temp = `${FAKE_JOURNAL}.${process.pid}`
  writeFileSync(temp, JSON.stringify(state))
  renameSync(temp, FAKE_JOURNAL)
}

function deliver(frames) {
  for (const [slot, frame] of frames) {
    if (FAKE_JOURNAL && Object.hasOwn(state.delivered, slot)) continue
    const ack = crypto.randomUUID()
    const event = { ...frame, ack }
    if (FAKE_JOURNAL) {
      state.delivered[slot] = ack
      state.pending.push(event)
      save()
    }
    emit(event)
  }
}

function startupFrames() {
  const frames = [['first', message]]
  if (process.env.FAKE_GROUP) {
    const group = { ...message, id: 'second', conversation: 'group-A', members: [message.sender, 'tel:+15550100001'] }
    frames.push(['group-0', group], ['group-1', { ...group, id: 'third', members: [...group.members, 'tel:+15550100002'] }],
      ['group-2', { ...group, id: 'fourth', conversation: 'group-B' }])
  }
  if (process.env.FAKE_MIXED_GROUPS) {
    const group = { ...message, members: [...message.members, 'mailto:other@example.invalid'] }
    frames.push(['mixed-0', { ...group, id: 'second' }], ['mixed-1', { ...group, id: 'live', conversation: 'TEAM' }],
      ['mixed-2', { ...group, id: 'unrelated', conversation: 'another' }])
  }
  if (FAKE_EVENTS) frames.push(...JSON.parse(readFileSync(FAKE_EVENTS, 'utf8')).map((frame, i) => [`script-${i}`, frame]))
  return frames
}

// The real engine always holds a connection to port 5223, except while FAKE_LINK_DOWN exists. Every address in 127.0.0.0/8 is local on Linux.
if (process.platform === 'linux') {
  const host = ['127', ...crypto.getRandomValues(new Uint8Array(3)).map(n => n % 253 + 1)].join('.')
  const apple = createServer(socket => socket.unref().on('error', () => {}).resume()).on('error', () => {}).listen(5223, host).unref()
  let link
  const follow = () => {
    const down = process.env.FAKE_LINK_DOWN && existsSync(process.env.FAKE_LINK_DOWN)
    if (down) link = void link?.destroy()
    else link ??= createConnection(5223, host).on('error', () => {}).unref()
  }
  apple.once('listening', follow)
  if (process.env.FAKE_LINK_DOWN) setInterval(follow, 50).unref()
}

const uploads = new Map()
let joined = false

// Holds a request until the test lets it go on. Meanwhile the test can deliver events.
async function passGate(gate) {
  if (!gate) return
  // The file exists for a moment before its content does.
  const answer = () => existsSync(gate) && readFileSync(gate, 'utf8')
  const deadline = performance.now() + 10000
  while (!answer() && performance.now() < deadline) await sleep(10)
  if (!answer() || answer() === 'exit') process.exit(1)
}

const icloud = () => JSON.parse(readFileSync(process.env.FAKE_ICLOUD, 'utf8'))
for await (const line of requestLines()) {
  const { id, ...request } = JSON.parse(line)
  const { method, event, token } = request
  if (FAKE_REQUESTS) appendFileSync(FAKE_REQUESTS, JSON.stringify(request) + '\n')
  if (method === 'history-chats') await passGate(process.env.FAKE_HISTORY_GATE)
  if (method === 'ack') {
    const index = state.pending.findIndex(frame => frame.ack === event)
    if (index !== -1) {
      state.pending.splice(index, 1)
      state.acked.push(event)
      save()
    }
    continue
  }
  const { files, index, device, passcode } = request
  noisy = Boolean(process.env.FAKE_STRAY?.split(',').includes(method))
  if (noisy) write(1, 'd1'.repeat(500000) + '\n')
  if (process.env.FAKE_LOG) appendFileSync(process.env.FAKE_LOG, `${method} ${token ?? ''}\n`)
  if (process.env.FAKE_FAILURE === 'malformed') {
    write(channel, 'unexpected private diagnostic\n')
    break
  }
  if (method.startsWith('enroll') && process.env.FAKE_ENROLL_STEPS) {
    const [step, ...rest] = JSON.parse(readFileSync(process.env.FAKE_ENROLL_STEPS, 'utf8'))
    writeFileSync(process.env.FAKE_ENROLL_STEPS, JSON.stringify(rest))
    if (step === 'done') writeFileSync(join(statePath, 'account.plist'), '', { mode: 0o600 })
    emit({ id, result: { state: step, ...(step === 'done' && { keychain: process.env.FAKE_KEYCHAIN ?? 'joined' }) } })
  } else if (method === 'enroll' && process.env.FAKE_ENROLL) {
    if (process.env.FAKE_ENROLL === 'done') deliver([['during-setup', { ...message, id: 'during-setup' }]])
    emit({ id, result: { state: process.env.FAKE_ENROLL, keychain: process.env.FAKE_KEYCHAIN,
      keychain_reason: process.env.FAKE_KEYCHAIN_REASON, keychain_via: process.env.FAKE_KEYCHAIN_REASON && 'circle' } })
  } else if (method === 'status') {
    if (process.env.FAKE_FAILURE === 'not_signed_in') {
      emit({ error: 'not_signed_in' })
      break
    }
    const { FAKE_PROBLEM } = process.env
    if (FAKE_PROBLEM && existsSync(FAKE_PROBLEM)) {
      const problem = readFileSync(FAKE_PROBLEM, 'utf8')
      emit({ id, result: problem === 'signed_out' ? { connected: true, handles, problem } : { connected: false, handles: [], problem } })
      continue
    }
    for (const frame of state.pending) emit(frame)
    deliver(startupFrames())
    emit({ id, result: { connected: true, handles } })
  } else if (method === 'handles') {
    emit({ id, result: { handles } })
  } else if (method === 'contacts-sync') {
    // The list is read before the gate, like an answer that is already on its way.
    const contacts = process.env.FAKE_CONTACTS ? JSON.parse(readFileSync(process.env.FAKE_CONTACTS, 'utf8')) : process.env.FAKE_EMPTY ? [] : [
      { handle: message.sender, name: 'A Friend' },
      { handle: 'mailto:other@example.invalid', name: 'Other' }
    ]
    await passGate(process.env.FAKE_CONTACTS_GATE)
    emit({ id, ...(contacts.error ? contacts : { result: { contacts } }) })
  } else if (method === 'history-chats') {
    if (['history_locked', 'history_empty'].includes(process.env.FAKE_FAILURE)) {
      emit({ id, error: process.env.FAKE_FAILURE })
    } else {
      const items = process.env.FAKE_ICLOUD ? icloud().chats : process.env.FAKE_EMPTY ? [] : [
        { id: message.sender, keys: ['direct'], members: message.members },
        { id: 'group:team', keys: ['team', 'chat42'], members: [...message.members, 'mailto:other@example.invalid'] }
      ]
      emit({ id, result: { items, next: null } })
    }
  } else if (method === 'history-messages' && process.env.FAKE_ICLOUD) {
    const { messages, page_size = Infinity, fail_at, exit_at } = icloud()
    if (token && token === exit_at) process.exit(1)
    if (!messages || (token && (token === fail_at || process.env.FAKE_FAILURE === 'history_failed'))) emit({ id, error: 'history_failed' })
    else {
      const start = Number(token ?? 0)
      const end = start + page_size
      emit({ id, result: { items: messages.slice(start, end),
        next: end < messages.length ? String(end) : null, token: String(messages.length) } })
    }
  } else if (method === 'history-messages' && process.env.FAKE_FULL) {
    const base = { chat: 'chat42', sender: message.sender, time: '2025-02-01T00:00:00Z', service: 'imessage' }
    emit({ id, result: { items: [
      { ...base, kind: 'message', id: 'photo', text: 'look', files: [{ id: 'at_0_photo', part: 0 }, 'at_1_photo'] },
      { ...base, kind: 'reaction', id: 'liked', reaction: 'like', reply_to: 'photo', part: 1, time: '2025-02-01T00:01:00Z' },
      { ...base, kind: 'event', id: 'renamed', event: 'rename_message', data: { name: 'Trip' } },
      { ...base, kind: 'message', id: 'text', chat: '+15550100001', direct: 'tel:+15550100001',
        sender: 'tel:+15550100001', service: 'sms', text: 'via sms', time: '2024-06-01T00:00:00Z' },
      { ...base, kind: 'unknown', id: 'ignored' }
    ], next: null } })
  } else if (method === 'history-attachments') {
    const items = process.env.FAKE_ICLOUD ? icloud().files ?? [] : !process.env.FAKE_FULL ? [] : [
      { record: 'record-1', id: 'at_0_photo', name: 'IMG_1.jpeg', mime: 'image/jpeg', uti: 'public.jpeg', size: 5 },
      { record: 'record-2', id: 'at_1_photo', name: 'clip.mov', mime: 'video/quicktime', size: 9 }
    ]
    emit({ id, result: { items, next: null } })
  } else if (method === 'history-download') {
    const [[record, path]] = Object.entries(files)
    if (record === process.env.FAKE_DEADLY) {
      if (process.env.FAKE_HELPER) endWithHelper()
      process.exit(134)
    }
    const { downloads } = process.env.FAKE_ICLOUD ? icloud() : {}
    if (record === process.env.FAKE_MISSING) emit({ id, error: 'download_failed', reason: process.env.FAKE_REASON ?? 'no_record' })
    else if (downloads && !downloads[record]?.bytes) emit({ id, error: 'download_failed', reason: downloads[record]?.reason ?? 'no_asset' })
    else {
      writeFileSync(path, downloads ? Buffer.from(downloads[record].bytes, 'base64') : process.env.FAKE_HISTORY_BYTES ?? 'bytes', { mode: 0o644 })
      // The file is there, but the answer never comes, so a test can end the import at this point.
      if (downloads?.[record].silent) continue
      emit({ id, result: { downloaded: 1 } })
    }
  } else if (method === 'keychain-status') {
    if (process.env.FAKE_KEYCHAIN === 'failed') emit({ id, error: 'keychain_failed', reason: 'exception:IOException' })
    else emit({ id, result: { available: process.env.FAKE_KEYCHAIN !== 'unavailable', joined: joined || process.env.FAKE_KEYCHAIN === 'joined',
      reason: process.env.FAKE_KEYCHAIN_REASON } })
  } else if (method === 'sms-status') {
    emit({ id, result: { numbers: relays().filter(number => !request.number || number === request.number) } })
  } else if (method === 'clique-bottles') {
    const devices = process.env.FAKE_EMPTY ? [] : [
      { index: 0, name: 'Test\u001b[31m iPhone', model: 'iPhone', digits: 6 },
      { index: 1, name: 'Test Mac', model: 'Mac', digits: 0 }
    ]
    emit({ id, result: { devices } })
  } else if (method === 'clique-join') {
    if (device !== ['Test\u001b[31m iPhone', 'Test Mac'][index]) emit({ id, error: 'devices_changed' })
    else if (index === 0 && passcode === '246810') {
      joined = true
      emit({ id, result: { state: 'joined' } })
    }
    else emit({ id, error: process.env.FAKE_FAILURE ?? 'wrong_passcode', reason: process.env.FAKE_REASON })
  } else if (method === 'history-messages') {
    const row = { id: 'second', chat: 'chat42', sender: 'me', time: '2025-01-02T00:00:00Z', text: message.id }
    if (process.env.FAKE_EMPTY) emit({ id, result: { items: [], next: null } })
    else if (!token) emit({ id, result: { items: [row, { ...row, id: 'first', chat: 'direct' }], next: 'page2' } })
    else if (process.env.FAKE_FAILURE === 'history_failed') emit({ id, error: 'history_failed' })
    else if (token === 'page2') emit({ id, result: { items: [
      row, { ...row, id: 'older', chat: 'team', sender: message.sender, time: '2025-01-01T00:00:00Z' }
    ], next: null } })
    else emit({ id, error: 'invalid_request' })
  } else if (method === 'upload') {
    await passGate(process.env.FAKE_UPLOAD_GATE)
    const { path, name, mime, uti } = request
    if (process.env.FAKE_FAILURE === 'upload_failed' || name === process.env.FAKE_MISSING) {
      emit({ id, error: 'upload_failed' })
      continue
    }
    if (!isAbsolute(path) || !existsSync(path) || ![name, mime, uti].every(value => typeof value === 'string')) {
      emit({ id, error: 'invalid_request' })
      continue
    }
    const bytes = readFileSync(path)
    if (FAKE_REQUESTS) appendFileSync(FAKE_REQUESTS, JSON.stringify({
      method: 'upload-bytes', sha256: createHash('sha256').update(bytes).digest('hex'), mode: statSync(path).mode & 0o777 }) + '\n')
    const token = crypto.randomUUID()
    uploads.set(token, { name, mime, uti, size: bytes.length })
    emit({ id, result: { upload: token, size: bytes.length } })
  } else if (method === 'release-uploads') {
    emit({ id, result: { released: request.uploads.filter(token => uploads.delete(token)).length } })
  } else if (method === 'download') {
    const { source, path, limit } = request
    if (process.env.FAKE_FAILURE === 'download_failed' || (source?.mmcs && source.mmcs[0].object === process.env.FAKE_MISSING)) {
      emit({ id, error: 'download_failed' })
      continue
    }
    if (!isAbsolute(path) || existsSync(path) || !(limit > 0) || !source) {
      emit({ id, error: 'invalid_request' })
      continue
    }
    const variants = source.mmcs ? [...source.mmcs].sort((a, b) => b.size - a.size) : null
    const bytes = source.inline !== undefined ? Buffer.from(source.inline, 'base64')
      : Buffer.alloc(process.env.FAKE_BYTES ? Number(process.env.FAKE_BYTES) : variants[0].size, variants[0].object)
    if (bytes.length > limit) {
      emit({ id, error: 'too_large' })
      continue
    }
    writeFileSync(path, bytes)
    emit({ id, result: { size: bytes.length } })
  } else if (method === 'push') {
    await passGate(process.env.FAKE_PUSH_GATE)
    const { kind, participants, service = 'imessage', reply_to, reply_part, effect, subject, sender, group_name, group_id } = request
    const sent = request.parts
    const sms = service === 'sms'
    const known = part => part?.type === 'text' || part?.type === 'mention' ||
      (part?.type === 'attachment' && typeof part.upload === 'string' && uploads.has(part.upload))
    const valid = Array.isArray(participants) && participants.length && participants.every(handle => /^(tel|mailto):/.test(handle)) && (
      kind === 'message' ? (service === 'imessage' || sms) && Array.isArray(sent) && sent.length && sent.every(known) &&
        sent.some(part => part.type === 'attachment' || part.text?.trim()) &&
        (!sms || (participants.every(handle => handle.startsWith('tel:')) && sent.every(part => part.type !== 'mention') &&
          sender?.startsWith('tel:') &&
          !group_name && !group_id && !reply_to)) :
      kind === 'react' ? typeof request.target === 'string' && request.target &&
        ['heart', 'like', 'dislike', 'laugh', 'emphasize', 'question', 'emoji'].includes(request.reaction) &&
        (request.reaction === 'emoji') === Boolean(request.emoji) && typeof request.text === 'string' &&
        Number.isInteger(request.part) && typeof request.enable === 'boolean' :
      kind === 'read' ? typeof request.target === 'string' && request.target :
      kind === 'typing' && typeof request.typing === 'boolean')
    if (!valid) {
      emit({ id, error: 'invalid_request' })
      continue
    }
    if (sms && !relays().includes(sender)) {
      emit({ id, error: 'no_sms_phone' })
      continue
    }
    if (kind === 'read' || kind === 'typing') {
      emit({ id, result: { message: kind === 'read' ? request.target : crypto.randomUUID(), sent: true } })
      continue
    }
    const parts = sent?.map(({ upload, ...part }) => {
      if (!upload) return part
      const { name, mime, uti, size } = uploads.get(upload)
      uploads.delete(upload)
      return { ...part, name, mime, uti, size, source: { mmcs: [{
        signature: 'c2ln', object: `sent-${name}`, url: `https://files.example.invalid/${name}`, key: 'a2V5', size }] } }
    })
    const uuid = request.uuid ?? crypto.randomUUID()
    emit({ event: 'send_confirm', uuid: crypto.randomUUID(), ok: true })
    const ok = process.env.FAKE_FAILURE !== 'send_failed'
    const confirm = { event: 'send_confirm', uuid, ok, ack: crypto.randomUUID() }
    if (FAKE_JOURNAL) {
      state.pending.push(confirm)
      save()
    }
    if (process.env.FAKE_FAILURE === 'dies_mid_send') process.exit(1)
    emit(confirm)
    if (!ok) {
      emit({ id, error: 'send_failed' })
      continue
    }
    const group = participants.length > 1 || Boolean(group_name || group_id)
    const conversation = group && !sms ? group_id ?? crypto.randomUUID() : undefined
    const echo = kind === 'message' ? { parts, service, reply_to, reply_part, effect, subject } : {
      event: 'react', target: request.target, part: request.part, reaction: request.reaction,
      emoji: request.emoji, enable: request.enable
    }
    emit({ ...message, ...echo, id: uuid, sender: 'me', members: [...participants].sort(), isGroup: group,
      title: group_name, conversation, ...(sms && { sms: { is_phone: false, using_number: sender } }) })
    if (!sms) {
      emit({ id, result: { message: uuid, confirmed: true } })
      if (process.env.FAKE_FAILURE === 'dies_after_send') endWithHelper()
      continue
    }
    const outcome = process.env.FAKE_SMS ?? 'sent'
    if (outcome !== 'pending') {
      emit({ event: 'sms_confirm_sent', ok: outcome === 'sent', id: crypto.randomUUID(), ack: crypto.randomUUID(),
        sender: handles[0], members: [...participants].sort(), target: uuid, isGroup: group, title: group_name, conversation,
        time: '2026-01-01T00:00:05Z' })
    }
    emit({ id, result: { message: uuid, confirmed: true, sms: outcome } })
  } else {
    emit({ id, error: 'invalid_request' })
  }
}

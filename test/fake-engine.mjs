#!/usr/bin/env node
import { createHash } from 'node:crypto'
import { appendFileSync, existsSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import { createInterface } from 'node:readline'

const handles = ['mailto:me@example.invalid']
const emit = frame => console.log(JSON.stringify(frame))
const message = {
  event: 'message', id: 'first', sender: 'mailto:friend@example.invalid',
  members: ['mailto:friend@example.invalid'], service: 'imessage', isGroup: false,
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

const uploads = new Map()

for await (const line of createInterface({ input: process.stdin })) {
  const { id, ...request } = JSON.parse(line)
  const { method, event, token } = request
  if (FAKE_REQUESTS) appendFileSync(FAKE_REQUESTS, JSON.stringify(request) + '\n')
  if (method === 'ack') {
    const index = state.pending.findIndex(frame => frame.ack === event)
    if (index !== -1) {
      state.pending.splice(index, 1)
      state.acked.push(event)
      save()
    }
    continue
  }
  if (process.env.FAKE_FAILURE === 'malformed') {
    console.log('unexpected private diagnostic')
    break
  }
  if (method === 'enroll' && process.env.FAKE_ENROLL) {
    if (process.env.FAKE_ENROLL === 'done') deliver([['during-setup', { ...message, id: 'during-setup' }]])
    emit({ id, result: { state: process.env.FAKE_ENROLL } })
  } else if (method === 'status') {
    if (process.env.FAKE_FAILURE === 'not_signed_in') {
      emit({ error: 'not_signed_in' })
      break
    }
    for (const frame of state.pending) emit(frame)
    deliver(startupFrames())
    emit({ id, result: { connected: true, handles } })
  } else if (method === 'handles') {
    emit({ id, result: { handles } })
  } else if (method === 'contacts-sync') {
    const contacts = process.env.FAKE_EMPTY ? [] : [
      { handle: message.sender, name: 'A Friend' },
      { handle: 'mailto:other@example.invalid', name: 'Other' }
    ]
    emit({ id, result: { contacts } })
  } else if (method === 'history-chats') {
    if (process.env.FAKE_FAILURE === 'history_locked') {
      emit({ id, error: 'history_locked' })
    } else {
      const items = process.env.FAKE_EMPTY ? [] : [
        { id: message.sender, keys: ['direct'], members: message.members },
        { id: 'group:team', keys: ['team', 'chat42'], members: [...message.members, 'mailto:other@example.invalid'] }
      ]
      emit({ id, result: { items, next: null } })
    }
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
    const { path, name, mime, uti } = request
    if (process.env.FAKE_FAILURE === 'upload_failed') {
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
  } else if (method === 'download') {
    const { source, path, limit } = request
    if (process.env.FAKE_FAILURE === 'download_failed') {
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
    const { kind, participants, service = 'imessage', reply_to, reply_part, effect, subject } = request
    const sent = request.parts
    const known = part => part?.type === 'text' || part?.type === 'mention' ||
      (part?.type === 'attachment' && typeof part.upload === 'string' && uploads.has(part.upload))
    if (kind !== 'message' || service !== 'imessage' || !Array.isArray(participants) || !participants.length ||
        !Array.isArray(sent) || !sent.length || !sent.every(known) ||
        !sent.some(part => part.type === 'attachment' || part.text?.trim())) {
      emit({ id, error: 'invalid_request' })
      continue
    }
    const parts = sent.map(({ upload, ...part }) => {
      if (!upload) return part
      const { name, mime, uti, size } = uploads.get(upload)
      uploads.delete(upload)
      return { ...part, name, mime, uti, size, source: { mmcs: [{
        signature: 'c2ln', object: `sent-${name}`, url: `https://files.example.invalid/${name}`, key: 'a2V5', size }] } }
    })
    const uuid = crypto.randomUUID()
    emit({ event: 'send_confirm', uuid: crypto.randomUUID(), ok: true })
    if (process.env.FAKE_FAILURE === 'send_failed') {
      emit({ event: 'send_confirm', uuid, ok: false })
      emit({ id, error: 'send_failed' })
    } else {
      emit({ event: 'send_confirm', uuid, ok: true })
      emit({ ...message, id: uuid, sender: 'me', members: [participants[0]], parts, service,
        reply_to, reply_part, effect, subject })
      emit({ id, result: { message: uuid, confirmed: true } })
    }
  } else {
    emit({ id, error: 'invalid_request' })
  }
}

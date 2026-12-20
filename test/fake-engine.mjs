#!/usr/bin/env node
import { createInterface } from 'node:readline'

const handles = ['mailto:me@example.invalid']
const emit = frame => console.log(JSON.stringify(frame))
const message = {
  event: 'message', id: 'first', sender: 'mailto:friend@example.invalid',
  members: ['mailto:friend@example.invalid'], text: 'Test 100%', time: '2026-01-01T00:00:00Z'
}
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, address, text, token } = JSON.parse(line)
  if (process.env.FAKE_FAILURE === 'malformed') {
    console.log('unexpected private diagnostic')
    break
  }
  if (method === 'enroll' && process.env.FAKE_ENROLL) {
    if (process.env.FAKE_ENROLL === 'done') emit({ ...message, id: 'during-setup' })
    emit({ id, result: { state: process.env.FAKE_ENROLL } })
  } else if (method === 'status') {
    if (process.env.FAKE_FAILURE === 'not_signed_in') {
      emit({ error: 'not_signed_in' })
      break
    }
    emit(message)
    if (process.env.FAKE_GROUP) {
      const group = { ...message, id: 'second', conversation: 'group-A', members: [message.sender, 'tel:+15550100001'] }
      emit(group)
      emit({ ...group, id: 'third', members: [...group.members, 'tel:+15550100002'] })
      emit({ ...group, id: 'fourth', conversation: 'group-B' })
    }
    if (process.env.FAKE_MIXED_GROUPS) {
      const group = { ...message, members: [...message.members, 'mailto:other@example.invalid'] }
      emit({ ...group, id: 'second' })
      emit({ ...group, id: 'live', conversation: 'TEAM' })
      emit({ ...group, id: 'unrelated', conversation: 'another' })
    }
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
  } else if (method === 'send') {
    const uuid = crypto.randomUUID()
    emit({ event: 'send_confirm', uuid: crypto.randomUUID(), ok: true })
    if (process.env.FAKE_FAILURE === 'send_failed') {
      emit({ event: 'send_confirm', uuid, ok: false })
      emit({ id, error: 'send_failed' })
    } else {
      emit({ event: 'send_confirm', uuid, ok: true })
      emit({ ...message, id: uuid, sender: 'me', members: [address], text })
      emit({ id, result: { message: uuid, confirmed: true } })
    }
  } else {
    emit({ id, error: 'invalid_request' })
  }
}

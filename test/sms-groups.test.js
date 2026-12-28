import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import test from 'node:test'
import { append } from '../src/data.js'
import { formatOutput } from '../src/output.js'
import { People } from '../src/people.js'
import { openProvider } from '../src/provider.js'
import { act } from '../src/send.js'
import { cli, connect, isolate, liveFixture, stored, storedEvents } from './support.js'

const me = 'mailto:me@example.invalid'
const friend = 'mailto:friend@example.invalid'
const neighbor = 'tel:+15550100001'
const guest = 'tel:+15550100002'
const phone = 'tel:+15550100009'
const gid = '0a1b2c3d-0000-4000-8000-000000000001'
const text = body => ({ type: 'text', idx: 0, text: body })
const at = n => new Date(Date.UTC(2026, 0, 2, 0, 0, n)).toISOString()
const history = (id, n, data) => ({
  event: 'message', id, sender: friend, members: [friend, neighbor], isGroup: true, service: 'imessage',
  parts: [text('Earlier')], time: at(n), ...data
})
const setup = () => cli('setup', '--no-contacts', '--no-history')
const requests = () => readFileSync(process.env.FAKE_REQUESTS, 'utf8').trim().split('\n').map(line => JSON.parse(line))
const pushes = () => requests().filter(request => request.method === 'push').map(({ uuid, ...request }) => request)
const acks = () => requests().filter(request => request.method === 'ack')

async function live(t, frames = [], sms) {
  const home = liveFixture(t)
  process.env.FAKE_PHONE = phone
  process.env.FAKE_EVENTS = join(home, 'events.json')
  process.env.FAKE_JOURNAL = join(home, 'journal.json')
  process.env.FAKE_REQUESTS = join(home, 'requests.ndjson')
  if (sms) process.env.FAKE_SMS = sms
  writeFileSync(process.env.FAKE_EVENTS, JSON.stringify(frames))
  assert.ok(setup().connected)
  const provider = openProvider('live')
  t.after(() => { provider.engine.close(); provider.db.close() })
  await provider.connect()
  return provider
}

const send = async (provider, kind, params) => provider.decide(
  provider.propose(kind, { request_id: `req-${Math.random().toString(36).slice(2)}`, ...params }), true)
const detail = (chat, id) => {
  const row = stored(id)
  assert.equal(row.chat, chat)
  return row
}

test('an SMS to one number is relayed to the iPhone and the true outcome is recorded', async t => {
  const provider = await live(t)
  const item = provider.propose('direct', { address: neighbor, text: 'Plain SMS', service: 'sms', request_id: 'sms-direct' })
  assert.equal(item.action.service, 'sms')
  const accepted = await provider.decide(item, true)
  assert.equal(accepted.state, 'accepted')
  assert.deepEqual(accepted.result, { message: accepted.result.message, chat: neighbor, confirmed: true, sms: 'sent' })
  assert.deepEqual(pushes(), [{
    method: 'push', kind: 'message', participants: [neighbor], sender: phone, parts: [text('Plain SMS')], service: 'sms'
  }])
  const row = detail(neighbor, accepted.result.message)
  assert.equal(row.service, 'sms')
  assert.equal(row.sender, 'me')
  assert.deepEqual(row.sms, { is_phone: false, using_number: phone, sent: true })
  assert.deepEqual(row.events.map(({ kind, data }) => [kind, data]), [['sms_confirm_sent', { ok: true }]])
  const shown = cli('message', accepted.result.message)
  assert.deepEqual([shown.chat, shown.from, shown.service], [neighbor, 'me', 'sms'])
  assert.equal(provider.listChats({ limit: 20, offset: 0 }).chats.find(chat => chat.id === neighbor).last.service, 'sms')
  assert.equal(acks().length, 3)
})

test('a failed relay is reported as failed and stays visible on the message', async t => {
  const provider = await live(t, [], 'failed')
  const accepted = await send(provider, 'direct', { address: neighbor, text: 'Will fail', service: 'sms' })
  assert.equal(accepted.state, 'failed')
  assert.equal(accepted.result.sms, 'failed')
  assert.equal(detail(neighbor, accepted.result.message).sms.sent, false)
})

test('a relay confirmation that arrives late attaches to the recent unconfirmed SMS', async t => {
  const provider = await live(t, [], 'pending')
  const accepted = await send(provider, 'direct', { address: neighbor, text: 'Slow carrier', service: 'sms' })
  assert.equal(accepted.state, 'accepted')
  assert.equal(accepted.result.sms, 'pending')
  const { message } = accepted.result
  assert.equal(detail(neighbor, message).sms.sent, undefined)
  const shown = cli('request', accepted.id)
  assert.deepEqual([shown.state, shown.sms], ['unconfirmed', 'pending'])
  assert.equal(shown.next, 'It may have been sent. Check get_request with the same request_id and read_chat for the right chat. Absence from the chat does not prove non-delivery. Do not send it again while uncertain. The iPhone has not confirmed this SMS. Check get_status: if sms is not on, pass sms_next to the owner.')
  const late = (id, ok, time) => ({ event: 'sms_confirm_sent', id, ok, sender: me, members: [me], time })
  await provider.receive(late(message, true, '2026-01-01T00:00:30Z'))
  const row = detail(neighbor, message)
  assert.equal(row.sms.sent, true)
  assert.deepEqual(row.events.map(event => event.id), [message])
  assert.equal(cli('request', accepted.id).state, 'sent')
  await provider.receive(late('late-2', false, '2026-03-01T00:00:00Z'))
  assert.equal(detail(neighbor, message).sms.sent, true)
  assert.deepEqual(storedEvents().map(event => [event.id, event.kind, event.target]),
    [[message, 'sms_confirm_sent', message], ['late-2', 'sms_confirm_sent', null]])
})

test('a late iPhone failure marks the matching imported SMS and survives its live echo', async t => {
  const provider = await live(t)
  const message = '0A1B2C3D-0000-4000-8000-000000000002'
  const item = provider.propose('direct', { address: neighbor, text: 'On my way', service: 'sms', request_id: 'late-failure' })
  provider.claim(item, 'unknown', () => ({ message }))
  append(provider.db, { chats: [{ id: neighbor, title: neighbor, members: [neighbor] }], messages: [
    { id: message, chat: neighbor, sender: 'me', time: at(1), service: 'sms', text: 'On my way' }
  ] })
  const answer = { event: 'sms_confirm_sent', target: message, sender: me, members: [neighbor], ok: false, time: at(2) }
  await provider.receive({ ...answer, id: 'unverified', verification_failed: true })
  assert.equal(cli('request', item.id).state, 'unconfirmed')
  assert.equal(cli('message', message).failed, undefined)

  await provider.receive({ ...answer, id: 'verified' })
  assert.equal(cli('request', item.id).state, 'failed')
  assert.equal(cli('message', message).failed, true)
  assert.equal(cli('read', neighbor).messages[0].failed, true)
  await provider.receive(texted(message, 1, { sender: 'me', parts: [text('On my way')], sms: { is_phone: false, using_number: phone } }))
  assert.deepEqual(detail(neighbor, message).sms, { is_phone: false, using_number: phone, sent: false })
  assert.deepEqual(pushes(), [])
})

test('an iPhone result does not block a later import of MMS file details', async t => {
  const provider = await live(t)
  const message = 'outgoing-mms'
  const item = provider.propose('direct', { address: neighbor, text: 'Photo', service: 'sms', request_id: 'late-file' })
  provider.claim(item, 'unknown', () => ({ message }))
  process.env.FAKE_ICLOUD = join(process.env.HOME, 'cloud.json')
  const sync = files => {
    writeFileSync(process.env.FAKE_ICLOUD, JSON.stringify({
      chats: [{ id: neighbor, keys: ['direct'], members: [neighbor] }],
      messages: [{ id: message, chat: 'direct', sender: 'me', service: 'sms', text: 'Photo', time: at(1), files: ['photo'] }],
      files
    }))
    return cli('history', 'import')
  }
  assert.equal(sync([]).imported_messages, 1)
  await provider.receive({ event: 'sms_confirm_sent', id: 'answer', target: message, sender: me, members: [neighbor], ok: false, time: at(2) })
  const file = { name: 'trip.jpeg', mime: 'image/jpeg', size: 5 }
  assert.equal(sync([{ id: 'photo', record: 'record', ...file }]).imported_attachments, 1)
  const shown = cli('message', message)
  assert.deepEqual(shown.files, [{ ...file, part: 0 }])
  assert.equal(shown.failed, true)
})

test('a late relay confirmation skips imported texts and never guesses between two pending ones', async t => {
  const provider = await live(t, [], 'pending')
  const late = (id, time, data) => ({ event: 'sms_confirm_sent', id, ok: true, sender: me, members: [me], time, ...data })
  const first = (await send(provider, 'direct', { address: neighbor, text: 'One', service: 'sms' })).result.message
  provider.db.prepare("INSERT INTO messages (id,chat,sender,time,service,text) VALUES ('imported',?,'me','2026-01-01T00:00:10Z','sms','Old')").run(neighbor)
  await provider.receive(late('unknown', '2026-01-01T00:00:30Z'))
  assert.equal(detail(neighbor, first).sms.sent, undefined)
  await provider.receive(late(first, '2026-01-01T00:00:30Z'))
  assert.equal(detail(neighbor, first).sms.sent, true)
  const pending = []
  for (const text of ['Two', 'Three']) pending.push((await send(provider, 'direct', { address: neighbor, text, service: 'sms' })).result.message)
  await provider.receive(late('late-two', '2026-01-01T00:00:40Z'))
  for (const id of pending) assert.equal(detail(neighbor, id).sms.sent, undefined)
  assert.equal(storedEvents().at(-1).target, null)
  await provider.receive(late(pending[1], '2026-01-01T00:00:45Z', { ok: false, verification_failed: true }))
  assert.equal(detail(neighbor, pending[1]).sms.sent, undefined)
  await provider.receive(late(pending[0], '2026-01-01T00:00:50Z', { ok: false }))
  assert.deepEqual(pending.map(id => detail(neighbor, id).sms.sent), [false, undefined])
  const states = provider.db.prepare("SELECT state FROM proposals WHERE json_extract(result,'$.message')=?")
  assert.deepEqual(pending.map(id => states.get(id).state), ['failed', 'accepted'])
})

test('a new iMessage group sends its name and a group ID that is known before it goes out', async t => {
  const provider = await live(t)
  const accepted = await send(provider, 'groupsend', { members: [`+${guest.slice(5)}`, friend, neighbor], title: 'Picnic', text: 'Hello group' })
  assert.equal(accepted.state, 'accepted')
  assert.deepEqual(pushes(), [{
    method: 'push', kind: 'message', participants: [friend, neighbor, guest].toSorted(), sender: phone,
    parts: [text('Hello group')], group_name: 'Picnic', group_id: accepted.result.chat.slice('group:'.length).toUpperCase()
  }])
  const { chat } = accepted.result
  assert.match(chat, /^group:[0-9a-f-]{36}$/)
  const row = detail(chat, accepted.result.message)
  assert.equal(row.text, 'Hello group')
  assert.equal(row.sender, 'me')
  assert.equal(row.service, 'imessage')
  const summary = cli('chats').chats.find(item => item.chat === chat)
  assert.equal(summary.name, 'Picnic')
  assert.equal(summary.members.length, 3)
  assert.deepEqual(provider.chat(chat).members, [friend, neighbor, guest].toSorted())
})

test('an existing iMessage group keeps its ID and name, and an unnamed one sends no name', async t => {
  const provider = await live(t, [
    history('named', 1, { conversation: gid.toUpperCase(), title: 'Team' }),
    history('plain', 2, { conversation: '0a1b2c3d-0000-4000-8000-000000000002', members: [friend, neighbor, guest] })
  ])
  const named = await send(provider, 'send', { chat: `group:${gid}`, text: 'To the team' })
  assert.equal(named.result.chat, `group:${gid}`)
  const plain = await send(provider, 'send', { chat: 'group:0a1b2c3d-0000-4000-8000-000000000002', text: 'To everyone' })
  assert.equal(plain.result.chat, 'group:0a1b2c3d-0000-4000-8000-000000000002')
  assert.deepEqual(pushes(), [
    { method: 'push', kind: 'message', participants: [friend, neighbor].toSorted(), sender: phone, parts: [text('To the team')],
      group_name: 'Team', group_id: gid.toUpperCase() },
    { method: 'push', kind: 'message', participants: [friend, neighbor, guest].toSorted(), sender: phone, parts: [text('To everyone')],
      group_id: '0a1b2c3d-0000-4000-8000-000000000002' }
  ])
})

test('an SMS group is addressed by its numbers, has no name, and can be reused by chat ID', async t => {
  const provider = await live(t)
  const first = await send(provider, 'groupsend', { members: [guest, neighbor], text: 'Text group', service: 'sms' })
  assert.equal(first.result.sms, 'sent')
  const { chat } = first.result
  assert.match(chat, /^group:[0-9a-f]{64}$/)
  assert.equal(detail(chat, first.result.message).service, 'sms')
  const again = await send(provider, 'send', { chat, text: 'Again', service: 'sms' })
  assert.equal(again.result.chat, chat)
  const sent = pushes()
  assert.equal(sent.length, 2)
  for (const push of sent) {
    assert.deepEqual(push.participants, [neighbor, guest])
    assert.equal(push.service, 'sms')
    assert.equal(push.group_name, undefined)
    assert.equal(push.group_id, undefined)
  }
})

test('prepare refuses sends that cannot be delivered as requested', async t => {
  const provider = await live(t, [
    history('named', 1, { conversation: gid, title: 'Team' }),
    history('texts', 2, { service: 'sms', conversation: undefined, sender: neighbor, members: [neighbor, guest] }),
    history('hashed', 3, { conversation: undefined, members: [friend, neighbor, guest] })
  ])
  const refuse = (kind, params) => assert.throws(
    () => provider.propose(kind, { request_id: `refuse-${Math.random().toString(36).slice(2)}`, text: 'No', ...params }),
    { code: 'unsupported_action' })
  const hashed = cli('chats').chats.find(item => item.chat.startsWith('group:') && item.members.length === 3).chat
  refuse('send', { chat: hashed })
  refuse('send', { chat: `group:${gid}`, service: 'sms' })
  refuse('groupsend', { members: [neighbor, guest], title: 'Named', service: 'sms' })
  refuse('groupsend', { members: [neighbor, friend], service: 'sms' })
  refuse('groupsend', { members: [neighbor, me] })
  refuse('groupsend', { members: [neighbor, `+${neighbor.slice(5)}`] })
  refuse('direct', { address: 'friend@example.invalid', service: 'sms' })
  assert.equal(provider.propose('send', { request_id: 'ok-existing', chat: `group:${gid}`, text: 'Fine' }).state, 'pending')
  assert.equal(pushes().length, 0)
})

test('an iMessage group takes files and replies, and SMS replies are refused before approval', async t => {
  const provider = await live(t, [
    history('named', 1, { conversation: gid, title: 'Team' }),
    { ...history('plain', 2), members: [neighbor], sender: neighbor, isGroup: false }
  ])
  const chat = `group:${gid}`
  const path = join(process.env.HOME, 'map.png')
  writeFileSync(path, 'image')
  const { digest, name } = provider.stage(path)
  const files = [{ digest, name }]
  const reply = await send(provider, 'send', { chat, text: 'See this', files, reply_to: 'named' })
  assert.equal(reply.state, 'accepted')
  const [push] = pushes()
  assert.deepEqual(push.participants, [friend, neighbor].toSorted())
  assert.deepEqual([push.group_id, push.group_name, push.reply_to, push.reply_part], [gid, 'Team', 'named', '0:0:7'])
  assert.deepEqual(push.parts.map(part => part.type), ['attachment', 'text'])
  assert.equal(detail(chat, reply.result.message).reply_to, 'named')
  assert.equal((await send(provider, 'reply', { chat, target: 'named', text: 'Yes' })).result.chat, chat)
  const created = await send(provider, 'groupsend', { members: [friend, neighbor], files })
  assert.deepEqual(detail(created.result.chat, created.result.message).files.map(file => file.name), ['map.png'])
  const refuse = (kind, params) => assert.throws(
    () => provider.propose(kind, { request_id: `refuse-${Math.random().toString(36).slice(2)}`, ...params }), { code: 'unsupported_action' })
  refuse('send', { chat: neighbor, text: 'x', reply_to: 'plain', service: 'sms' })
  assert.equal(pushes().length, 3)
})

const texted = (id, n, data) => history(id, n, { service: 'sms', conversation: undefined, sender: neighbor, members: [neighbor],
  isGroup: false, sms: { is_phone: false, using_number: phone, from_handle: neighbor }, ...data })

// The iPhone passes on what it receives, so the engine names the owner as sender and the writer in from_handle, without tel: in 2.0.
const forwarded = (id, n, data) => texted(id, n, { sender: 'me', sms: { is_phone: false, using_number: phone, from_handle: neighbor.slice(4) }, ...data })
const senders = provider => Object.fromEntries(provider.db.prepare('SELECT id, sender FROM messages').all().map(row => [row.id, row.sender]))

test('a text the iPhone forwards is from who wrote it, and only what the owner wrote there is from me', async t => {
  const provider = await live(t)
  const members = [neighbor, guest]
  const photo = { type: 'attachment', idx: 0, name: 'a.jpg', mime: 'image/jpeg', uti: 'public.jpeg', size: 3, source: { inline: 'BwgJ' } }
  const by = from_handle => ({ is_phone: false, using_number: phone, from_handle })
  await provider.receive(forwarded('text', 1))
  await provider.receive(forwarded('prefixed', 2, { sms: by(neighbor) }))
  await provider.receive(forwarded('photo', 3, { parts: [photo] }))
  await provider.receive(forwarded('group', 4, { members, isGroup: true, sms: by(guest.slice(4)) }))
  await provider.receive(forwarded('group photo', 5, { members, isGroup: true, parts: [photo] }))
  await provider.receive(forwarded('bank', 6, { members: ['tel:55501'], sms: by('55501') }))
  await provider.receive(forwarded('typed on the iPhone', 7, { sms: by(undefined) }))
  await provider.receive(forwarded('typed in the group', 8, { members, isGroup: true, sms: by(null) }))
  await provider.receive(forwarded('to myself', 9, { members: [phone], sms: by(phone.slice(4)) }))
  await provider.receive(forwarded('stranger', 10, { sender: friend, members: [friend, neighbor] }))
  const { first, ...found } = senders(provider)
  assert.deepEqual(found, { text: neighbor, prefixed: neighbor, photo: neighbor, group: guest, 'group photo': neighbor, bank: 'tel:55501',
    'typed on the iPhone': 'me', 'typed in the group': 'me', 'to myself': 'me', stranger: friend })
  assert.equal(provider.locate('text').chat, neighbor)
})

test('a forwarded text is unread, wakes whoever waits, and can be marked read', async t => {
  const provider = await live(t)
  const unread = () => provider.listChats({ unread: true, limit: 9, offset: 0 }).chats.map(({ id, unread }) => [id, unread]).filter(([id]) => id === neighbor)
  const after = provider.latest()
  await provider.receive(forwarded('one', 1))
  await provider.receive(forwarded('two', 2))
  assert.deepEqual(unread(), [[neighbor, 2]])
  const item = provider.propose('send', { chat: friend, text: 'Same words', request_id: 'same-words' })
  provider.claim(item, 'sending')
  await provider.receive(forwarded('three', 3, { parts: [text('Same words')] }))
  const { messages } = await provider.waitForMessages({ after, timeout: 0 })
  assert.deepEqual(messages.map(({ id, sender }) => [id, sender]), [['one', neighbor], ['two', neighbor], ['three', neighbor]])
  assert.equal((await send(provider, 'read', { chat: neighbor })).result.marked, 3)
  assert.deepEqual([unread(), pushes().at(-1).target], [[], 'three'])
  assert.equal(provider.propose('send', { chat: neighbor, text: 'x', service: 'sms', request_id: 'answer' }).action.sender, phone)
})

test('received texts that 0.6.0 stored as sent by the owner are repaired where the row names the writer', async t => {
  const provider = await live(t)
  const sms = (from_handle, data) => ({ service: 'sms', content: { sms: { is_phone: false, using_number: phone, from_handle }, ...data } })
  const row = (id, data) => ({ id, chat: neighbor, sender: 'me', time: at(1), text: id, ...data })
  append(provider.db, { chats: [{ id: neighbor, title: neighbor, members: [neighbor] }], messages: [
    row('received', sms(neighbor.slice(4))), row('prefixed', sms(neighbor)), row('sent', sms(undefined)), row('to myself', sms(phone.slice(4))),
    row('unproven', sms(neighbor.slice(4), { verification_failed: true })), row('imported', { service: 'sms' }), row('blue', { service: 'imessage', content: {} })
  ] })
  provider.engine.close()
  const updated = openProvider('live')
  t.after(() => { updated.engine.close(); updated.db.close() })
  await updated.connect()
  const { first, ...found } = senders(updated)
  assert.deepEqual(found, { received: neighbor, prefixed: neighbor, sent: 'me', 'to myself': 'me', unproven: 'me', imported: 'me', blue: 'me' })
})

test('photos go out as MMS to one number and to a group of numbers', async t => {
  const provider = await live(t)
  const path = join(process.env.HOME, 'map.png')
  writeFileSync(path, 'image')
  const { digest, name } = provider.stage(path)
  const files = [{ digest, name }]
  const one = await send(provider, 'direct', { address: neighbor, text: 'Here', files, service: 'sms' })
  assert.deepEqual([one.state, one.result.sms], ['accepted', 'sent'])
  const many = await send(provider, 'groupsend', { members: [neighbor, guest], files, service: 'sms' })
  assert.deepEqual([many.state, many.result.sms], ['accepted', 'sent'])
  assert.deepEqual(pushes().map(({ service, sender, participants, parts }) => [service, sender, participants, parts.map(part => part.type)]), [
    ['sms', phone, [neighbor], ['attachment', 'text']], ['sms', phone, [neighbor, guest], ['attachment']]])
  const row = detail(many.result.chat, many.result.message)
  assert.deepEqual([row.service, row.files.map(file => file.name)], ['sms', ['map.png']])
})

test('SMS uses the number the chat came in on, answers a text as SMS, and never uses an email address', async t => {
  const provider = await live(t, [texted('hello', 1)])
  provider.handles = [me, 'tel:+15550100008', phone]
  assert.equal(provider.propose('direct', { address: guest, text: 'x', service: 'sms', request_id: 'first-number' }).action.sender, 'tel:+15550100008')
  assert.equal(provider.propose('send', { chat: neighbor, text: 'x', service: 'sms', request_id: 'same-number' }).action.sender, phone)
  assert.equal(provider.proposal(cli('send', neighbor, 'Reply').request_id).action.service, 'sms')
  assert.equal(provider.proposal(cli('send', guest, 'New').request_id).action.service, undefined)
  provider.handles = [me]
  assert.throws(() => provider.propose('direct', { address: guest, text: 'x', service: 'sms', request_id: 'no-number' }), { code: 'no_sms_phone' })
})

test('SMS chats refuse reactions and typing, and marking them read sends no receipt', async t => {
  const provider = await live(t, [texted('hello', 1)])
  const propose = (kind, params) => () => provider.propose(kind, { request_id: `refuse-${kind}`, chat: neighbor, ...params })
  assert.throws(propose('tapback', { target: 'hello', reaction: 'love' }), { code: 'unsupported_action' })
  assert.throws(propose('typing'), { code: 'unsupported_action' })
  assert.equal((await send(provider, 'read', { chat: neighbor })).result.marked, 1)
  assert.deepEqual(pushes().at(-1), { method: 'push', kind: 'read', participants: [phone], sender: phone, target: 'hello' })
  await provider.receive(texted('blue', 2, { service: 'imessage', sms: undefined }))
  await send(provider, 'direct', { address: neighbor, text: 'Green', service: 'sms' })
  provider.db.prepare("UPDATE messages SET time=? WHERE sender='me'").run(at(3))
  await send(provider, 'read', { chat: neighbor })
  assert.deepEqual([pushes().at(-1).target, pushes().at(-1).participants], ['blue', [phone]])
})

test('a list of numbers finds their SMS group and answers as SMS unless told otherwise', async t => {
  const members = [neighbor, guest]
  const provider = await live(t, [
    history('blue', 1, { conversation: gid, sender: neighbor, members }),
    history('green', 2, { service: 'sms', conversation: undefined, sender: neighbor, members })
  ])
  const propose = (...args) => provider.proposal(cli('send', members.join(), ...args).request_id).action
  const { chat } = provider.locate('green')
  const texts = propose('Same group')
  assert.deepEqual([texts.kind, texts.chat, texts.service], ['send', chat, 'sms'])
  await provider.receive(history('newer', 3, { conversation: gid, sender: neighbor, members }))
  const blue = propose('Now blue')
  assert.deepEqual([blue.kind, blue.chat, blue.service], ['send', `group:${gid}`, undefined])
  assert.equal(propose('Green again', '--sms').chat, chat)
})

test('a new SMS goes from the number whose iPhone can send it, and MMS uploads nothing without one', async t => {
  process.env.FAKE_MISSING = phone
  t.after(() => { delete process.env.FAKE_MISSING })
  const second = 'tel:+15550100008'
  const home = liveFixture(t)
  Object.assign(process.env, { FAKE_PHONE: `${phone},${second}`, FAKE_REQUESTS: join(home, 'requests.ndjson') })
  assert.ok(setup().connected)
  const provider = openProvider('live')
  t.after(() => { provider.engine.close(); provider.db.close() })
  await provider.connect()
  const people = new People(provider.db, provider.handles)
  const path = join(home, 'map.png')
  writeFileSync(path, 'image')
  const sent = await act({ provider, people, level: () => 'send' }, 'send', { to: neighbor, text: 'Hi', files: [path], sms: true })
  assert.deepEqual([sent.state, pushes().at(-1).sender], ['sent', second])
  const { digest, name } = provider.stage(path)
  const uploads = () => requests().filter(request => request.method === 'upload').length
  const before = uploads()
  await assert.rejects(send(provider, 'direct', { address: guest, files: [{ digest, name }], service: 'sms' }), { code: 'no_sms_phone' })
  assert.equal(uploads(), before)
})

test('a send without an iPhone to relay it fails as not sent', async t => {
  const provider = await live(t)
  const item = provider.propose('direct', { address: neighbor, text: 'x', service: 'sms', request_id: 'no-iphone' })
  provider.engine.call = async () => { throw Object.assign(new Error('none'), { code: 'no_sms_phone' }) }
  await assert.rejects(provider.decide(item, true), { code: 'no_sms_phone' })
  assert.equal(provider.proposal('no-iphone').state, 'failed')
})

test('status says whether SMS forwarding is on and gives the iPhone steps when it is not', async t => {
  const activation = (id, n, enabled, data) => ({ event: 'enable_sms_activation', id, enabled, sender: 'me', members: [me], time: at(n), ...data })
  const provider = await live(t)
  assert.equal((await provider.sms()).sms, 'off')
  assert.match((await provider.sms()).sms_next, /Settings > Apps > Messages > Text Message Forwarding/)
  await provider.receive(activation('stranger', 1, true, { sender: friend, members: [friend] }))
  await provider.receive(activation('forged', 2, true, { verification_failed: true }))
  assert.equal((await provider.sms()).sms, 'off')
  await provider.receive(activation('on', 5, true))
  assert.deepEqual(await provider.sms(), { sms: 'on', sms_next: undefined })
  await provider.receive(activation('late', 4, false))
  assert.equal((await provider.sms()).sms, 'on')
  await provider.receive(activation('off', 6, false))
  assert.equal((await provider.sms()).sms, 'off')
  await provider.receive(texted('proof', 7))
  assert.equal((await provider.sms()).sms, 'on')
  const call = provider.engine.call
  provider.engine.call = async () => ({ numbers: [] })
  assert.equal((await provider.sms()).sms, 'no_phone')
  provider.engine.call = call
  provider.engine.close()
  const shown = cli('status')
  assert.deepEqual([shown.sms, shown.sms_next], ['on', undefined])
})

test('status and setup give the steps for an iPhone that shares no number', t => {
  liveFixture(t)
  const result = setup()
  assert.equal(result.sms, 'no_phone')
  assert.match(cli('status').sms_next, /Send & Receive/)
  assert.match(formatOutput('status', cli('status')), /^SMS: no_phone\. Optional\./m)
})

test('CLI help lists the new flags and demo mode refuses SMS', t => {
  const help = (...args) => spawnSync('bin/freebubbles', args, { encoding: 'utf8' }).stdout
  assert.match(help('--help'), /send TO TEXT .*\[--sms\].*is a group/)
  assert.match(help('help', 'send'), /send TO \[TEXT\] .*\[--sms\] \[--title VALUE\]/)
  assert.match(help('help', 'send'), /A list of people means the group chat/)
  isolate(t)
  const demo = cli('--mode', 'demo', 'send', 'picnic', 'x', '--sms')
  assert.equal(demo.error.code, 'unsupported_action')
})

test('MCP and CLI propose SMS and group sends for owner approval only', { timeout: 20000 }, async t => {
  const home = liveFixture(t)
  process.env.FAKE_PHONE = phone
  assert.ok(setup().connected)
  const provider = openProvider('live')
  t.after(() => provider.db.close())
  const queued = result => {
    assert.equal(result.state, 'needs_approval')
    const { state, action } = provider.proposal(result.request_id)
    return [state, action.kind, action.service, action.title, action.destination.members]
  }
  assert.equal(cli('send', neighbor, 'x', '--service', 'rcs').error.code, 'usage')
  assert.deepEqual(queued(cli('send', neighbor, 'By CLI', '--sms')), ['pending', 'direct', 'sms', undefined, [neighbor]])
  assert.deepEqual(queued(cli('send', `${neighbor},${guest}`, 'By CLI', '--title', 'Named')),
    ['pending', 'groupsend', undefined, 'Named', [neighbor, guest]])
  assert.equal(cli('send', neighbor, 'x', '--title', 'Alone').error.code, 'invalid_input')
  const listener = createServer().listen(0, '127.0.0.1')
  await once(listener, 'listening')
  const port = String(listener.address().port)
  listener.close()
  const child = spawn('bin/freebubbles', ['--json', 'serve', '--port', port, '--allow-write'])
  t.after(() => child.kill())
  const [line] = await once(createInterface({ input: child.stdout }), 'line')
  const writer = await connect(t, JSON.parse(line).url, readFileSync(join(home, 'openbubbles', 'write.token'), 'utf8'))
  const tools = (await writer.client.listTools()).tools.filter(item => !item.annotations.readOnlyHint)
  assert.deepEqual(tools.map(item => item.name).sort(), ['mark_read', 'react', 'send_message', 'set_typing'])
  const sms = await writer.call('send_message',
    { to: [neighbor, guest], text: 'By MCP', sms: true, request_id: 'mcp-sms-group' })
  assert.deepEqual(queued(sms.result), ['pending', 'groupsend', 'sms', undefined, [neighbor, guest]])
  const alone = { to: [neighbor], text: 'Too few', request_id: 'mcp-few-members' }
  assert.equal((await writer.call('send_message', { ...alone, title: 'Alone' })).result.error.code, 'invalid_input')
  assert.equal((await writer.call('send_message', { ...alone, to: [] })).result.error.code, 'invalid_input')
  assert.deepEqual(queued((await writer.call('send_message', alone)).result), ['pending', 'direct', undefined, undefined, [neighbor]])
  assert.equal(tools.find(item => item.name === 'send_message').inputSchema.properties.sms.type, 'boolean')
})

import assert from 'node:assert/strict'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { saveAccess } from '../src/access.js'
import { formatOutput } from '../src/output.js'
import { People } from '../src/people.js'
import { OpenBubbles } from '../src/provider.js'
import { act } from '../src/send.js'
import { cli, liveFixture } from './support.js'

const me = 'mailto:me@example.invalid'
const [ann, bo, cy] = [1, 2, 3].map(n => `tel:+1555010000${n}`)
const guid = n => `0A1B2C3D-0000-4000-8000-00000000000${n}`
const group = n => `group:${guid(n).toLowerCase()}`
const minutesAgo = n => new Date(Date.now() - n * 60000).toISOString()
const item = (id, chat, minutes, data) => ({ kind: 'message', id, chat, sender: ann, time: minutesAgo(minutes), text: `text ${id}`, ...data })
const event = (id, chat, minutes, data) => item(id, chat, minutes, { kind: 'event', ...data })
const record = (n, data) => ({ id: group(n), keys: [`chat${n}`, guid(n)], old_keys: [], members: [ann, bo], title: `Group ${n}`, group_id: guid(n), ...data })
const live = (id, n, minutes, data) => ({ event: 'message', id, sender: ann, members: [ann, bo], service: 'imessage', isGroup: true, conversation: guid(n),
  parts: [{ type: 'text', idx: 0, text: `text ${id}` }], time: minutesAgo(minutes), ack: `ack-${id}`, ...data })
const lines = path => existsSync(path) ? readFileSync(path, 'utf8').trim().split('\n').filter(Boolean) : []
const pushes = () => lines(process.env.FAKE_REQUESTS).map(line => JSON.parse(line)).filter(({ method }) => method === 'push')

function icloud(chats, messages) {
  writeFileSync(process.env.FAKE_ICLOUD, JSON.stringify({ chats, messages, files: [] }))
}

async function open(t) {
  const home = liveFixture(t)
  for (const name of ['ICLOUD', 'REQUESTS', 'LOG', 'EVENTS']) process.env[`FAKE_${name}`] = join(home, name.toLowerCase())
  writeFileSync(process.env.FAKE_EVENTS, '[]')
  assert.ok(cli('setup', '--no-contacts', '--no-history').connected)
  saveAccess('openbubbles', 'send')
  const provider = new OpenBubbles()
  t.after(() => { provider.engine.close(); provider.db.close() })
  await provider.connect()
  return provider
}

const places = provider => Object.fromEntries(provider.db.prepare(`SELECT id, chat FROM messages WHERE id<>'first'
  UNION ALL SELECT id, chat FROM events ORDER BY id`).all().map(({ id, chat }) => [id, chat]))
const context = provider => ({ provider, people: new People(provider.db, provider.handles), level: () => 'send' })
const update = provider => provider.syncHistory({ changes: true })

test('messages whose chat iCloud never named can be read and searched, and nothing can be sent there', { timeout: 40000 }, async t => {
  const provider = await open(t)
  icloud([record(1)], [item('known', 'chat1', 9), item('one', 'LOST-KEY', 8), item('two', 'lost-key', 7, { sender: 'me' }),
    item('liked', 'lost-key', 6, { kind: 'reaction', reaction: 'like', reply_to: 'one', sender: bo }),
    event('renamed', 'lost-key', 5, { event: 'rename_message', data: { name: 'Trip' } }), item('other', 'chat999', 4, { sender: cy })])
  await provider.syncHistory()
  const chat = 'history:lost-key'
  assert.deepEqual(places(provider), { known: group(1), liked: chat, one: chat, other: 'history:chat999', renamed: chat, two: chat })

  const read = cli('read', chat)
  assert.deepEqual(read.messages.map(({ id }) => id), ['one', 'two', 'liked'])
  assert.equal(read.name, 'Trip (old messages, members unknown)')
  assert.equal(cli('search', 'text one').messages[0].chat_name, read.name)
  const shown = cli('chats').chats.filter(row => row.history_only)
  assert.deepEqual(shown.map(row => [row.chat, row.name, row.members]), [['history:chat999', '+15550100003 (old messages, members unknown)', undefined], [chat, read.name, undefined]])
  assert.deepEqual(cli('chats', '5550100002').chats.map(row => row.chat).sort(), [group(1), chat])

  const status = cli('status')
  assert.deepEqual([status.unplaced_items, status.unplaced_chats], [5, 2])
  assert.match(formatOutput('status', status), /Not placed: 5 old messages, reactions and events\. iCloud does not say which group they are from\. .* in 2 chats/)

  for (const [command, args] of [['send', { to: chat, text: 'no' }], ['send', { to: chat, text: 'no', sms: true }], ['send', { to: chat, text: 'no', reply_to: 'one' }],
    ['react', { message: 'one', reaction: 'love' }], ['mark-read', { chat }], ['typing', { chat }]]) {
    await assert.rejects(act(context(provider), command, args), { code: 'history_only' }, command)
  }
  await assert.rejects(act(context(provider), 'send', { to: 'Trip', text: 'no' }), { code: 'not_found' })
  assert.equal(pushes().length, 0)
})

test('old messages join the group that our own data proves, and catch-ups change nothing after that', { timeout: 40000 }, async t => {
  const provider = await open(t)
  provider.record(live('live in 5', 5, 30))
  provider.record(live('live in 6', 6, 30, { conversation: guid(6) }))
  icloud([record(1, { keys: ['CHAT123', guid(1)] }), record(2, { old_keys: ['former', 'long-ago'] }), record(3), record(4)], [
    item('letter case', 'chat123', 90), item('old ID', 'former', 90), item('older ID', 'LONG-AGO', 90),
    item('live ID', guid(5), 90),
    item('live in 6', 'copied', 30), item('beside the copy', 'copied', 90),
    item('in 3', 'chat3', 90), item('answer', 'answered', 80, { reply_to: 'in 3' }), item('beside the answer', 'answered', 95),
    item('in the past', 'reacted', 95), item('like', 'chat4', 80, { kind: 'reaction', reaction: 'like', reply_to: 'in the past' }),
    item('answer to a placed one', 'chain', 70, { reply_to: 'in the past' }), event('left', 'chain', 60, { event: 'group_action', data: {} })
  ])
  const proven = { 'letter case': group(1), 'old ID': group(2), 'older ID': group(2), 'live ID': group(5), 'live in 5': group(5), 'live in 6': group(6), 'beside the copy': group(6),
    'in 3': group(3), answer: group(3), 'beside the answer': group(3), 'in the past': group(4), like: group(4), 'answer to a placed one': group(4), left: group(4) }
  const check = () => {
    assert.deepEqual(places(provider), Object.fromEntries(Object.entries(proven).sort(([a], [b]) => a < b ? -1 : 1)))
    assert.equal(provider.status().unplaced_items, undefined)
  }
  await provider.syncHistory()
  check()
  await update(provider)
  check()
  await provider.syncHistory()
  check()
  const store = JSON.parse(readFileSync(process.env.FAKE_ICLOUD))
  icloud(store.chats, [...store.messages, item('next', 'copied', 1)])
  await update(provider)
  proven.next = group(6)
  check()
})

test('when the proofs disagree, or lead to a person, the messages stay apart', { timeout: 40000 }, async t => {
  const provider = await open(t)
  provider.record({ ...live('to one person', 1, 40), members: [ann], isGroup: false, conversation: undefined })
  icloud([record(1, { old_keys: ['shared'] }), record(2, { old_keys: ['shared', guid(1)] })], [
    item('in 1', 'chat1', 90), item('in 2', 'chat2', 90), item('now 1', guid(1), 90), item('either', 'shared', 90),
    item('to 1', 'torn', 80, { reply_to: 'in 1' }), item('to 2', 'torn', 70, { reply_to: 'in 2' }),
    item('to one person', 'personal', 40), item('beside it', 'personal', 50)
  ])
  const expected = { 'beside it': 'history:personal', either: 'history:shared', 'in 1': group(1), 'in 2': group(2), 'now 1': group(1),
    'to 1': 'history:torn', 'to 2': 'history:torn', 'to one person': ann }
  for (const run of [() => provider.syncHistory(), () => update(provider), () => provider.syncHistory()]) {
    await run()
    assert.deepEqual(places(provider), expected)
  }
  provider.record(live('to 1', 1, 1))
  await update(provider)
  assert.deepEqual(places(provider), { ...expected, 'to 1': group(1) }, 'one more proof does not outweigh the other one')
})

test('a store that 0.6.0 imported shows its waiting messages at the next catch-up, without reading the messages again', { timeout: 40000 }, async t => {
  const provider = await open(t)
  icloud([record(1)], [item('known', 'chat1', 90)])
  await provider.syncHistory()
  provider.db.exec(`DROP TABLE IF EXISTS import_links; CREATE TABLE before (key TEXT PRIMARY KEY, chat TEXT);
    INSERT INTO before SELECT key, chat FROM import_keys; DROP TABLE import_keys; ALTER TABLE before RENAME TO import_keys`)
  const wait = provider.db.prepare(`INSERT INTO import_items (id, chat, kind, sender, time, text, files, data) VALUES (?,?,'message',?,?,'waiting','[]','{}')`)
  wait.run('was here', 'former', ann, minutesAgo(80))
  wait.run('lost', 'gone', ann, minutesAgo(80))
  icloud([record(1, { old_keys: ['former'] })], [item('known', 'chat1', 90)])
  const before = lines(process.env.FAKE_LOG).length
  const result = await update(provider)
  assert.equal(result.imported_messages, 2)
  assert.deepEqual(places(provider), { known: group(1), lost: 'history:gone', 'was here': group(1) })
  assert.deepEqual(lines(process.env.FAKE_LOG).slice(before).map(line => line.trim()).filter(line => line.startsWith('history-')), ['history-chats', 'history-messages 1', 'history-attachments'])
  assert.equal((await update(provider)).imported_messages, 0)
  assert.equal(provider.db.prepare('SELECT count(*) items FROM import_items').get().items, 0)
})

test('history moves to its group when the chat record or a live message comes later', { timeout: 40000 }, async t => {
  const provider = await open(t)
  icloud([], [item('a', 'chat1', 90), event('joined', 'chat1', 85, { event: 'change_participants', data: { added: [bo] } }), item('b', 'other', 90), item('b2', 'other', 80)])
  await provider.syncHistory()
  assert.deepEqual(places(provider), { a: 'history:chat1', b: 'history:other', b2: 'history:other', joined: 'history:chat1' })
  const { messages } = JSON.parse(readFileSync(process.env.FAKE_ICLOUD))
  icloud([record(1)], messages)
  provider.record(live('b2', 2, 80))
  assert.equal(places(provider).b2, group(2), 'a live message goes to its own group')
  await update(provider)
  assert.deepEqual(places(provider), { a: group(1), b: group(2), b2: group(2), joined: group(1) })
  assert.deepEqual(provider.db.prepare("SELECT id FROM chats WHERE id GLOB 'history:*'").all(), [])
  assert.equal((await act(context(provider), 'send', { to: group(2), text: 'hi' })).state, 'sent')
  assert.deepEqual(pushes().map(push => [push.participants, push.group_id]), [[[ann, bo], guid(2)]])
})

test('newer history that joins a live group stops sends when iCloud names other people', { timeout: 40000 }, async t => {
  const provider = await open(t)
  provider.record(live('live', 1, 30))
  icloud([], [item('newer', 'chat1', 10)])
  await provider.syncHistory()
  const { messages } = JSON.parse(readFileSync(process.env.FAKE_ICLOUD))
  icloud([record(1, { members: [ann, bo, cy] })], messages)
  await update(provider)
  assert.equal(places(provider).newer, group(1))
  await assert.rejects(act(context(provider), 'send', { to: group(1), text: 'hi' }), { code: 'members_unknown' })
})

test('a group whose record names nobody is shown, and can be answered after a live message', { timeout: 40000 }, async t => {
  const provider = await open(t)
  const business = 'urn:biz:0a1b2c3d'
  icloud([record(1, { members: [], title: null }), { id: business, keys: [business], members: [business] }],
    [item('a', 'chat1', 90), item('offer', business, 90, { sender: business })])
  await provider.syncHistory()
  assert.deepEqual(places(provider), { a: group(1), offer: business })
  assert.equal(cli('read', group(1)).name, 'Group, members unknown')
  assert.equal(cli('read', business).messages[0].from, business)
  for (const to of [group(1), business]) await assert.rejects(act(context(provider), 'send', { to, text: 'hi' }), { code: 'unsupported_action' })
  provider.record(live('live', 1, 1))
  await update(provider)
  assert.equal((await act(context(provider), 'send', { to: group(1), text: 'hi' })).state, 'sent')
  assert.deepEqual(pushes().map(push => push.participants), [[ann, bo]])
})

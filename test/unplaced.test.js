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
  return connect(t)
}

async function connect(t) {
  const provider = new OpenBubbles()
  t.after(() => { provider.engine.close(); if (provider.db.isOpen) provider.db.close() })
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
    event('left', 'answered', 60, { event: 'group_action', data: {} })
  ])
  const proven = { 'letter case': group(1), 'old ID': group(2), 'older ID': group(2), 'live ID': group(5), 'live in 5': group(5), 'live in 6': group(6), 'beside the copy': group(6),
    'in 3': group(3), answer: group(3), 'beside the answer': group(3), 'in the past': group(4), like: group(4), left: group(3) }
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
  provider.db.exec(`DROP TABLE IF EXISTS import_links; DROP TABLE IF EXISTS import_loose; DROP TABLE IF EXISTS import_unchecked;
    CREATE TABLE keys (key TEXT PRIMARY KEY, chat TEXT); INSERT INTO keys SELECT key, chat FROM import_keys;
    DROP TABLE import_keys; ALTER TABLE keys RENAME TO import_keys;
    CREATE TABLE before (id TEXT PRIMARY KEY, title TEXT, members TEXT, group_id TEXT, own TEXT);
    INSERT INTO before SELECT id, title, members, group_id, own FROM import_chats; DROP TABLE import_chats; ALTER TABLE before RENAME TO import_chats`)
  const wait = provider.db.prepare(`INSERT INTO import_items (id, chat, kind, sender, time, text, files, data) VALUES (?,?,'message',?,?,'waiting','[]','{}')`)
  wait.run('was here', 'former', ann, minutesAgo(80))
  wait.run('lost', 'gone', ann, minutesAgo(80))
  icloud([record(1, { old_keys: ['former'] })], [item('known', 'chat1', 90)])
  const before = lines(process.env.FAKE_LOG).length
  provider.engine.close()
  provider.db.close()
  const updated = await connect(t)
  const result = await update(updated)
  assert.equal(result.imported_messages, 2)
  assert.deepEqual(places(updated), { known: group(1), lost: 'history:gone', 'was here': group(1) })
  assert.deepEqual(lines(process.env.FAKE_LOG).slice(before).map(line => line.trim()).filter(line => line.startsWith('history-')), ['history-chats', 'history-messages 1', 'history-attachments'])
  assert.equal((await update(updated)).imported_messages, 0)
  assert.equal(updated.db.prepare('SELECT count(*) items FROM import_items').get().items, 0)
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

test('the order in which proofs arrive changes nothing, and a later contradiction takes the messages out again', { timeout: 40000 }, async t => {
  const provider = await open(t)
  const second = record(2, { members: [ann, cy] })
  const first = [item('in 1', 'chat1', 90), item('in 2', 'chat2', 90), item('to 1', 'shared', 80, { reply_to: 'in 1' }), item('beside it', 'shared', 70), item('claimed', 'former', 60)]
  const all = [...first, item('to 2', 'shared', 40, { reply_to: 'in 2' }), item('claimed later', 'former', 30)]
  const known = { 'in 1': group(1), 'in 2': group(2) }
  icloud([record(1, { old_keys: ['former'] }), second], first)
  await provider.syncHistory()
  assert.deepEqual(places(provider), { ...known, 'to 1': group(1), 'beside it': group(1), claimed: group(1) })
  icloud([record(1, { old_keys: ['former'] }), { ...second, old_keys: ['FORMER'] }], all)
  const apart = { ...known, 'to 1': 'history:shared', 'to 2': 'history:shared', 'beside it': 'history:shared', claimed: 'history:former', 'claimed later': 'history:former' }
  for (const run of [update, update, box => box.syncHistory()]) {
    await run(provider)
    assert.deepEqual(places(provider), apart)
  }
  await assert.rejects(act(context(provider), 'send', { to: provider.locate('to 2').chat, text: 'no', reply_to: 'to 2' }), { code: 'history_only' })
  provider.record(live('to 2', 2, 40, { members: [ann, cy] }))
  await update(provider)
  assert.deepEqual(places(provider), { ...apart, 'to 2': group(2) })
  const other = await open(t)
  icloud([record(1, { old_keys: ['former'] }), { ...second, old_keys: ['FORMER'] }], all)
  await other.syncHistory()
  assert.deepEqual(places(other), apart, 'a new store gets the same result')
})

test('a current ID counts before an earlier one of another group, whatever the letter case', { timeout: 40000 }, async t => {
  const provider = await open(t)
  icloud([record(1), record(2, { old_keys: [guid(1).toLowerCase()] })], [item('upper', guid(1), 90), item('lower', guid(1).toLowerCase(), 80)])
  await provider.syncHistory()
  assert.deepEqual(places(provider), { upper: group(1), lower: group(1) })
})

test('a removal that iCloud brought first still changes who gets a send once it arrives live', { timeout: 40000 }, async t => {
  const provider = await open(t)
  provider.record(live('before', 1, 30, { members: [ann, bo, cy] }))
  icloud([], [item('earlier', 'lost', 60), event('removed', 'lost', 20, { event: 'change_participants', data: { removed: [bo] } })])
  await provider.syncHistory()
  assert.equal(provider.record(live('removed', 1, 20, { event: 'change_participants', parts: undefined, members: [ann, bo, cy], participants: [ann, cy, me], group_version: 2 })), true)
  assert.equal(provider.record(live('removed', 1, 20, { event: 'change_participants', parts: undefined, members: [ann, bo, cy], participants: [ann, cy, me], group_version: 2 })), false)
  await update(provider)
  assert.deepEqual(places(provider), { before: group(1), earlier: group(1), removed: group(1) })
  assert.equal((await act(context(provider), 'send', { to: group(1), text: 'hi' })).state, 'sent')
  assert.deepEqual(pushes().map(push => push.participants), [[ann, cy]])
})

test('a send stops when a message in iCloud came from someone who is not known to be in the group', { timeout: 40000 }, async t => {
  const provider = await open(t)
  provider.record(live('live', 1, 60))
  const newer = [item('from someone else', guid(1), 20, { sender: cy })]
  icloud([], newer)
  await provider.syncHistory()
  const refused = () => assert.rejects(act(context(provider), 'send', { to: group(1), text: crypto.randomUUID() }), { code: 'members_unknown' })
  await refused()
  provider.record(live('live again', 1, 10, { members: [ann, bo, cy] }))
  assert.equal((await act(context(provider), 'send', { to: group(1), text: 'hi' })).state, 'sent')
  icloud([record(1, { members: [ann, cy] })], [...newer, item('newest', guid(1), 5)])
  await update(provider)
  await refused()
})

test('a chat record that comes after its messages is compared with the live members', { timeout: 40000 }, async t => {
  const provider = await open(t)
  provider.record(live('live', 1, 60))
  const messages = [item('newer', guid(1), 20)]
  icloud([], messages)
  await provider.syncHistory()
  assert.equal((await act(context(provider), 'send', { to: group(1), text: 'hi' })).state, 'sent')
  icloud([record(1, { members: [ann, cy] })], messages)
  await update(provider)
  await assert.rejects(act(context(provider), 'send', { to: group(1), text: 'hi again' }), { code: 'members_unknown' })
})

test('history does not join a group that is only stored under its members, and all of it follows once iCloud names the group', { timeout: 40000 }, async t => {
  const provider = await open(t)
  provider.record(live('copy', 1, 30, { conversation: undefined, service: 'sms' }))
  const messages = [item('copy', 'chat1', 30), item('earlier', 'chat1', 60), event('removed', 'chat1', 20, { event: 'change_participants', data: { removed: [bo] } })]
  icloud([], messages)
  await provider.syncHistory()
  assert.match(places(provider).copy, /^group:[0-9a-f]{64}$/)
  assert.equal(places(provider).earlier, 'history:chat1')
  icloud([record(1)], messages)
  for (const run of [update, box => box.syncHistory()]) {
    await run(provider)
    assert.deepEqual(places(provider), { copy: group(1), earlier: group(1), removed: group(1) })
  }
  assert.deepEqual(provider.db.prepare("SELECT id FROM chats WHERE id GLOB 'group:*'").all().map(({ id }) => id), [group(1)])
})

test('a live edit in a group that is not stored yet does not stop the import', { timeout: 40000 }, async t => {
  const provider = await open(t)
  provider.record(live('edit', 1, 19, { event: 'edit', target: 'edited', part: 0 }))
  icloud([], [item('edited', 'former', 20), item('beside it', 'former', 25), item('elsewhere', bo.slice(4), 40, { direct: bo, sender: bo })])
  await provider.syncHistory()
  await update(provider)
  assert.deepEqual(places(provider), { 'beside it': 'history:former', edit: group(1), edited: 'history:former', elsewhere: bo })
  assert.equal(provider.record(live('edited', 1, 20)), true, 'the message itself is still new')
  await update(provider)
  assert.deepEqual(places(provider), { 'beside it': group(1), edit: group(1), edited: group(1), elsewhere: bo })
})

test('an edited message moves with the rest of its history', { timeout: 40000 }, async t => {
  const provider = await open(t)
  const messages = [item('edited', 'former', 20), item('beside it', 'former', 25)]
  provider.record(live('live', 1, 30))
  icloud([], messages)
  await provider.syncHistory()
  provider.record(live('edit', 1, 19, { event: 'edit', target: 'edited', part: 0 }))
  icloud([record(1, { old_keys: ['former'] })], messages)
  await update(provider)
  assert.deepEqual(places(provider), { 'beside it': group(1), edit: group(1), edited: group(1), live: group(1) })
})

test('a message that arrives live from one person leaves the group that history put it in', { timeout: 40000 }, async t => {
  const provider = await open(t)
  icloud([record(2, { members: [ann, cy] })], [item('in 2', 'chat2', 50), item('answer', 'former', 40, { reply_to: 'in 2' }), item('private', 'former', 20)])
  await provider.syncHistory()
  assert.equal(places(provider).private, group(2))
  provider.record(live('private', 1, 20, { members: [ann], isGroup: false, conversation: undefined }))
  await update(provider)
  assert.equal(places(provider).private, ann)
  assert.equal((await act(context(provider), 'send', { to: provider.locate('private').chat, text: 'hi', reply_to: 'private' })).state, 'sent')
  assert.deepEqual(pushes().map(push => push.participants), [[ann]])
})

test('a message whose own chat record comes late proves where its answers belong', { timeout: 40000 }, async t => {
  const provider = await open(t)
  const messages = [item('question', 'chat1', 55), item('answer', 'former', 50, { reply_to: 'question' }), item('beside it', 'former', 45)]
  icloud([], messages)
  await provider.syncHistory()
  icloud([record(1)], messages)
  await update(provider)
  assert.deepEqual(places(provider), { answer: group(1), 'beside it': group(1), question: group(1) })
  icloud([record(1), record(2, { members: [ann, cy], old_keys: ['former'] })], messages)
  await update(provider)
  assert.deepEqual(places(provider), { answer: 'history:former', 'beside it': 'history:former', question: group(1) })
})

test('the ID of a live group is not taken for an earlier ID of another group', { timeout: 40000 }, async t => {
  const provider = await open(t)
  provider.record(live('live', 1, 30))
  const messages = [item('old', guid(1), 90)]
  const second = record(2, { members: [ann, cy], old_keys: [guid(1)] })
  icloud([second], messages)
  await provider.syncHistory()
  assert.equal(places(provider).old, `history:${guid(1).toLowerCase()}`)
  icloud([second, record(1)], messages)
  await update(provider)
  assert.equal(places(provider).old, group(1))
})

test('a send stops when someone may have left the group, and iCloud does not say which group it was', { timeout: 40000 }, async t => {
  const provider = await open(t)
  provider.record(live('live', 1, 60, { members: [ann, bo, cy] }))
  icloud([record(1, { members: [ann, bo, cy], old_keys: ['shared'] }), record(2, { old_keys: ['shared'] })],
    [event('removed', 'shared', 20, { event: 'change_participants', data: { removed: [bo] } })])
  await provider.syncHistory()
  assert.equal(places(provider).removed, 'history:shared')
  await assert.rejects(act(context(provider), 'send', { to: group(1), text: 'hi' }), { code: 'members_unknown' })
})

test('a live event proves the group of its neighbours, whichever comes first', { timeout: 40000 }, async t => {
  const renamed = live('renamed', 1, 12, { event: 'rename_message', parts: undefined, name: 'Weekend' })
  const messages = [item('beside it', 'former', 21), event('renamed', 'former', 12, { event: 'rename_message', data: { name: 'Weekend' } })]
  for (const early of [true, false]) {
    const provider = await open(t)
    icloud([record(1)], messages)
    if (early) provider.record(renamed)
    await provider.syncHistory()
    if (!early) provider.record(renamed)
    await update(provider)
    assert.deepEqual(places(provider), { 'beside it': group(1), renamed: group(1) })
  }
})

test('a send stops when the record that names the chat of placed messages lists other people', { timeout: 40000 }, async t => {
  const provider = await open(t)
  provider.record(live('live', 1, 60))
  const messages = [item('newer', 'former', 20)]
  icloud([record(1, { old_keys: ['former'] })], messages)
  await provider.syncHistory()
  assert.equal(places(provider).newer, group(1))
  icloud([record(1, { keys: ['former', guid(1)], members: [ann, cy] })], messages)
  await update(provider)
  await assert.rejects(act(context(provider), 'send', { to: group(1), text: 'hi' }), { code: 'members_unknown' })
})

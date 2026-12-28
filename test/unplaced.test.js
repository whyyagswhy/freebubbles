import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs, { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { join } from 'node:path'
import test from 'node:test'
import { saveAccess } from '../src/access.js'
import { formatOutput } from '../src/output.js'
import { People } from '../src/people.js'
import { OpenBubbles } from '../src/provider.js'
import { act } from '../src/send.js'
import { invoke, tools } from '../src/tools.js'
import { indexReplies } from '../src/unplaced.js'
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

test('an import makes the index of senders, and works when it cannot', { timeout: 40000 }, async t => {
  const provider = await open(t)
  const indexed = () => Boolean(provider.db.prepare("SELECT 1 FROM sqlite_schema WHERE type='index' AND name='by_sender'").get())
  const search = () => provider.messages({ query: 'text', from: [ann], limit: 5 }).messages.map(m => m.id)
  provider.db.exec('CREATE TABLE by_sender (taken)')
  icloud([record(1)], [item('older', 'chat1', 9), item('newer', 'chat1', 8)])
  await provider.syncHistory()
  assert.equal(indexed(), false)
  assert.deepEqual(search(), ['newer', 'older'])
  provider.db.exec('DROP TABLE by_sender')
  await update(provider)
  assert.equal(indexed(), true)
  assert.deepEqual(search(), ['newer', 'older'])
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

test('an offline group rename updates lookup and sends without changing the audience', { timeout: 40000 }, async t => {
  const provider = await open(t)
  const call = (name, input) => invoke(provider, tools.find(tool => tool.name === name), input, { access: 'send' })
  const rename = (name, minutes) => event(name, 'chat1', minutes, { event: 'rename_message', data: { name } })
  const history = [item('first post', 'chat1', 60)]
  const sync = (title, ...events) => {
    history.push(...events)
    icloud([record(1, { title })], history)
    return update(provider)
  }
  await sync('Team')
  const changed = rename('Project', 30)
  assert.equal((await sync('Project', changed)).imported_events, 1)
  provider.record(live(changed.id, 1, 30, { event: 'rename_message', time: changed.time, name: 'Project', parts: undefined }))
  const old = await call('read_chat', { chat: 'Team' }).then(r => r.name, e => e.code)
  const sent = await call('send_message', { to: group(1), text: 'After the rename' })
  assert.deepEqual([old, sent.state, pushes().map(p => [p.group_name, p.group_id, p.participants])],
    ['not_found', 'sent', [['Project', guid(1), [ann, bo]]]])
  assert.equal((await call('read_chat', { chat: 'Project' })).chat, group(1))
  assert.deepEqual((await call('list_chats', { query: 'Project' })).chats.map(c => c.name), ['Project'])

  await sync('Outdated', rename('Outdated', 40))
  await sync('Snapshot only')
  await sync('Tied', { ...rename('Tied', 30), time: changed.time })
  assert.equal((await call('read_chat', { chat: group(1) })).name, 'Project')
  provider.record(live('recent post', 1, 25, { title: 'Current' }))
  await sync('Earlier', rename('Earlier', 27))
  assert.equal((await call('read_chat', { chat: group(1) })).name, 'Current')
  const picnic = rename('Picnic', 23)
  await sync('Picnic', picnic)
  assert.equal((await call('read_chat', { chat: 'Picnic' })).chat, group(1))
  provider.record(live('delayed post', 1, 24, { title: 'Current', members: [ann, cy] }))
  provider.record(live(picnic.id, 1, 23, { event: 'rename_message', time: picnic.time, name: 'Picnic', parts: undefined }))
  assert.equal((await call('read_chat', { chat: group(1) })).name, 'Picnic')
  assert.equal((await call('send_message', { to: 'Picnic', text: 'After the delayed post' })).state, 'sent')
  assert.equal(pushes().at(-1).group_name, 'Picnic')
  assert.deepEqual(pushes().at(-1).participants, [ann, cy])
  provider.record(live('newest', 1, 10, { event: 'rename_message', name: 'Weekend', parts: undefined }))
  await sync('Delayed', rename('Delayed', 20))
  assert.equal((await call('send_message', { to: 'Weekend', text: 'After the live rename' })).state, 'sent')
  assert.equal(pushes().at(-1).group_name, 'Weekend')
})

test('empty iCloud roster: a newer exact-key outsider stops group sends across restart', { timeout: 40000 }, async t => {
  let provider = await open(t)
  const send = (to, text) => invoke(provider, tools.find(tool => tool.name === 'send_message'), { to, text }, { access: 'send' })
  const sent = async (to, text, members, id, name) => {
    const before = pushes().length
    assert.equal((await send(to, text)).state, 'sent')
    assert.deepEqual(pushes().slice(before).map(p => [p.participants, p.group_id, p.group_name]), [[members, id, name]])
  }
  const blocked = async text => {
    const before = pushes().length
    const result = await send(group(1), text).then(r => r.state, e => e.code)
    assert.deepEqual([result, pushes().slice(before).map(p => p.participants)], ['members_unknown', []])
  }
  provider.record(live('live', 1, 60))
  icloud([record(1)], [])
  await provider.syncHistory()
  await sent(group(1), 'Before the import', [ann, bo], guid(1), undefined)

  provider.record(live('renamed', 1, 50, { event: 'rename_message', parts: undefined, name: 'Weekend' }))
  const empty = record(1, { members: [], title: 'Weekend' })
  const older = item('older outsider', 'chat1', 70, { sender: cy })
  const known = [older, item('in the group', 'chat1', 30)]
  icloud([empty, record(1, { group_id: guid(1).toLowerCase() })], known)
  await update(provider)
  await sent('Weekend', 'After the rename', [ann, bo], guid(1), 'Weekend')

  const outsider = item('newer outsider', 'chat1', 20, { sender: cy })
  icloud([], [...known, outsider])
  await update(provider)
  assert.equal(provider.locate(outsider.id).chat, group(1))
  await blocked('Do not send to the old group')
  provider.engine.close()
  provider.db.close()
  provider = await connect(t)
  await update(provider)
  await blocked('Still blocked after restart')

  const count = pushes().length
  assert.equal((await send(ann, 'Direct message')).state, 'sent')
  assert.deepEqual(pushes().slice(count).map(p => p.participants), [[ann]])

  provider.record(live('new live membership', 1, 10, { sender: cy, members: [ann, cy] }))
  await sent('Weekend', 'Send to the confirmed members', [ann, cy], guid(1), 'Weekend')
  icloud([empty], [...known, outsider, item('late older record', 'chat1', 15, { sender: bo })])
  await update(provider)
  await sent('Weekend', 'An older message changes nothing', [ann, cy], guid(1), 'Weekend')
})

test('empty iCloud roster: the chat record can arrive after the exact-key outsider', { timeout: 40000 }, async t => {
  const provider = await open(t)
  provider.record(live('live', 1, 60, { time: '2025-05-01T12:01:20.000Z' }))
  const messages = [item('newer outsider', 'chat1', 20, { sender: cy, time: '2025-05-01T12:01:21.000Z' })]
  icloud([record(1)], messages)
  await provider.syncHistory()
  icloud([record(1, { members: [] })], messages)
  assert.equal((await update(provider)).imported_messages, 0)
  await refused(provider)
  assert.equal(pushes().length, 0)

  provider.record(live('same-minute recovery', 1, 20, { time: '2025-05-01T12:01:22.000Z' }))
  await update(provider)
  assert.equal((await act(context(provider), 'send', { to: group(1), text: 'Membership confirmed' })).state, 'sent')
  assert.deepEqual(pushes().map(p => p.participants), [[ann, bo]])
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
  provider.record(live('edited', 1, 20))
  assert.deepEqual(cli('search', 'text edited').messages.map(({ id }) => id), ['edited'])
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

const refused = provider => assert.rejects(act(context(provider), 'send', { to: group(1), text: crypto.randomUUID() }), { code: 'members_unknown' })
const removal = (id, chat, minutes) => event(id, chat, minutes, { event: 'change_participants', data: { removed: [bo] } })

test('a join that may be from another group does not cancel a known removal', { timeout: 40000 }, async t => {
  const provider = await open(t)
  provider.record(live('live', 1, 60, { members: [ann, bo, cy] }))
  const messages = [removal('removed', 'chat1', 20), event('joined', 'shared', 10, { event: 'change_participants', data: { added: [bo] } })]
  icloud([record(1, { members: [ann, bo, cy], old_keys: ['shared'] }), record(2, { members: [ann, cy], old_keys: ['shared'] })], messages)
  await provider.syncHistory()
  assert.equal(places(provider).joined, 'history:shared')
  await refused(provider)
})

test('a live message without a group ID keeps its own list of people', { timeout: 40000 }, async t => {
  for (const early of [true, false]) {
    const provider = await open(t)
    const copy = live('copy', 1, 30, { members: [ann, cy], conversation: undefined })
    icloud([record(1, { old_keys: ['former'] })], [item('copy', 'former', 30)])
    if (early) provider.record(copy)
    await provider.syncHistory()
    if (!early) provider.record(copy)
    await update(provider)
    const { chat } = provider.locate('copy')
    assert.match(chat, /^group:[0-9a-f]{64}$/)
    assert.deepEqual(provider.chat(chat).members, [ann, cy])
  }
})

test('a removal that arrives live without a group ID still stops sends', { timeout: 40000 }, async t => {
  const provider = await open(t)
  const members = [ann, bo, cy]
  provider.record(live('live', 1, 60, { members }))
  icloud([record(1, { members, old_keys: ['former'] })], [removal('removed', 'former', 20)])
  await provider.syncHistory()
  await refused(provider)
  provider.record(live('removed', 1, 20, { event: 'change_participants', parts: undefined, conversation: undefined, members, participants: [ann, cy, me], group_version: 2 }))
  await update(provider)
  await refused(provider)
})

test('history that only a proof put in a group stops sends, but does not change who gets them', { timeout: 40000 }, async t => {
  for (const [key, people] of [['former', [ann, bo]], ['CHAT1', [ann, bo]], ['former', [ann, cy]]]) {
    const provider = await open(t)
    icloud([record(1, { members: people, old_keys: ['former'] })], [])
    await provider.syncHistory()
    provider.record(live('live', 1, 60, { members: [ann, cy] }))
    icloud([], [event('joined', key, 20, { event: 'change_participants', data: { added: ['tel:+15550100004'] } }), item('newer', 'chat1', 10)])
    await update(provider)
    assert.equal(places(provider).joined, group(1))
    assert.deepEqual(provider.chat(group(1)).members, [ann, cy])
    await refused(provider)
  }
})

test('a send stops when a placed message is from someone whom no list names', { timeout: 40000 }, async t => {
  const provider = await open(t)
  icloud([record(1)], [item('question', 'chat1', 90)])
  await provider.syncHistory()
  provider.record(live('live', 1, 60))
  icloud([], [item('question', 'chat1', 90), item('answer', 'former', 10, { sender: cy, reply_to: 'question' })])
  await update(provider)
  assert.equal(places(provider).answer, group(1))
  await refused(provider)
})

test('a message that arrives after its own edit or unsend does not bring the old text back', { timeout: 40000 }, async t => {
  for (const [kind, parts, text] of [['edit', [{ type: 'text', idx: 0, text: 'revised' }], 'revised'], ['unsend', undefined, null]]) {
    const provider = await open(t)
    const after = provider.latest()
    icloud([record(1, { old_keys: ['former'] })], [item('original', 'former', 20)])
    await provider.syncHistory()
    provider.record(live('change', 1, 19, { event: kind, target: 'original', part: 0, parts }))
    const first = provider.arrivals({ after, limit: 10 })
    assert.deepEqual(first.messages, [])
    provider.record(live('original', 1, 20))
    const arrival = provider.arrivals({ after: first.cursor, limit: 10 })
    assert.deepEqual(arrival.messages.map(m => [m.id, m.text]), [['original', text]])
    await update(provider)
    await provider.syncHistory()
    assert.equal(provider.message(provider.locate('original')).text, text)
    provider.record(live('original', 1, 20))
    assert.deepEqual(provider.arrivals({ after: arrival.cursor, limit: 10 }).messages, [])
  }
})

test('a reaction that was taken back stays away, whatever order iCloud brings the two in', { timeout: 40000 }, async t => {
  const provider = await open(t)
  const reaction = (id, minutes, name) => item(id, 'chat1', minutes, { kind: 'reaction', sender: bo, reaction: name, reply_to: 'liked' })
  const messages = [item('liked', 'chat1', 70), reaction('taken back', 40, '-like')]
  icloud([], messages)
  await provider.syncHistory()
  icloud([record(1)], [...messages, reaction('like', 50, 'like')])
  await update(provider)
  assert.deepEqual(provider.message(provider.locate('liked')).reactions, [])
})

test('a chat of old messages goes away with its last message', { timeout: 40000 }, async t => {
  const provider = await open(t)
  icloud([], [item('only', 'former', 20)])
  await provider.syncHistory()
  provider.record(live('only', 1, 20))
  for (const run of [() => {}, update, box => box.syncHistory()]) {
    await run(provider)
    assert.deepEqual(provider.db.prepare("SELECT id FROM chats WHERE id GLOB 'history:*'").all(), [])
  }
})

test('a catch-up that finds nothing new does not read the whole store', { skip: process.platform !== 'linux', timeout: 40000 }, async t => {
  const provider = await open(t)
  icloud([record(1)], [item('known', 'chat1', 9), item('lost', 'gone', 8)])
  await provider.syncHistory()
  provider.db.prepare(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 22000)
    INSERT INTO messages (id, chat, sender, time, reply_to, content)
      SELECT 'many ' || i, ?, ?, ?, iif(i=1, 'lost', NULL), json_object('filler', printf('%.3000c', 'x')) FROM n`)
    .run(group(1), ann, minutesAgo(5))
  const { size } = provider.db.prepare('SELECT page_count * page_size size FROM pragma_page_count, pragma_page_size').get()
  const bytes = () => Number(/^rchar: (\d+)/.exec(readFileSync('/proc/self/io', 'utf8'))[1])
  const before = bytes()
  await update(provider)
  const read = bytes() - before
  assert.ok(read < size / 2, `${read} bytes read from a store of ${size}`)
  assert.equal(places(provider).lost, group(1), 'an answer to an old message still proves its group')
})

// Runs in the receiver and in its import worker. Notes how many bytes the thread reads while it holds the write lock.
const watchLock = out => `import { appendFileSync, readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
const bytes = () => Number(/^rchar: (\\d+)/.exec(readFileSync('/proc/thread-self/io', 'utf8'))[1])
const { exec } = DatabaseSync.prototype
let before
DatabaseSync.prototype.exec = function (sql) {
  exec.call(this, sql)
  if (sql === 'BEGIN IMMEDIATE') before = bytes()
  if (sql === 'COMMIT') appendFileSync(${JSON.stringify(out)}, bytes() - before + '\\n')
}`

test('a catch-up reads old messages before it takes the write lock, with and without the index of senders', { skip: process.platform !== 'linux', timeout: 60000 }, async t => {
  const provider = await open(t)
  const count = 2000, size = 3000
  icloud([record(1)], Array.from({ length: count }, (_, i) => item(`lost ${i}`, `gone ${i % 7}`, 9, { text: 'x'.repeat(size), ...(i % 5 === 0 && i && { reply_to: `lost ${i - 1}` }) })))
  await provider.syncHistory()
  const before = places(provider)
  provider.engine.close()
  const [watch, sync, out] = ['watch.mjs', 'sync.mjs', 'locked'].map(name => join(process.env.HOME, name))
  writeFileSync(watch, watchLock(out))
  writeFileSync(sync, `import { OpenBubbles } from ${JSON.stringify(new URL('../src/provider.js', import.meta.url).href)}
    const provider = new OpenBubbles(); await provider.connect(); const { imported_messages } = await provider.syncHistory({ changes: true })
    provider.engine.close(); provider.db.close(); console.log(imported_messages)`)
  const catchUp = () => {
    writeFileSync(out, '')
    const child = spawnSync(process.execPath, ['--import', watch, sync], { encoding: 'utf8', timeout: 20000 })
    assert.deepEqual([child.status, child.stdout], [0, '0\n'], child.stderr)
    assert.deepEqual(places(provider), before)
    return Math.max(...lines(out).map(Number))
  }
  assert.ok(catchUp() < count * size / 10)
  provider.db.exec('DROP INDEX by_sender; CREATE TABLE by_sender (taken)')
  assert.ok(catchUp() < count * size / 10)
})

test('a live message that comes while a catch-up starts does not keep older messages out', { timeout: 40000 }, async t => {
  const provider = await open(t)
  icloud([record(1)], [])
  await provider.syncHistory()
  provider.db.exec('DELETE FROM messages; DELETE FROM import_state')
  icloud([record(1)], [item('older', 'chat1', 90)])
  const catchUp = update(provider)
  provider.record(live('newer', 1, 1))
  await catchUp
  assert.deepEqual(places(provider), { newer: group(1), older: group(1) })
})

test('an import works when the index of replies cannot be made', { timeout: 40000 }, async t => {
  const provider = await open(t)
  provider.db.exec('CREATE TABLE by_reply (taken)')
  icloud([record(1)], [item('known', 'chat1', 9), item('answer', 'gone', 8, { reply_to: 'known' })])
  await provider.syncHistory()
  await update(provider)
  assert.deepEqual(places(provider), { answer: group(1), known: group(1) })
  provider.db.exec('DROP TABLE by_reply')
  await update(provider)
  assert.ok(provider.db.prepare("SELECT 1 FROM sqlite_schema WHERE type='index' AND name='by_reply'").get())
})

test('the index of replies does not take the last space of a disk', async t => {
  const { db } = await open(t)
  const made = () => Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE name='by_reply'").get())
  t.after(syncBuiltinESMExports)
  const disk = t.mock.method(fs, 'statfsSync', () => ({ bavail: 2, bsize: 4096 }))
  syncBuiltinESMExports()
  indexReplies(db)
  assert.equal(made(), false)
  disk.mock.restore()
  syncBuiltinESMExports()
  indexReplies(db)
  assert.equal(made(), true)
})

test('messages stay in their group when iCloud no longer has its chat record', { timeout: 40000 }, async t => {
  const provider = await open(t)
  const messages = [item('old', 'chat1', 90), removal('removed', 'chat1', 80), item('to one person', 'person', 70)]
  icloud([record(1), { id: ann, keys: ['person'], members: [ann] }], messages)
  await provider.syncHistory()
  icloud([], [...messages, item('next', 'chat1', 10)])
  for (const run of [box => box.syncHistory(), update]) {
    await run(provider)
    assert.deepEqual(places(provider), { next: group(1), old: group(1), removed: group(1), 'to one person': ann })
  }
})

test('a send that is confirmed after the import brought it goes to its group, and shows where its key belongs', { timeout: 40000 }, async t => {
  const provider = await open(t)
  provider.record(live('live', 1, 60))
  provider.db.prepare("INSERT INTO proposals (id, action, expires, state, result) VALUES ('request', ?, ?, 'unknown', ?)").run(
    JSON.stringify({ kind: 'send', chat: group(1), text: 'text sent', sender: me, destination: { id: group(1), title: 'Group', members: [ann, bo] } }),
    Date.now() + 300000, JSON.stringify({ message: 'sent', chat: group(1) }))
  icloud([], [item('sent', 'former', 1, { sender: 'me' }), item('beside it', 'former', 5)])
  await provider.syncHistory()
  assert.equal(places(provider).sent, 'history:former')
  provider.record({ event: 'send_confirm', uuid: 'sent', ok: true })
  await update(provider)
  assert.deepEqual(places(provider), { 'beside it': group(1), live: group(1), sent: group(1) })
})

test('a chat of old messages never counts as unread, because it cannot be marked as read', { timeout: 40000 }, async t => {
  const provider = await open(t)
  icloud([], [item('edited', 'former', 20)])
  await provider.syncHistory()
  provider.record(live('edit', 1, 19, { event: 'edit', target: 'edited', part: 0 }))
  const unread = options => provider.listChats({ limit: 9, offset: 0, ...options }).chats.filter(({ id, unread }) => id === 'history:former' && unread)
  assert.deepEqual([unread({}), unread({ unread: true })], [[], []])
})

const direct = (id, minutes, data) => live(id, 1, minutes, { members: [ann], isGroup: false, conversation: undefined, ...data })
const fromCloud = (id, minutes, data) => item(id, 'direct', minutes, { direct: ann, ...data })
const inDirect = (...messages) => icloud([{ id: ann, keys: ['direct'], members: [ann] }], messages)
function unreadIn(provider, chat = ann) {
  const listed = provider.listChats({ unread: true, limit: 9, offset: 0 }).chats.find(({ id }) => id === chat)
  assert.equal(provider.listChats({ limit: 9, offset: 0 }).chats.find(({ id }) => id === chat).unread, listed?.unread ?? 0)
  return listed ? [...provider.unreadMessages(listed)].map(({ id }) => id).toReversed() : []
}

test('a text that a first import or a catch-up brings is not unread, and leaves earlier unread ones unread', { timeout: 40000 }, async t => {
  const provider = await open(t)
  provider.record(direct('early', 90))
  provider.record(direct('answer', 80, { sender: 'me' }))
  provider.record(direct('waiting', 60))
  inDirect(fromCloud('years ago', 999999), fromCloud('missed', 50))
  await provider.syncHistory()
  assert.deepEqual(unreadIn(provider), ['waiting'])
  provider.record(direct('next', 40))
  const store = [fromCloud('years ago', 999999), fromCloud('missed', 50), fromCloud('waiting', 60), fromCloud('late', 70), fromCloud('missed again', 30)]
  inDirect(...store)
  const cursor = provider.latest()
  await update(provider)
  assert.deepEqual(unreadIn(provider), ['waiting', 'next'])
  assert.deepEqual(provider.arrivals({ after: cursor, limit: 9 }).messages, [])
  provider.db.close()
  const again = await connect(t)
  await update(again)
  assert.deepEqual(unreadIn(again), ['waiting', 'next'])
  again.record(direct('missed again', 30))
  assert.deepEqual(unreadIn(again), ['waiting', 'next', 'missed again'], 'it also arrived live')
})

test('an import still shows that the owner read or answered, and marking the chat read covers what it brought', { timeout: 40000 }, async t => {
  const provider = await open(t)
  const imported = []
  const receive = async (id, minutes, next) => {
    provider.record(direct(id, minutes))
    imported.push(next)
    inDirect(...imported)
    await update(provider)
    return unreadIn(provider)
  }
  assert.deepEqual(await receive('one', 60, fromCloud('missed', 50)), ['one'])
  provider.record(direct('missed', 49, { event: 'message_read_on_device', parts: undefined }))
  assert.deepEqual(unreadIn(provider), [])
  assert.deepEqual(await receive('two', 45, fromCloud('typed on the phone', 40, { sender: 'me' })), [])
  assert.deepEqual(await receive('three', 30, fromCloud('missed later', 20)), ['three'])
  assert.equal((await act(context(provider), 'mark-read', { chat: ann })).state, 'sent')
  assert.deepEqual([unreadIn(provider), pushes().at(-1).target], [[], 'missed later'])
})

test('an update keeps the unread messages as they were, and only later imports leave earlier ones unread', { timeout: 40000 }, async t => {
  const provider = await open(t)
  provider.record(direct('hidden', 90))
  const imported = [fromCloud('old import', 80)]
  inDirect(...imported)
  await provider.syncHistory()
  provider.record(direct('waiting', 70))
  provider.db.exec('DELETE FROM import_ranges') // An earlier version does not save these.
  provider.db.close()
  const updated = await connect(t)
  assert.deepEqual(unreadIn(updated), ['waiting'])
  imported.push(fromCloud('new import', 60), fromCloud('late', 85))
  inDirect(...imported)
  await update(updated)
  assert.deepEqual(unreadIn(updated), ['waiting'])
  for (const n of [1, 2]) updated.record(direct(`edit ${n}`, 50 - n, { event: 'edit', target: 'old import', part: 0 }))
  await updated.syncHistory()
  assert.deepEqual(unreadIn(updated), ['waiting'])
  updated.record(direct('next', 1))
  assert.deepEqual(unreadIn(updated), ['waiting', 'next'])
})

test('an imported text that is edited or unsent stays out of the unread ones until it arrives live', { timeout: 40000 }, async t => {
  const provider = await open(t)
  provider.record(direct('waiting', 60))
  inDirect(fromCloud('edited', 50), fromCloud('unsent', 45), fromCloud('last', 30))
  await provider.syncHistory()
  provider.record(direct('edit', 49, { event: 'edit', target: 'edited', part: 0 }))
  provider.record(direct('unsend', 44, { event: 'unsend', target: 'unsent', part: 0, parts: undefined }))
  provider.record(direct('edit waiting', 43, { event: 'edit', target: 'waiting', part: 0 }))
  assert.deepEqual(unreadIn(provider), ['waiting'])
  assert.equal(provider.message(provider.locate('edited')).from_import, undefined)
  provider.record(direct('edited', 50))
  assert.deepEqual(unreadIn(provider), ['waiting', 'edited'])
})

test('wait returns an edited import once, when the original arrives live', { timeout: 40000 }, async t => {
  const provider = await open(t)
  const wait = after => invoke(provider, tools.find(tool => tool.name === 'wait_for_messages'), { chat: ann, after, timeout: 0 })
  inDirect(fromCloud('older', 90), fromCloud('original', 50))
  await provider.syncHistory()
  const history = await wait(0)
  assert.deepEqual(history.messages, [])
  for (const n of [1, 2]) provider.record(direct(`revision ${n}`, 50 - n, { event: 'edit', target: 'original', part: 0 }))
  assert.deepEqual(unreadIn(provider), [])
  assert.deepEqual((await wait(0)).messages, [])
  const original = direct('original', 50)
  provider.record(original)
  assert.deepEqual(unreadIn(provider), ['original'])
  const arrival = await wait(history.cursor)
  assert.deepEqual(arrival.messages.map(({ id, text, edited }) => [id, text, edited]), [['original', 'text revision 2', true]])
  provider.record(original)
  assert.deepEqual((await wait(arrival.cursor)).messages, [])
  assert.deepEqual(cli('search', 'revision 2').messages.map(m => m.id), ['original'])
})

test('a leave that came before the chat record does not let an old record bring back who left', { timeout: 40000 }, async t => {
  const provider = await open(t)
  const dan = 'tel:+15550100004'
  provider.record(live('all', 1, 90, { members: [ann, bo, cy, dan] }))
  provider.record(live('dan left', 1, 60, { event: 'change_participants', parts: undefined, members: [ann, bo, cy, dan], participants: [ann, bo, cy, me], group_version: 2 }))
  const messages = [event('cy left', 'chat1', 45, { event: 'change_participants', data: { removed: [cy] } })]
  icloud([], messages)
  await provider.syncHistory()
  icloud([record(1, { members: [ann, bo, dan] })], [...messages, item('newer', 'chat1', 10)])
  await update(provider)
  assert.deepEqual(provider.chat(group(1)).members, [ann, bo, cy])
  await refused(provider)
})

test('a chat whose only message moves to its group stays when the same import brings older messages for it', { timeout: 40000 }, async t => {
  const provider = await open(t)
  for (const sender of [ann, bo]) provider.record({ ...live(`moved ${sender}`, 1, 20), sender, members: [sender], isGroup: false, conversation: undefined })
  icloud([record(1)], [item(`moved ${ann}`, 'chat1', 20), item(`moved ${bo}`, 'chat1', 20, { sender: bo }), item('older', ann.slice(4), 60, { direct: ann })])
  await provider.syncHistory()
  assert.deepEqual(places(provider), { [`moved ${ann}`]: group(1), [`moved ${bo}`]: group(1), older: ann })
  assert.throws(() => provider.chat(bo), /exact chat ID/, 'an empty chat goes')
})

// The iPhone's answer to an SMS and "Notify Anyway" come with the ID of the message they are about. The engine also has a type for
// a cancelled scheduled message that would.
const about = (id, minutes) => ({
  sms_confirm_sent: { event: 'sms_confirm_sent', id, ok: true, sender: 'me', members: [me], isGroup: false, time: minutesAgo(minutes), ack: `answer-${id}` },
  notify_anyways: { event: 'notify_anyways', id, sender: ann, members: [ann], isGroup: false, time: minutesAgo(minutes), ack: `answer-${id}` },
  unschedule: live(id, 5, minutes, { event: 'unschedule', parts: undefined, sender: 'me' })
})
const rows = (provider, table) => provider.db.prepare(`SELECT id, chat FROM ${table} WHERE id<>'first' ORDER BY id`).all().map(({ id, chat }) => [id, chat])

test('a message whose ID a live event also has is imported and placed like its neighbours, whichever comes first', { timeout: 60000 }, async t => {
  for (const [kind, frame] of Object.entries(about('original', 19))) for (const early of [true, false]) {
    const label = `${kind} ${early ? 'first' : 'last'}`
    const provider = await open(t)
    const messages = [item('original', 'former', 20), item('beside it', 'former', 25),
      item('loved', 'former', 18, { kind: 'reaction', reaction: 'love', reply_to: 'original', sender: bo })]
    icloud([], messages.slice(0, 1))
    if (early) assert.equal(provider.record(frame), true, label)
    await provider.syncHistory()
    if (!early) assert.equal(provider.record(frame), true, label)
    const [[, eventChat]] = rows(provider, 'events')
    const check = (chat, reaction, ...ids) => {
      assert.deepEqual(rows(provider, 'messages'), ids.map(id => [id, chat]), label)
      assert.deepEqual(rows(provider, 'events'), [['original', eventChat]], label)
      assert.equal(provider.message(provider.locate('original')).reactions[0]?.reaction, reaction, label)
    }
    check('history:former', undefined, 'original')
    assert.equal(provider.record(frame), false, label)
    icloud([], messages)
    await update(provider)
    check('history:former', 'love', 'beside it', 'loved', 'original')
    provider.record(live('laughed', 1, 10, { event: 'react', target: 'original', part: 0, reaction: 'laugh', enable: true, parts: undefined, sender: bo }))
    await update(provider)
    check(group(1), 'laugh', 'beside it', 'laughed', 'loved', 'original')
  }
})

test('when iCloud names the chat later, only the message goes there and not the event whose ID it shares', { timeout: 40000 }, async t => {
  const provider = await open(t)
  icloud([], [item('original', 'former', 20)])
  provider.record(about('original', 19).sms_confirm_sent)
  await provider.syncHistory()
  icloud([record(1, { keys: ['former', guid(1)] })], [item('original', 'former', 20)])
  await update(provider)
  assert.deepEqual([rows(provider, 'messages'), rows(provider, 'events')], [[['original', group(1)]], [['original', me]]])
})

test('an old message does not make the live event whose ID it shares count as newer history, which would stop sends', { timeout: 40000 }, async t => {
  const provider = await open(t)
  provider.record(live('live', 1, 60))
  provider.record({ ...about('original', 19).unschedule, conversation: guid(1) })
  icloud([record(1, { members: [ann, bo, cy] })], [item('original', 'chat1', 90)])
  await provider.syncHistory()
  assert.deepEqual(rows(provider, 'messages'), [['live', group(1)], ['original', group(1)]])
  assert.equal((await act(context(provider), 'send', { to: group(1), text: 'hello' })).state, 'sent')
})

test('a chat that loses its live message stays for an older one whose ID a live event also has', { timeout: 40000 }, async t => {
  const provider = await open(t)
  provider.record({ ...live('moved', 1, 20), members: [ann], isGroup: false, conversation: undefined })
  provider.record(about('older', 59).notify_anyways)
  icloud([record(1)], [item('moved', 'chat1', 20), item('older', ann.slice(4), 60, { direct: ann })])
  await provider.syncHistory()
  assert.deepEqual(rows(provider, 'messages'), [['moved', group(1)], ['older', ann]])
  assert.deepEqual(rows(provider, 'events'), [['older', ann]])
})

test('a store that an earlier build of this version opened still imports', { timeout: 40000 }, async t => {
  const provider = await open(t)
  provider.db.exec('DROP TABLE import_loose; CREATE TABLE import_loose (id TEXT PRIMARY KEY, key TEXT, live INTEGER, exact TEXT)')
  icloud([], [item('old', 'former', 20)])
  await provider.syncHistory()
  assert.deepEqual(places(provider), { old: 'history:former' })
})

test('a join under an ID in another letter case does not change who gets a send, also when the record comes later', { timeout: 40000 }, async t => {
  const provider = await open(t)
  provider.record(live('live', 1, 60, { members: [ann, cy] }))
  const messages = [event('joined', 'CHAT1', 20, { event: 'change_participants', data: { added: [bo], removed: [cy] } })]
  icloud([], messages)
  await provider.syncHistory()
  icloud([record(1)], messages)
  await update(provider)
  assert.equal(places(provider).joined, group(1))
  assert.deepEqual(provider.chat(group(1)).members, [ann, cy])
  await refused(provider)
})

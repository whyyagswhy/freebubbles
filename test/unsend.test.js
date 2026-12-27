import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { append } from '../src/data.js'
import { OpenBubbles } from '../src/provider.js'
import { isolate, liveFixture } from './support.js'

const me = 'mailto:me@example.invalid'
const ann = 'mailto:ann@example.invalid'
const bo = 'tel:+15550100001'
const at = n => new Date(Date.UTC(2026, 0, 2) + n * 1000).toISOString()
const text = (text, idx = 0) => ({ type: 'text', idx, text })
const photo = idx => ({ type: 'attachment', idx, name: 'photo.png', mime: 'image/png', uti: 'public.png', size: 3, source: { inline: 'YWJj' } })
const frame = (event, id, n, data) => ({ event, id, sender: ann, members: [ann], own: me, isGroup: false, time: at(n), ack: 'ack ' + id, ...data })
const inGroup = { members: [ann, bo], isGroup: true, conversation: '0A1B2C3D-0000-4000-8000-000000000001' }
const message = data => frame('message', 'taken back', 1, { service: 'imessage', parts: [text('first secret')], ...data })
// The engine names no chat for these two, so for a group too they come as if from the sender alone.
const edit = data => frame('edit', 'edit', 2, { target: 'taken back', part: 0, parts: [text('second secret')], ...data })
const unsend = data => frame('unsend', 'unsend', 3, { target: 'taken back', part: 0, ...data })
const orders = ([first, ...rest]) => first ? orders(rest).flatMap(list => [...list, first].map((_, i) => list.toSpliced(i, 0, first))) : [[]]

function open(t) {
  const provider = new OpenBubbles()
  provider.handles = [me]
  t.after(() => { provider.engine.close(); if (provider.db.isOpen) provider.db.close() })
  return provider
}

function store(t, events) {
  isolate()
  const provider = open(t)
  for (const event of events) provider.record(event)
  return provider
}

const shown = provider => provider.message(provider.locate('taken back'))
const rows = provider => JSON.stringify(['messages', 'events', 'attachments'].map(table => provider.db.prepare('SELECT * FROM ' + table).all()))
const found = (provider, query) => provider.messages({ query, limit: 9 }).messages.length

function assertGone(provider) {
  const { text, unsent } = shown(provider)
  assert.deepEqual([text, unsent], [null, at(3)])
  assert.doesNotMatch(rows(provider), /secret/)
  assert.equal(found(provider, 'secret'), 0)
  assert.doesNotMatch(JSON.stringify([provider.listChats({ limit: 9, offset: 0 }), provider.arrivals({ after: 0, limit: 9 })]), /secret/)
}

test('an unsent text is gone in whatever order its message, edit and unsend arrive, and when they come again', t => {
  for (const where of [{}, inGroup]) for (const events of orders([message(where), edit(), unsend()])) {
    const provider = store(t, events)
    assertGone(provider)
    for (const event of events) assert.equal(provider.record(event), false)
    provider.db.close()
    assertGone(open(t))
  }
})

test('events that the engine gives again in another order after a restart do not bring an unsent text back', t => {
  const sent = [message(inGroup), edit(), unsend()]
  for (const before of orders(sent)) for (const stored of [1, 2, 3]) {
    const provider = store(t, before.slice(0, stored))
    provider.db.close()
    const next = open(t)
    for (const event of before.toReversed()) next.record({ ...event, ack: 'again ' + event.id })
    assertGone(next)
    next.db.close()
  }
})

test('an early unsend takes back only the part it names of the message it names, and only for the one who wrote it', t => {
  for (const other of [{ sender: bo, members: [bo] }, { sender: 'me' }, { target: 'another' }, { target: 'TAKEN BACK' }]) {
    const provider = store(t, [unsend(other), message(inGroup)])
    assert.deepEqual([shown(provider).text, shown(provider).unsent], ['first secret', null])
  }
  const two = store(t, [unsend({ part: 1 }), message({ parts: [text('stays'), text(' secret', 1)] })])
  assert.equal(shown(two).text, 'stays')
  const later = store(t, [message({ parts: [text('stays'), text(' secret', 1)] }), unsend({ part: 1 }), edit({ parts: [text('changed')] })])
  assert.equal(shown(later).text, 'changed')
})

test('an early unsend also takes back a photo and an own message that is confirmed late', t => {
  const provider = store(t, [unsend({ part: 1 }), message({ parts: [text('caption'), photo(1)] })])
  assert.deepEqual([shown(provider).text, shown(provider).files], ['caption', []])
  assert.equal(provider.db.prepare('SELECT count(*) n FROM attachments').get().n, 0)

  const own = store(t, [unsend({ sender: 'me' })])
  own.db.prepare("INSERT INTO proposals VALUES ('one', ?, ?, 'sending', ?)").run(
    JSON.stringify({ kind: 'send', chat: ann, text: 'first secret', sender: me, destination: { id: ann, title: ann, members: [ann] } }),
    Date.parse(at(301)), JSON.stringify({ message: 'taken back' }))
  assert.equal(own.record({ event: 'send_confirm', uuid: 'taken back', ok: true }), true)
  assert.deepEqual([shown(own).text, shown(own).unsent, own.proposal('one').state], [null, at(3), 'accepted'])
})

async function connected(t) {
  const provider = new OpenBubbles()
  t.after(() => { provider.engine.close(); if (provider.db.isOpen) provider.db.close() })
  await provider.connect()
  return provider
}

function fixture(t) {
  const home = liveFixture(t)
  process.env.FAKE_ICLOUD = join(home, 'icloud')
  process.env.FAKE_EVENTS = join(home, 'events')
  writeFileSync(process.env.FAKE_EVENTS, '[]')
}

test('an old message that was taken back before the import brought it stays away', { timeout: 60000 }, async t => {
  fixture(t)
  const item = (id, data) => ({ kind: 'message', id, chat: ann, direct: ann, sender: ann, time: at(1), text: 'first secret', ...data })
  const file = { id: 'file', part: 0 }
  writeFileSync(process.env.FAKE_ICLOUD, JSON.stringify({ chats: [{ id: ann, keys: [ann], members: [ann] }],
    messages: [item('taken back'), item('kept', { text: 'stays' }), item('photo', { text: 'caption', files: [file] }), item('by another', { sender: bo })],
    files: [{ record: 'record', id: 'file', name: 'photo.png', mime: 'image/png', size: 3 }] }))
  const provider = await connected(t)
  provider.record(unsend())
  provider.record(unsend({ id: 'unsend photo', target: 'photo' }))
  provider.record(unsend({ id: 'unsend other', target: 'by another' }))
  const after = provider.latest()
  const texts = () => Object.fromEntries(provider.db.prepare("SELECT id, text FROM messages WHERE id<>'first' ORDER BY id").all().map(row => [row.id, row.text]))
  const expected = { 'by another': 'first secret', kept: 'stays', photo: 'caption', 'taken back': null }
  for (const run of [{}, { changes: true }, {}]) {
    await provider.syncHistory(run)
    assert.deepEqual(texts(), expected)
    assert.deepEqual([shown(provider).unsent, provider.message(provider.locate('photo')).files], [at(3), []])
    assert.equal(provider.message(provider.locate('by another')).unsent, null)
    assert.equal(provider.db.prepare('SELECT count(*) n FROM attachments').get().n, 0)
    assert.deepEqual(provider.arrivals({ after, limit: 9 }).messages, [])
  }
  assert.equal(found(provider, 'secret'), 1)
  provider.record(message())
  assert.deepEqual(texts(), expected)
  await provider.syncHistory()
  assert.deepEqual(texts(), expected)
})

test('what is stored already stays as it is through a connect, an import, a late confirmation and events given again', { timeout: 60000 }, async t => {
  fixture(t)
  const stored = ['live', 'imported', 'photo', 'own']
  const row = (id, data) => ({ id, chat: ann, sender: ann, time: at(1), text: 'first secret', content: { parts: [text('first secret')] }, ...data })
  const old = open(t)
  append(old.db, { chats: [{ id: ann, title: ann, members: [ann] }], messages: [row('live'), row('imported', { content: null }),
    row('photo', { content: null, files: [{ name: 'photo.png', mime: 'image/png', size: 3, part: 0 }] }), row('own', { sender: 'me' })] })
  old.db.exec("INSERT INTO attachments VALUES ('photo', 0, 'photo.png', 'image/png', null, 3, '{}')")
  const put = old.db.prepare("INSERT INTO events (id,kind,chat,sender,time,target,data) VALUES (?,'unsend',?,?,?,?,?)")
  for (const id of stored) put.run('unsend ' + id, ann, id === 'own' ? 'me' : ann, at(3), id, JSON.stringify({ part: 0 }))
  old.db.prepare("INSERT INTO proposals VALUES ('one', ?, ?, 'unknown', ?)").run(
    JSON.stringify({ kind: 'send', chat: ann, text: 'first secret', sender: me, destination: { id: ann, title: ann, members: [ann] } }), Date.parse(at(301)), JSON.stringify({ message: 'own' }))
  const state = ({ db }) => [db.prepare("SELECT * FROM messages WHERE id<>'first' ORDER BY id").all(), db.prepare('SELECT message, part, name, source FROM attachments').all()]
  const before = state(old)
  old.db.close()
  writeFileSync(process.env.FAKE_ICLOUD, JSON.stringify({ chats: [{ id: ann, keys: [ann], members: [ann] }],
    messages: ['imported', 'photo'].map(id => ({ kind: 'message', id, chat: ann, direct: ann, sender: ann, time: at(1), text: 'first secret', files: id === 'photo' ? [{ id: 'file', part: 0 }] : [] })),
    files: [{ record: 'record', id: 'file', name: 'photo.png', mime: 'image/png', size: 3 }] }))
  const provider = await connected(t)
  await provider.syncHistory()
  await provider.syncHistory({ changes: true })
  provider.record({ event: 'send_confirm', uuid: 'own', ok: true })
  provider.record(message({ id: 'live' }))
  provider.record(unsend({ id: 'unsend live', target: 'live' }))
  assert.deepEqual(state(provider), before)
  provider.record(unsend({ id: 'a new one', target: 'live' }))
  assert.equal(provider.message(provider.locate('live')).text, null)
})

test('file details that come later reach every part of an older message, but not a part that was taken back before its import', { timeout: 60000 }, async t => {
  fixture(t)
  const parts = id => [1, 2].map(part => ({ id: id + part, part }))
  const item = id => ({ kind: 'message', id, chat: ann, direct: ann, sender: ann, time: at(1), text: 'caption', files: parts(id) })
  const details = ({ id }) => ({ record: 'record ' + id, id, name: id + '.png', mime: 'image/png', size: 3 })
  const cloud = (ids, files) => writeFileSync(process.env.FAKE_ICLOUD, JSON.stringify({ chats: [{ id: ann, keys: [ann], members: [ann] }], messages: ids.map(item), files }))
  const older = ['missed', 'one of two']
  cloud(older, [])
  const provider = await connected(t)
  await provider.syncHistory()
  // An earlier version kept an unsend of part 1 that came before these messages, and applied one of the text that came after.
  const put = provider.db.prepare("INSERT INTO events (id,kind,chat,sender,time,target,data) VALUES (?,'unsend',?,?,?,?,'{\"part\":1}')")
  for (const id of older) put.run('unsend ' + id, ann, ann, at(3), id)
  provider.record(unsend({ id: 'unsend text', target: 'one of two' }))
  provider.record(unsend({ id: 'unsend new', target: 'new', part: 1 }))
  const files = id => provider.message(provider.locate(id)).files.map(({ part, name }) => [part, name])
  const saved = id => provider.db.prepare('SELECT part FROM attachments WHERE message=? ORDER BY part').all(id).map(({ part }) => part)
  const text = id => provider.message(provider.locate(id)).text
  cloud([...older, 'new'], [])
  await provider.syncHistory({ changes: true })
  assert.deepEqual([files('new'), saved('new')], [[[2, null]], []])
  cloud([...older, 'new'], [...older, 'new'].flatMap(parts).map(details))
  for (const run of [{ changes: true }, {}]) {
    await provider.syncHistory(run)
    assert.deepEqual([files('missed'), saved('missed'), text('missed')], [[[1, 'missed1.png'], [2, 'missed2.png']], [1, 2], 'caption'])
    assert.deepEqual([files('one of two').length, saved('one of two'), text('one of two')], [2, [1, 2], null])
    assert.deepEqual([files('new'), saved('new'), text('new')], [[[2, 'new2.png']], [2], 'caption'])
  }
})

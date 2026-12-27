import assert from 'node:assert/strict'
import test from 'node:test'
import { append, indexSenders } from '../src/data.js'
import { OpenBubbles, openProvider } from '../src/provider.js'
import { isolate } from './support.js'

function archive(t) {
  isolate(t)
  const store = openProvider('offline')
  t.after(() => store.db.close())
  append(store.db, {
    chats: ['z', 'b', 'a', 'c'].map(id => ({ id, title: id, members: [] })),
    messages: [
      ['c', '2026-01-01T00:00:00.000000001Z'],
      ['a', '2026-02-01T00:00:00Z'],
      ['c', '2026-01-01T00:00:00Z'],
      ['c', '2026-01-01T01:00:00+01:00'],
      ['c', null],
      ['c', '2025-12-31T23:59:59.999999999Z']
    ].map(([chat, time], i) => ({ id: String(i), sender: 'peer', chat, time, text: 'a%_' }))
  })
  return store
}

test('history and literal search page by instant, including ties and missing dates, without changing wait', t => {
  const store = archive(t)
  function pages(filter) {
    const seq = []
    let before
    do {
      const page = store.messages({ ...filter, before, limit: 2 })
      seq.push(...page.messages.map(m => m.seq))
      before = page.cursor
      assert.ok(seq.length <= 6)
    } while (before)
    return seq
  }
  assert.deepEqual(pages({ chat: 'c' }), [1, 4, 3, 6, 5])
  assert.deepEqual(pages({ query: 'A%_' }), [2, 1, 4, 3, 6, 5])
  assert.deepEqual(pages({ query: '_', chat: 'c' }), [1, 4, 3, 6, 5])
  assert.deepEqual(store.messages({ before: 999, limit: 2 }).messages.map(m => m.seq), [2, 1])
  assert.deepEqual(store.messages({ after: 2, limit: 5 }).messages.map(m => m.seq), [3, 4, 5, 6])
})

function explain(t, store, query) {
  const prepare = store.db.prepare.bind(store.db)
  const statements = []
  t.mock.method(store.db, 'prepare', sql => {
    statements.push(sql)
    return prepare(sql)
  })
  const result = query()
  const explained = kind => statements.flatMap(sql => prepare(`${kind} ${sql}`).all())
  return { result, plan: explained('EXPLAIN QUERY PLAN').map(r => r.detail).join('\n'),
    opcodes: explained('EXPLAIN').map(r => r.opcode) }
}

for (const [command, args] of [['read', {}], ['wait', { after: 1 }]]) {
  test(`${command} seeks to the requested chat instead of scanning unrelated rows`, t => {
    const store = archive(t)
    const { plan, result } = explain(t, store, () => store.messages({ chat: 'a', limit: 10, ...args }))
    assert.deepEqual(result.messages.map(m => m.seq), [2])
    assert.match(plan, /SEARCH m USING INDEX .*chat=\?/)
    assert.doesNotMatch(plan, /TEMP B-TREE/)
  })
}

for (const filter of [{ chat: 'c' }, { query: 'a%_' }, { query: 'a', from: ['peer'] }]) {
  test(`an older page starts at its place instead of reading every newer message: ${JSON.stringify(filter)}`, t => {
    const store = archive(t)
    const { plan, result } = explain(t, store, () => store.messages({ ...filter, before: 3, limit: 10 }))
    assert.deepEqual(result.messages.map(m => m.seq), [6, 5])
    assert.match(plan, /SEARCH m USING INDEX by_\w*time \((chat=\? AND )?<expr><\?\)/)
  })
}

test('new messages leave out sends made here without reading every earlier request', t => {
  const store = archive(t)
  const after = store.latest()
  append(store.db, { chats: [], messages: ['confirmed', 'in flight', 'long ago', 'typed', 'from the phone'].map(text =>
    ({ id: `id of ${text}`, chat: 'a', sender: 'me', time: '2026-03-01T00:00:00Z', text })) })
  const put = store.db.prepare('INSERT INTO proposals VALUES (?,?,?,?,?)')
  const request = (text, state, { kind = 'send', expires = Date.now(), message = null } = {}) =>
    put.run(text, JSON.stringify({ kind, text }), expires, state, JSON.stringify({ message }))
  request('confirmed', 'accepted', { expires: 0, message: 'id of confirmed' })
  request('in flight', 'sending')
  request('long ago', 'unknown', { expires: 0 })
  request('typed', 'sending', { kind: 'typing' })
  const { plan, result } = explain(t, store, () => store.arrivals({ after, limit: 10 }))
  assert.deepEqual(result.messages.map(m => m.text), ['long ago', 'typed', 'from the phone'])
  assert.doesNotMatch(plan, /SCAN proposals/)
})

test('chat pagination previews the selected page, newest message first, and keeps empty chats in ID order', t => {
  const store = archive(t)
  const { chats } = store.listChats({ limit: 3, offset: 1 })
  assert.deepEqual(chats.map(c => [c.id, c.last?.seq ?? null]), [['c', 1], ['b', null], ['z', null]])
  const { plan } = explain(t, store, () => store.orderChats())
  assert.doesNotMatch(plan, /SCAN messages/)
  assert.match(plan, /SEARCH .* USING .*INDEX .*chat=\?/)
})

test('an unread count starts after the last message seen instead of reading all earlier unread ones', t => {
  const store = archive(t)
  const minute = (n, chat, sender, extra) => ({ id: `${chat}${n}`, chat, sender, time: `2026-03-01T00:0${n}:00Z`, text: 'x', content: {}, ...extra })
  append(store.db, { chats: [], messages: [
    minute(1, 'a', 'peer'), minute(3, 'a', 'me'), minute(3, 'a', 'peer', { id: 'tie' }), minute(4, 'a', 'peer', { reaction: 'like' }),
    minute(5, 'a', 'peer'), minute(2, 'a', 'peer', { id: 'late' }), minute(1, 'b', 'peer'), minute(2, 'b', 'peer')
  ] })
  const { plan, result } = explain(t, store, () => store.listChats({ limit: 4, offset: 0 }))
  assert.deepEqual(result.chats.map(c => [c.id, c.unread]), [['a', 2], ['b', 2], ['c', 0], ['z', 0]])
  assert.match(plan, /SEARCH messages USING INDEX by_chat_time \(chat=\? AND <expr>>\?\)/)
})

test('an unread count reads no imported history from before the first live message, and still finds what came late', t => {
  const store = archive(t)
  const minute = (n, chat, extra) => ({ id: `${chat}${n}`, chat, sender: 'peer', time: `2026-03-01T00:0${n}:00Z`, text: 'x', content: {}, ...extra })
  append(store.db, { chats: [], messages: [
    minute(1, 'a', { content: null }), minute(4, 'a'), minute(5, 'a', { content: null }), minute(2, 'a'),
    minute(4, 'b'), minute(3, 'b', { sender: 'me', content: null }), minute(2, 'b'), minute(1, 'c', { id: 'c only', content: null })
  ] })
  store.db.exec('INSERT INTO import_ranges SELECT 1, max(seq) FROM messages')
  const { plan, result } = explain(t, store, () => ['a', 'b', 'c', 'z'].map(store.unreadCounter()))
  assert.deepEqual(result, [2, 1, 0, 0])
  assert.doesNotMatch(plan, /SCAN messages|by_chat_time \(chat=\?\)/)
})

test('status uses a fast count for each table and a sequence lookup', t => {
  const store = archive(t)
  const { opcodes, result } = explain(t, store, () => store.status())
  assert.deepEqual(result, { live: false, writable: false, chats: 4, contacts: 0, messages: 6, cursor: 6 })
  assert.equal(opcodes.filter(op => op === 'Count').length, 3)
})

test('chats with unread messages are looked up one by one, also when messages are indexed by sender', t => {
  const store = archive(t)
  indexSenders(store.db)
  const from = (id, chat, extra) => ({ id, chat, sender: 'peer', time: '2026-03-01T00:00:00Z', text: 'x', content: {}, ...extra })
  append(store.db, { chats: [], messages: [from('new', 'b'), from('older', 'a'), from('answer', 'a', { sender: 'me' }), from('tapback', 'z', { reaction: 'like' })] })
  const { plan, result } = explain(t, store, () => store.listChats({ unread: true, limit: 4, offset: 0 }))
  assert.deepEqual(result.chats.map(({ id, unread }) => [id, unread]), [['b', 1]])
  assert.match(plan, /SEARCH messages (EXISTS )?USING (COVERING )?INDEX unread \(chat=\?\)/)
  assert.doesNotMatch(plan, /by_sender|SCAN messages/)
})

test('the search for an earlier send or tapback like this one skips all other requests', t => {
  isolate(t)
  const store = new OpenBubbles()
  t.after(() => store.db.close())
  const put = store.db.prepare('INSERT INTO proposals VALUES (?,?,?,?,NULL)')
  const minutes = n => Date.now() + n * 60000
  const send = (id, input, expires, state = 'accepted') => put.run(id, JSON.stringify({ kind: 'send', input }), expires, state)
  const tapback = (id, target, expires, state) => put.run(id, JSON.stringify({ kind: 'tapback', chat: 'a', target, reaction: 'love' }), expires, state)
  send('old', 'same', minutes(-60))
  send('older unknown', 'unsure', minutes(-60), 'unknown')
  send('first', 'same', minutes(2))
  send('second', 'same', minutes(3))
  send('failed', 'same', minutes(4), 'failed')
  send('other', 'other', minutes(5))
  tapback('uncertain', 'm1', 0, 'unknown')
  tapback('settled', 'm2', 0, 'accepted')
  const look = () => [
    ...['same', 'unsure', 'new'].map(input => store.recent(input)?.id),
    ...['m1', 'm2'].map(target => store.tapbackRetry({ chat: 'a', target, reaction: 'love' }, { implicit: true })?.id)
  ]
  const { plan, result } = explain(t, store, look)
  assert.deepEqual(result, ['second', 'older unknown', undefined, 'uncertain', undefined])
  assert.doesNotMatch(plan, /SCAN proposals/)
  store.db.exec('DROP INDEX repeated_requests; DROP INDEX repeated_tapbacks')
  assert.deepEqual(look(), result)
})

test('a second local reader sees committed rows during an exclusive write', t => {
  const store = archive(t)
  const { journal_mode } = store.db.prepare('PRAGMA journal_mode').get()
  if (process.versions.sqlite.localeCompare('3.51.3', 'en', { numeric: true }) < 0) {
    assert.equal(journal_mode, 'delete')
  }
  const other = openProvider('offline')
  t.after(() => other.db.close())
  other.db.exec('PRAGMA busy_timeout=0')
  store.db.exec('BEGIN EXCLUSIVE; DELETE FROM messages')
  if (journal_mode === 'wal') assert.equal(other.status().messages, 6)
  else {
    assert.equal(journal_mode, 'delete')
    assert.throws(() => other.status(), { code: 'ERR_SQLITE_ERROR', errcode: 5 })
  }
  store.db.exec('COMMIT')
  assert.equal(other.status().messages, 0)
})

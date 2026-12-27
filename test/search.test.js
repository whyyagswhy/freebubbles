import assert from 'node:assert/strict'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { append, indexSearchChunk, indexSenders, openDatabase, searchBacklog } from '../src/data.js'
import { OpenBubbles } from '../src/provider.js'
import { isolate, liveFixture } from './support.js'

const peer = 'mailto:friend@example.invalid'
const at = n => new Date(Date.UTC(2026, 0, 1, 0, 0, n)).toISOString()
const frame = (event, id, n, data = {}) => ({ event, id, sender: peer, members: [peer], time: at(n), ...data })
const text = (value, idx = 0) => ({ type: 'text', idx, text: value })

function live(t) {
  const provider = new OpenBubbles()
  t.after(() => { provider.engine.close(); provider.db.close() })
  return provider
}

function store(t, rows) {
  isolate(t)
  const provider = live(t)
  append(provider.db, { chats: [{ id: 'c', title: 'c', members: [peer] }, { id: 'd', title: 'd', members: [peer] }],
    messages: rows.map((row, i) => ({ id: `m${i}`, chat: 'c', sender: peer, time: at(i), ...row })) })
  return provider
}

const filler = Array.from({ length: 3500 }, (_, i) => ({ text: `plain ${i}`, time: at(1000 + i) }))
const find = (provider, query, filter = {}) => provider.messages({ query, limit: 100, ...filter }).messages.map(m => m.id)

test('search matches substrings of any length and script, beyond the newest rows', t => {
  const provider = store(t, [
    { text: 'Meet at the CAFÉ tonight' }, { text: '你好世界' }, { text: 'pear 🍐' }, { text: 'ends with xq' },
    { text: 'say "quoted" OR 100% a_b*' }, { text: 'k' }, { text: null },
    { text: 'ΠΟΣΟ ΚΟΣΤΊΖΕΙ ΑΣ' }, { text: 'waited 5 µs' }, { text: 'İyi' }, { text: '^a ^b ^c' }, ...filler
  ])
  const expected = {
    ας: ['m7'], 'ΑΣ': ['m7'], σο: ['m7'], µs: ['m8'], μs: [], İy: ['m9'], '^': ['m10'],
    café: ['m0'], 'AT THE': ['m0'], onigh: ['m0'], 你: ['m1'], 世界: ['m1'], 你好世: ['m1'], '🍐': ['m2'], 'r 🍐': ['m2'],
    xq: ['m3'], 'h xq': ['m3'], '"quoted" OR': ['m4'], '0% a_b*': ['m4'], '"q': ['m4'], 'or 100%': ['m4'],
    k: ['m5'], 'tonight at': [], ' 世': []
  }
  for (const [query, ids] of Object.entries(expected)) {
    if (query === 'k') assert.ok(find(provider, query).includes('m5'))
    else assert.deepEqual(find(provider, query), ids, query)
  }
})

test('search filters by chat, sender and date and pages without gaps', t => {
  const provider = store(t, [
    { text: 'needle one' }, { text: 'needle two', sender: 'me' }, { text: 'needle three', chat: 'd' },
    { text: 'needle four', time: null }, ...filler, { text: 'needle five', time: at(9000) }
  ])
  assert.deepEqual(find(provider, 'needle'), ['m3504', 'm2', 'm1', 'm0', 'm3'])
  assert.deepEqual(find(provider, 'needle', { chat: 'd' }), ['m2'])
  assert.deepEqual(find(provider, 'needle', { from: ['me'] }), ['m1'])
  assert.deepEqual(find(provider, 'wo', { from: ['me'] }), ['m1'])
  assert.deepEqual(find(provider, 'needle', { since: at(1), until: at(2) }), ['m1'])
  assert.deepEqual(find(provider, 'needle', { since: '2026-01-01T01:00:02+01:00' }), ['m3504', 'm2'])
  const seen = []
  for (let before; ;) {
    const page = provider.messages({ query: 'needle', before, limit: 2 })
    seen.push(...page.messages.map(m => m.id))
    if (page.messages.length < 2) break
    before = page.cursor
  }
  assert.deepEqual(seen, ['m3504', 'm2', 'm1', 'm0', 'm3'])
  assert.deepEqual(provider.messages({ chat: 'c', from: ['me'], limit: 5 }).messages.map(m => m.id), ['m1'])
})

const other = 'tel:+15550100001'

test('one or two letters from one person find the same old messages as reading everything', t => {
  const texts = ['İyi', 'Bİ', 'Kiwi', 'ΑΣ', 'qx', 'QX end', 'a\0b', 'i\u0307', '世界', 'qx\u{10ffff}', 'nothing', null]
  const provider = store(t, [...texts.map(text => ({ text, sender: other })), { text: 'qx İ' }, ...filler])
  const everything = provider.messages({ from: [other], limit: 100 }).messages
  for (const query of ['i', 'I', 'İ', 'bi', 'BI', 'ki', 'İy', 'i\u0307', '\u0307', 'ασ', 'ας', 'Σ', 'qx', 'd', '世', '世界', '\0b', 'zz']) {
    assert.deepEqual(find(provider, query, { from: [other] }),
      everything.filter(({ text }) => text?.toLowerCase().includes(query.toLowerCase())).map(m => m.id), query)
  }
})

test('İ and zero characters are found on every page like in a plain filter, for a chat and a sender', t => {
  const texts = ['YENİ', 'yeni', 'yeni\u0307', 'İyi günler', 'i\u0307yi günler', 'BİR İKİ', 'bi\u0307r İKi\u0307', 'xa\0b end', 'xab end', 'tail\0', '\0', 'İ', 'z\u0307a']
  const provider = store(t, [...texts, ...texts].map((text, i) => ({ text, sender: i % 3 ? peer : 'me', chat: i % 4 ? 'c' : 'd' })).concat(filler, filler.map(row => ({ ...row, chat: 'd' }))))
  const all = provider.messages({ limit: 1e6 }).messages
  for (const query of ['yeni', 'YENİ', 'eni\u0307', 'İyi', 'i\u0307yi', '\u0307yi', 'I\u0307y', 'İ', '\u0307', 'i\u0307', 'bir i\u0307ki\u0307', 'xa\0b', 'a\0b end', '\0', 'l\0', '\0b', 'z\u0307a', 'xab']) {
    for (const [chat, sender] of [[], ['c'], ['d'], [undefined, 'me'], ['c', 'me']]) {
      const expected = all.filter(m => m.text.toLowerCase().includes(query.toLowerCase()) && (!chat || m.chat === chat) && (!sender || m.sender === sender)).map(m => m.id)
      const seen = []
      for (let before; ;) {
        const page = provider.messages({ query, chat, from: sender && [sender], before, limit: 2 })
        seen.push(...page.messages.map(m => m.id))
        if (page.messages.length < 2) break
        before = page.cursor
      }
      assert.deepEqual(seen, expected, JSON.stringify({ query, chat, sender }))
    }
  }
})

test('a rare word of two letters from me is looked up, and a common one is read in order', t => {
  const common = Array.from('bcdefghijklmnopqrstuvwxyz').flatMap(a => Array.from('bcdefgh').map(b => `q${a}${b}`)).join(' ')
  const provider = store(t, [{ text: 'qx', sender: 'me' }, { text: 'zj', sender: 'me' },
    ...Array.from({ length: 40 }, () => ({ text: common })), ...filler])
  const prepare = t.mock.method(provider.db, 'prepare')
  const reads = query => {
    prepare.mock.resetCalls()
    assert.equal(find(provider, query, { from: ['me'] }).length, 1)
    return prepare.mock.calls.map(call => call.arguments[0]).filter(sql => sql.includes('CROSS JOIN')).length
  }
  assert.equal(reads('zj'), 1)
  assert.equal(reads('q'), 0)
})

test('a word that is common elsewhere and rare in a chat is found by reading that chat', t => {
  const provider = store(t, [{ text: 'plain old' }, { text: 'PLAIN mine', sender: 'me' }, { text: 'plain undated', time: null },
    ...Array.from({ length: 3200 }, (_, i) => ({ text: `hola ${i}`, time: at(100 + i) }))])
  provider.db.exec(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<13000)
    INSERT INTO messages (id,chat,sender,time,text,files) SELECT 'd'||i, 'd', 'me', '${at(5000)}', 'plain '||i, '[]' FROM n`)
  const prepare = t.mock.method(provider.db, 'prepare')
  const lookups = () => prepare.mock.calls.filter(call => call.arguments[0].includes('CROSS JOIN')).length
  for (const query of ['plain', 'pl', 'p']) {
    assert.deepEqual(find(provider, query, { chat: 'c' }), ['m1', 'm0', 'm2'], query)
    assert.deepEqual(find(provider, query, { chat: 'c', from: ['me'] }), ['m1'], query)
    assert.deepEqual(find(provider, query, { chat: 'c', until: at(1) }), ['m0', 'm2'], query)
  }
  const { messages, cursor } = provider.messages({ query: 'plain', chat: 'c', limit: 2 })
  assert.deepEqual(messages.map(m => m.id), ['m1', 'm0'])
  assert.deepEqual(find(provider, 'plain', { chat: 'c', before: cursor }), ['m2'])
  assert.equal(lookups(), 0)
  assert.deepEqual(find(provider, 'hola 77', { chat: 'c' }).length, 11)
  assert.deepEqual(find(provider, 'plain 12999', { chat: 'c' }), [])
  assert.equal(lookups(), 2)
})

test('a common word from someone who writes little reads only what they wrote, and nothing breaks without that index', t => {
  const rows = [{ text: 'plain old', sender: other }, { text: 'plain mine', sender: 'me' }, { text: 'plain older', sender: other, chat: 'd', time: null }, ...filler]
  const provider = store(t, rows)
  indexSenders(provider.db)
  const from = [other]
  const prepare = t.mock.method(provider.db, 'prepare')
  assert.deepEqual(find(provider, 'plain', { from }), ['m0', 'm2'])
  assert.ok(!prepare.mock.calls.some(call => call.arguments[0].includes('CROSS JOIN')))
  const answers = () => [{ from }, { from: ['me'] }, { from: ['me', other] }, { from, chat: 'd' }, { from: ['nobody'] }].map(filter => find(provider, 'plain', filter))
  const expected = [['m0', 'm2'], ['m1'], ['m1', 'm0', 'm2'], ['m2'], []]
  assert.deepEqual(answers(), expected)
  provider.db.exec('DROP INDEX by_sender')
  assert.deepEqual(answers(), expected)
})

test('the index follows received messages, edits, unsends, chat moves and deletes', t => {
  const provider = store(t, filler)
  provider.record(frame('message', 'live', 1, { service: 'imessage', parts: [text('first draft'), text(' stays', 1)] }))
  assert.deepEqual(find(provider, 'first draft stays'), ['live'])
  provider.record(frame('edit', 'e1', 2, { target: 'live', part: 0, parts: [text('second wording')] }))
  assert.deepEqual(find(provider, 'draft'), [])
  assert.deepEqual(find(provider, 'second wording stays'), ['live'])
  provider.record(frame('unsend', 'u1', 3, { target: 'live', part: 0 }))
  assert.deepEqual(find(provider, 'wording'), [])
  assert.deepEqual(find(provider, 'stays'), ['live'])
  provider.db.exec("UPDATE messages SET chat='d' WHERE id='live'")
  assert.deepEqual(find(provider, 'stays', { chat: 'd' }), ['live'])
  provider.db.exec("DELETE FROM messages WHERE id='live'")
  assert.deepEqual(find(provider, 'stays'), [])
  provider.db.exec("INSERT INTO message_search(message_search) VALUES('integrity-check')")
})

test('an existing store stays searchable and writable while its index is built', async t => {
  const home = liveFixture(t)
  openDatabase('openbubbles').close()
  const old = new DatabaseSync(join(home, 'openbubbles/store.sqlite'))
  old.exec(`DROP TRIGGER search_insert; DROP TRIGGER search_update; DROP TRIGGER search_delete;
    DROP TABLE message_terms; DROP TABLE message_search; DROP TABLE search_backlog;
    DROP INDEX by_time; DROP INDEX unread; DROP INDEX row_count`)
  append(old, { chats: [{ id: 'c', title: 'c', members: [peer] }], messages:
    [{ text: 'early needle' }, { text: 'to edit' }, { text: 'to delete' }, ...filler]
      .map((row, i) => ({ id: `m${i}`, chat: 'c', sender: peer, time: at(i), ...row })) })
  old.close()
  const provider = live(t)
  assert.ok(searchBacklog(provider.db) > 0)
  assert.deepEqual(find(provider, 'needle'), ['m0'])
  provider.db.exec("UPDATE messages SET text='edited early' WHERE id='m1'; DELETE FROM messages WHERE id='m2'")
  assert.equal(indexSearchChunk(provider.db), true)
  provider.record(frame('message', 'during', 1, { service: 'imessage', parts: [text('arrived during the build')] }))
  await provider.connect()
  while (searchBacklog(provider.db)) await new Promise(resolve => setTimeout(resolve, 10))
  assert.deepEqual(find(provider, 'needle'), ['m0'])
  assert.deepEqual(find(provider, 'edited early'), ['m1'])
  assert.deepEqual(find(provider, 'to edit'), [])
  assert.deepEqual(find(provider, 'to delete'), [])
  assert.deepEqual(find(provider, 'arrived during'), ['during'])
  assert.equal(find(provider, 'plain 77').length, 11)
})

test('chats show the newest message, unread count and names, and filter by both', t => {
  isolate(t)
  const provider = live(t)
  provider.db.prepare('INSERT INTO contacts VALUES (?,?)').run(peer, 'Robin Pear')
  append(provider.db, { chats: [{ id: 'history', title: 'Old group', members: [peer, 'tel:+15550100001'] }, { id: 'empty', title: 'Empty', members: [] }],
    messages: [{ id: 'h1', chat: 'history', sender: peer, time: at(100), text: 'imported and never answered' }] })
  const message = (id, n, sender = peer) => provider.record(frame('message', id, n, { service: 'imessage', sender, parts: [text(id)] }))
  const list = filter => provider.listChats({ limit: 10, offset: 0, ...filter }).chats
  message('one', 1)
  message('mine', 2, 'me')
  message('two', 3)
  message('three', 4)
  provider.record(frame('react', 'liked', 5, { target: 'mine', part: 0, reaction: 'like', enable: true }))
  assert.deepEqual(list().map(c => [c.id, c.unread, c.last?.id ?? null, c.last?.contact ?? null]), [
    ['history', 0, 'h1', 'Robin Pear'], [peer, 2, 'three', 'Robin Pear'], ['empty', 0, null, null]
  ])
  assert.deepEqual(list({ unread: true }).map(c => c.id), [peer])
  assert.deepEqual(list({ query: 'robin' }).map(c => c.id), ['history', peer])
  assert.deepEqual(list({ query: 'OLD' }).map(c => c.id), ['history'])
  assert.deepEqual(list({ query: '0100001' }).map(c => c.id), ['history'])
  assert.deepEqual(list({ query: 'nobody' }), [])
  provider.record(frame('read', 'two', 6))
  assert.equal(list({ unread: true })[0].unread, 1)
  provider.record(frame('message_read_on_device', 'three', 7))
  assert.deepEqual(list({ unread: true }), [])
  provider.record(frame('mark_unread', 'three', 8))
  assert.equal(list({ unread: true })[0].unread, 1)
  assert.deepEqual(provider.listChats({ limit: 1, offset: 1 }).chats.map(c => c.id), [peer])
})

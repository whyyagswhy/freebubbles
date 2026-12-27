import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { Client } from '@modelcontextprotocol/client'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'
import { append } from '../src/data.js'
import { OpenBubbles, openProvider } from '../src/provider.js'
import { invoke, tools } from '../src/tools.js'
import { cli, isolate, liveFixture } from './support.js'

const me = 'mailto:me@example.invalid'
const jo = 'tel:+15550100001'
const sam = 'tel:+15550100002'
const saturday = Date.parse('2026-01-03T12:00:00Z')
const at = n => new Date(saturday + n * 1000).toISOString()
const text = (text, idx = 0) => ({ type: 'text', idx, text })
const file = (name, mime, idx = 0) => ({ type: 'attachment', idx, name, mime, uti: 'public.data', size: 3, source: { inline: 'YWJj' } })
const lease = file('Cabin-Lease.pdf', 'application/pdf')
const frame = (id, n, parts, data) => ({ event: 'message', id, sender: jo, members: [jo], own: me, service: 'imessage',
  parts: [parts].flat().map(part => typeof part === 'string' ? text(part) : part), time: at(n), ...data })
const fromSam = { sender: sam, members: [sam] }
const ids = ({ messages }) => messages.map(message => message.id)

async function box(t) {
  const home = liveFixture(t)
  process.env.FAKE_REQUESTS = join(home, 'requests.ndjson')
  process.env.FAKE_ICLOUD = join(home, 'icloud')
  assert.equal(cli('setup', '--no-contacts', '--no-history').connected, true)
  const live = new OpenBubbles()
  t.after(() => { live.engine.close(); live.db.close() })
  await live.connect()
  await live.engine.share(live.handles)
  const put = live.db.prepare('INSERT OR REPLACE INTO contacts VALUES (?,?)')
  for (const row of [[jo, 'Jo Park'], [sam, 'Sam Lee']]) put.run(...row)
  live.db.exec("DELETE FROM messages WHERE id='first'; DELETE FROM chats")
  const client = new Client({ name: 'agent', version: '1' })
  t.after(() => client.close())
  await client.connect(new StdioClientTransport({ command: 'bin/freebubbles', args: ['mcp'], env: { ...process.env }, stderr: 'inherit' }))
  return { home, live, arrive: async (...events) => { for (const event of events) await live.receive(event) },
    call: async (name, input = {}) => JSON.parse((await client.callTool({ name, arguments: input })).content[0].text) }
}

function archive(t, open = () => openProvider('offline')) {
  isolate(t)
  const provider = open()
  t.after(() => { provider.engine?.close(); provider.db.close() })
  const call = (name, input = {}) => invoke(provider, tools.find(tool => tool.name === name), input)
  return { provider, call }
}

test('"Find the PDF Jo sent last Saturday. What did she say next?" takes two calls, downloads nothing and tells nobody', { timeout: 60000 }, async t => {
  const { live, arrive, call } = await box(t)
  await arrive(frame('keys', -60, 'I have the keys'), frame('other chat', 0, [lease], fromSam), frame('other words', 0, 'Not about the cabin', fromSam),
    frame('lease', 0, [lease, file('porch.jpg', 'image/jpeg', 1)]), frame('same second', 0, 'Sign page 3 please'), frame('later', 5, 'And bring a pen'),
    frame('photo only', 9, [file('lake.heic', 'image/heic')]), frame('too late', 86400 * 2, [lease]))
  append(live.db, { chats: [], messages: Array.from({ length: 600 }, (_, i) => ({ id: 'newer ' + i, chat: jo, sender: i % 2 ? 'me' : jo, time: at(86400 * 3 + i), text: 'plain ' + i, content: {} })) })
  const stored = () => ['messages', 'attachments', 'receipts', 'proposals'].map(table => live.db.prepare('SELECT * FROM ' + table).all())
  const before = stored()

  const day = { from: 'Jo', since: '2026-01-03', until: '2026-01-03' }
  const { messages: [found, ...others] } = await call('search_messages', { has: 'file', ...day })
  assert.deepEqual(others, [])
  assert.deepEqual([found.id, found.chat, found.from, found.text, found.time], ['lease', jo, 'Jo Park', undefined, '2026-01-03T12:00:00Z'])
  assert.deepEqual(found.files.map(({ part, name }) => [part, name]), [[0, 'Cabin-Lease.pdf'], [1, 'porch.jpg']])
  assert.deepEqual(ids(await call('search_messages', { query: 'cabin-lease', ...day })), ['lease'])
  assert.deepEqual(ids(await call('search_messages', { query: 'cabin-lease' })), ['too late', 'lease', 'other chat'])
  assert.deepEqual(ids(await call('search_messages', { query: '.PDF', chat: 'Sam' })), ['other chat'])
  assert.deepEqual(ids(await call('search_messages', { has: 'photo', ...day })), ['photo only', 'lease'])
  assert.deepEqual(ids(await call('search_messages', { has: 'photo', query: 'cabin-lease', ...day })), [])

  const near = await call('read_chat', { chat: found.chat, around: found.id, limit: 5 })
  assert.deepEqual(near.messages.map(({ id, text }) => [id, text]), [['keys', 'I have the keys'], ['lease', undefined], ['same second', 'Sign page 3 please'], ['later', 'And bring a pen'], ['photo only', undefined]].slice(0, 5))
  assert.equal((await call('read_chat', { chat: 'Sam', around: 'lease' })).error.code, 'unknown_message')

  assert.deepEqual(stored(), before)
  const asked = readFileSync(process.env.FAKE_REQUESTS, 'utf8').trim().split('\n').map(line => JSON.parse(line).method)
  assert.deepEqual(asked.filter(method => ['push', 'download', 'history-download'].includes(method)), [])
})

test('a file from the iCloud import is found by name and kind, and one without details is not called a photo or a file', { timeout: 60000 }, async t => {
  const { live, arrive, call } = await box(t)
  const item = (id, n, ...files) => ({ kind: 'message', id, chat: jo, direct: jo, sender: jo, time: at(n), service: 'imessage', files: files.map((id, part) => ({ id, part })) })
  const details = { map: ['trail map', null], scan: ['scan.JPG', null], clip: ['Audio Message.caf', 'audio/x-caf'] }
  const cloud = (...known) => writeFileSync(process.env.FAKE_ICLOUD, JSON.stringify({ chats: [{ id: jo, keys: [jo], members: [jo] }],
    messages: [item('mixed', 1, 'map', 'scan'), item('audio', 2, 'clip'), item('late', 3, 'unknown')],
    files: known.map(id => ({ record: 'record ' + id, id, name: details[id][0], mime: details[id][1], size: 3 })) }))
  await arrive(frame('live', 0, [file('trail map.pdf', 'application/pdf')]))
  cloud('map', 'scan', 'clip')
  live.engine.close()
  assert.equal(cli('history', 'import').imported_messages, 3)
  const search = async input => ids(await call('search_messages', input))
  assert.deepEqual(await search({ query: 'trail map' }), ['mixed', 'live'])
  assert.deepEqual(await search({ has: 'file' }), ['audio', 'mixed', 'live'])
  assert.deepEqual(await search({ has: 'photo' }), ['mixed'])
  assert.deepEqual(await search({ has: 'file', query: 'scan' }), [])
  details.unknown = ['budget.xlsx', 'application/vnd.ms-excel']
  cloud('map', 'scan', 'clip', 'unknown')
  cli('history', 'import')
  assert.deepEqual(await search({ has: 'file', query: 'budget' }), ['late'])
})

test('a voice message says so when the engine reported it, and nothing guesses it from a name', { timeout: 60000 }, async t => {
  const { live, arrive, call } = await box(t)
  const audio = file('Audio Message.caf', 'audio/x-caf')
  await arrive(frame('spoken', 1, [audio], { voice: true }), frame('sound', 2, [audio]), frame('taken back', 3, [audio], { voice: true }),
    frame('unsend', 4, [], { event: 'unsend', target: 'taken back', part: 0 }))
  append(live.db, { chats: [], messages: [{ id: 'imported', chat: jo, sender: jo, time: at(0), text: null, files: [{ name: audio.name, mime: audio.mime, size: 3, part: 0 }] }] })
  const flags = ({ messages }) => messages.map(({ id, voice }) => [id, voice])
  assert.deepEqual(flags(await call('search_messages', { has: 'file' })), [['sound', undefined], ['spoken', true], ['imported', undefined]])
  assert.deepEqual(flags(await call('read_chat', { chat: jo })), [['imported', undefined], ['spoken', true], ['sound', undefined], ['taken back', undefined]])
  assert.deepEqual([(await call('get_message', { message: 'spoken' })).voice, (await call('get_message', { message: 'sound' })).voice], [true, undefined])
})

test('a file that its sender took back is not found, and what is left of the message is', async t => {
  const { provider, call } = archive(t, () => new OpenBubbles())
  provider.handles = [me]
  for (const event of [frame('mixed', 1, [lease, file('porch.jpg', 'image/jpeg', 1), text('for the cabin', 2)]), frame('alone', 2, [lease]),
    frame('first', 3, [], { event: 'unsend', target: 'mixed', part: 0 }), frame('second', 4, [], { event: 'unsend', target: 'alone', part: 0 })]) provider.record(event)
  const search = async input => ids(await call('search_messages', input))
  assert.deepEqual(await search({ query: 'cabin-lease' }), [])
  assert.deepEqual(await search({ has: 'file' }), [])
  assert.deepEqual(await search({ has: 'photo', query: 'CABIN' }), ['mixed'])
  assert.deepEqual(await search({ query: 'porch' }), ['mixed'])
})

const names = ['pear.pdf', 'Pear.JPG', 'pear', 'apple.heic', 'plum.zip', 're\u0301sume\u0301 pear.docx', '[attachment]']
const isPhoto = name => /\.(jpg|heic)$/i.test(name)
const isFile = name => !isPhoto(name) && name !== '[attachment]'

test('words, names, kinds, people, dates and pages agree with reading everything, with and without the index', async t => {
  const { provider, call } = archive(t)
  const rows = Array.from({ length: 3600 }, (_, i) => ({ id: 'm' + i, chat: i % 5 ? 'c' : 'd', sender: i % 3 ? jo : 'me', time: i % 97 ? at(i >> 2) : null,
    text: i % 11 ? i % 7 ? 'plain ' + i : null : 'a pear ' + i, files: i % 13 ? [] : [names[i % 7], ...(i % 2 ? [names[i % 5]] : [])] }))
  append(provider.db, { chats: ['c', 'd'].map(id => ({ id, title: id, members: [jo, sam] })), messages: rows })
  const everything = provider.messages({ limit: 1e6 }).messages
  const checkAll = async () => {
    for (const has of [undefined, 'photo', 'file']) for (const query of [undefined, 'PEAR', 'résumé', 'zip', 'e']) for (const filter of [{}, { chat: 'c' }, { from: 'me' }, { chat: 'd', from: jo, since: at(100), until: at(800) }]) {
      if (!has && !query) continue
      const kind = { photo: isPhoto, file: isFile }[has] ?? (() => true)
      const holds = value => value.normalize('NFC').toLowerCase().includes(query.toLowerCase())
      const expected = everything.filter(m => (!filter.chat || m.chat === filter.chat) && (!filter.from || m.sender === filter.from) &&
        (!filter.since || (m.time && m.time >= filter.since && m.time < filter.until)) && (!has || m.files.some(kind)) &&
        (!query || (m.text !== null && holds(m.text)) || m.files.filter(kind).some(holds))).map(m => m.id)
      const seen = []
      for (let before; ;) {
        const page = await call('search_messages', { has, query, ...filter, before, limit: 37 })
        assert.ok(page.messages.length <= 37)
        seen.push(...ids(page))
        if (page.older === undefined) break
        before = page.older
      }
      assert.deepEqual(seen, expected, JSON.stringify({ has, query, filter }))
    }
  }
  await checkAll()
  provider.db.exec('DROP INDEX with_files')
  await checkAll()
})

test('a search for a rare file reads the messages that have files, not the others', async t => {
  const { provider, call } = archive(t)
  append(provider.db, { chats: [{ id: 'c', title: 'c', members: [jo] }], messages: Array.from({ length: 5000 }, (_, i) => ({ id: 'm' + i, chat: 'c', sender: jo, time: at(i), text: 'plain ' + i, files: i === 7 ? ['rare.pdf'] : [] })) })
  const prepare = provider.db.prepare.bind(provider.db)
  const mock = t.mock.method(provider.db, 'prepare')
  for (const input of [{ has: 'file' }, { has: 'file', query: 'rare' }, { has: 'file', chat: 'c', since: at(0) }, { query: 'rare' }]) {
    mock.mock.resetCalls()
    assert.deepEqual(ids(await call('search_messages', input)), ['m7'], JSON.stringify(input))
    const plans = mock.mock.calls.map(({ arguments: [sql] }) => sql).filter(sql => sql.includes('m.files<>'))
      .map(sql => prepare('EXPLAIN QUERY PLAN ' + sql).all().map(step => step.detail).join('; '))
    assert.equal(plans.length, 1)
    assert.match(plans[0], /^(SCAN|SEARCH) m USING (COVERING )?INDEX with_files[^;]*$/)
  }
})

test('around shows both sides of one message in its own chat, in order, within the limit and the size of a page', async t => {
  const { provider, call } = archive(t)
  const rows = Array.from({ length: 30 }, (_, i) => ({ id: 'm' + i, chat: 'c', sender: jo, time: at(Math.floor(i / 10)), text: 'plain ' + i }))
  append(provider.db, { chats: ['c', 'd'].map(id => ({ id, title: id, members: [jo] })), messages: rows.flatMap(row => [row, { ...row, id: 'other ' + row.id, chat: 'd' }]) })
  const range = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => 'm' + (from + i))
  const around = (id, limit) => call('read_chat', { chat: 'c', around: id, limit })
  for (const [id, limit, from, to] of [['m14', 5, 12, 16], ['m14', 4, 13, 16], ['m14', 1, 14, 14], ['m14', 2, 14, 15], ['m0', 5, 0, 4], ['m29', 5, 25, 29], ['m28', 6, 24, 29], ['m3', 500, 0, 29], ['m14', undefined, 5, 24]]) {
    const page = await around(id, limit)
    assert.deepEqual(ids(page), range(from, to), id + ' ' + limit)
    assert.equal(page.older === undefined, from === 0)
    assert.equal(page.newer, to === 29 ? undefined : 'm' + to)
    if (page.older !== undefined) assert.deepEqual(ids(await call('read_chat', { chat: 'c', before: page.older, limit: 3 })), range(Math.max(0, from - 3), from - 1))
  }
  const seen = []
  for (let id = 'm0'; id;) {
    const page = await around(id, 7)
    seen.push(...ids(page).filter(id => !seen.includes(id)))
    id = page.newer
  }
  assert.deepEqual(seen, range(0, 29))

  provider.db.prepare("UPDATE messages SET text=? WHERE chat='c'").run('\u0001'.repeat(1500))
  const large = await around('m14', 500)
  assert.ok(JSON.stringify(large).length < 45000)
  assert.ok(ids(large).includes('m14') && large.newer && large.older)
  assert.deepEqual(ids(large), range(Number(ids(large)[0].slice(1)), Number(large.newer.slice(1))))
})

test('what cannot be answered is refused with the way out, and old calls stay as they were', { timeout: 20000 }, async t => {
  const { provider, call } = archive(t)
  append(provider.db, { chats: ['c', 'd'].map(id => ({ id, title: id, members: [jo] })), messages: [{ id: 'one', chat: 'c', sender: jo, time: at(1), text: 'pear' }, { id: 'two', chat: 'd', sender: jo, time: at(1), text: null, files: ['pear.pdf'] }] })
  await assert.rejects(call('search_messages', {}), { code: 'invalid_input', message: /query.*has/ })
  await assert.rejects(call('search_messages', { from: 'me' }), { code: 'invalid_input' })
  await assert.rejects(call('search_messages', { has: 'video' }))
  for (const extra of [{ before: 1 }, { since: '2d' }]) await assert.rejects(call('read_chat', { chat: 'c', around: 'one', ...extra }), { code: 'invalid_input' })
  for (const id of ['two', 'nothing']) await assert.rejects(call('read_chat', { chat: 'c', around: id }), { code: 'unknown_message' })
  const offline = (...args) => cli('--mode', 'offline', ...args)
  assert.deepEqual(ids(offline('search', 'pear', '--chat', 'c')), ['one'])
  assert.deepEqual(ids(offline('search', 'pear')), ['two', 'one'])
  assert.deepEqual(ids(offline('search', '--has', 'file')), ['two'])
  assert.deepEqual(ids(offline('read', 'c', '--around', 'one')), ['one'])
  assert.match(offline('search', '--has', 'video').error.message, /photo or file/)
  assert.match(offline('search').error.message, /query/)
  const help = spawnSync('bin/freebubbles', ['help', 'search'], { encoding: 'utf8' }).stdout
  assert.match(help, /\[QUERY\].*\[--has VALUE\]/)
  assert.ok(!existsSync(join(process.env.HOME, 'offline/attachments')))
})

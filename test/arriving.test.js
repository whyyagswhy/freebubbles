import assert from 'node:assert/strict'
import test from 'node:test'
import { saveAccess } from '../src/access.js'
import { Problem } from '../src/data.js'
import { formatOutput } from '../src/output.js'
import { OpenBubbles } from '../src/provider.js'
import { failure, invoke, tools } from '../src/tools.js'
import { cli, liveFixture } from './support.js'

const me = 'mailto:me@example.invalid'
const [ann, bo, cy, di] = [1, 2, 3, 4].map(n => `tel:+1555010000${n}`)
const guid = n => `0A1B2C3D-0000-4000-8000-00000000000${n}`
const group = n => `group:${guid(n).toLowerCase()}`
const start = Date.now()
const minutesAgo = n => new Date(start - n * 60000).toISOString()
const item = (id, chat, minutes, data) => ({ kind: 'message', id, chat, sender: ann, time: minutesAgo(minutes), text: `text ${id}`, service: 'imessage', ...data })
const like = (id, chat, minutes, reply_to, data) => item(id, chat, minutes, { kind: 'reaction', reaction: 'like', reply_to, ...data })
const record = (n, data) => ({ id: group(n), keys: [`chat${n}`, guid(n)], old_keys: [], members: [ann, bo], title: `Group ${n}`, group_id: guid(n), ...data })
const person = { id: ann, keys: ['+15550100001'], members: [ann], own: me }
const direct = address => ({ direct: address, sender: address })
const live = (id, n, minutes, data) => ({ event: 'message', id, sender: ann, members: [ann, bo], service: 'imessage', isGroup: true, conversation: guid(n),
  parts: [{ type: 'text', idx: 0, text: `text ${id}` }], time: minutesAgo(minutes), ack: `ack-${id}`, ...data })
const ids = ({ messages }) => messages.map(({ id }) => id)
const missing = /import is unfinished, so some older messages are missing/

// during[n] runs before page n of the messages is handed out. A page that is an Error stops the import there.
async function open(t, icloud) {
  liveFixture(t)
  assert.ok(cli('setup', '--no-contacts', '--no-history').connected)
  saveAccess('openbubbles', 'send')
  const provider = new OpenBubbles()
  t.after(() => { provider.engine.close(); provider.db.close() })
  await provider.connect()
  const call = provider.engine.call.bind(provider.engine)
  const pushes = []
  provider.engine.call = async (method, params) => {
    if (method === 'push') pushes.push(params)
    if (method === 'history-chats') return { items: icloud.chats, next: null, token: 'c' }
    if (method === 'history-attachments') return { items: icloud.files ?? [], next: null, token: 'f' }
    if (method !== 'history-messages') return call(method, params)
    const n = Number(params.token ?? 0)
    await icloud.during?.[n]?.(use)
    const page = icloud.pages[n] ?? []
    if (page instanceof Error) throw new Problem('history_failed', 'cut')
    return { items: page, next: n + 1 < icloud.pages.length ? String(n + 1) : null, token: String(n + 1) }
  }
  const use = async (name, input = {}) => {
    try {
      return await invoke(provider, tools.find(tool => tool.name === name), input, { access: 'send' })
    } catch (error) {
      return { error: failure(error) }
    }
  }
  return { provider, icloud, use, pushes }
}

test('each page can be read, searched and listed before the next one arrives', { timeout: 40000 }, async t => {
  const seen = {}
  const { provider, use } = await open(t, { chats: [record(1), record(2), person], files: [{ record: 'r1', id: 'f1', name: 'a.jpg', mime: 'image/jpeg', size: 5 }],
    pages: [[item('new', 'CHAT1', 5), item('photo', 'chat1', 6, { text: 'CAFÉ 100% 你好', files: [{ id: 'f1', part: 0 }] }), item('lost', 'nowhere', 7), item('hi', 'iMessage;-;+15550100004', 8, direct(di))],
      [item('older', 'chat1', 50), like('liked', 'chat1', 49, 'older', { sender: bo })], []],
    during: {
      0: async use => { seen.chats = await use('list_chats') },
      1: async use => { seen.first = [await use('read_chat', { chat: 'Group 1' }), await use('search_messages', { query: 'TEXT' }), await use('search_messages', { query: 'café 100% 你' }), await use('list_chats', { limit: 3 }), await use('list_chats', { query: '0100004' })] },
      2: async use => { seen.second = [await use('read_chat', { chat: group(1) }), await use('get_message', { message: 'older' }), await use('find_contact', { query: 'friend' }), await use('get_message', { message: 'lost' })] }
    } })
  await provider.syncHistory()
  assert.deepEqual(seen.chats.chats.map(({ chat }) => chat).sort(), [group(1), group(2), 'mailto:friend@example.invalid', ann].sort())
  assert.match(seen.chats.importing, missing)

  const [read, found, special, chats, one] = seen.first
  assert.deepEqual([read.chat, read.name, ids(read)], [group(1), 'Group 1', ['photo', 'new']])
  assert.match(read.importing, missing)
  assert.deepEqual(ids(found), ['new', 'hi'])
  assert.deepEqual(ids(special), ['photo'])
  assert.deepEqual(found.messages.map(({ chat, chat_name }) => [chat, chat_name]), [[group(1), 'Group 1'], [di, '+15550100004']])
  assert.deepEqual(chats.chats.map(({ chat, last }) => [chat, last?.text]), [[group(1), 'text new'], [di, 'text hi'], ['mailto:friend@example.invalid', 'Test 100%']])
  assert.deepEqual(one.chats.map(({ chat }) => chat), [di])

  const [all, older, friend, lost] = seen.second
  assert.deepEqual(ids(all), ['older', 'liked', 'photo', 'new'])
  assert.deepEqual(older.reactions, [{ from: '+15550100002', reaction: 'like' }])
  assert.equal(friend.contacts[0].chat, 'mailto:friend@example.invalid')
  assert.equal(lost.error.code, 'unknown_message')

  const after = await use('read_chat', { chat: group(1) })
  assert.deepEqual(ids(after), ids(all))
  assert.equal(after.importing, undefined)
  assert.deepEqual(after.messages.find(({ id }) => id === 'photo').files, [{ part: 0, name: 'a.jpg', mime: 'image/jpeg', size: 5 }])
})

test('the terminal shows that messages are missing', () => {
  const text = 'Old messages are still being imported.'
  assert.equal(formatOutput('read', { chat: 'a', name: 'a', messages: [], importing: text }), `No messages.\n${text}`)
})

test('nothing can be sent on the strength of a message that only the import shows', { timeout: 40000 }, async t => {
  const refused = []
  const { provider, use, pushes } = await open(t, { chats: [record(1), record(2, { members: [ann] }), person], pages: [
    [item('new', 'chat1', 5), item('from cy', 'chat2', 6, { sender: cy }), item('hi', '+15550100001', 7, { service: 'sms' }), item('older live', 'chat2', 90)], []],
  during: { 1: async use => {
    for (const [name, input] of [
      ['send_message', { to: group(1), text: 'a' }], ['send_message', { to: 'Group 1', text: 'b' }], ['send_message', { to: ann, text: 'c', reply_to: 'hi' }],
      ['send_message', { to: group(2), text: 'd', reply_to: 'older live' }], ['react', { message: 'hi', reaction: 'like' }], ['react', { message: 'from cy', reaction: 'like' }],
      ['mark_read', { chat: ann }], ['mark_read', { chat: group(1) }], ['set_typing', { chat: group(1) }], ['view_photo', { message: 'hi' }], ['wait_for_messages', { chat: group(1), timeout: 0 }]
    ]) refused.push([name, (await use(name, input)).error])
  } } })
  provider.record(live('live', 2, 30))
  await provider.syncHistory()
  assert.deepEqual(refused.map(([name, error]) => [name, error?.code]), [
    ['send_message', 'not_found'], ['send_message', 'not_found'], ['send_message', 'unknown_message'], ['send_message', 'unknown_message'],
    ['react', 'unknown_message'], ['react', 'unknown_message'],
    ['mark_read', 'no_chat'], ['mark_read', 'not_found'], ['set_typing', 'not_found'], ['view_photo', 'unknown_message'], ['wait_for_messages', 'not_found']])
  for (const [name, error] of refused) assert.match(error.message, /unfinished iCloud import/, name)
  assert.equal(pushes.length, 0)
  assert.equal((await use('send_message', { to: group(1), text: 'a' })).state, 'sent')
})

test('a message to a person goes out the same way while the import shows an SMS with them', { timeout: 40000 }, async t => {
  let sent
  const { provider, pushes } = await open(t, { chats: [person], pages: [[item('sms', '+15550100001', 5, { service: 'sms' })], []],
    during: { 1: async use => { sent = await use('send_message', { to: '+15550100001', text: 'hello' }) } } })
  await provider.syncHistory()
  assert.equal(sent.state, 'sent')
  assert.deepEqual(pushes.map(({ participants, service, sender }) => [participants, service, sender]), [[[ann], undefined, me]])
})

test('old messages wake nobody, and a live copy is shown once', { timeout: 40000 }, async t => {
  const seen = {}
  const { provider } = await open(t, { chats: [record(1), record(2)], pages: [[item('both', 'chat1', 5), item('old', 'chat1', 6), item('whole', 'chat2', 7), item('before it', 'chat2', 8)], [item('older', 'chat1', 50)], []],
    during: {
      0: async use => { seen.cursor = (await use('wait_for_messages', { timeout: 0 })).cursor },
      1: async use => {
        seen.waited = await use('wait_for_messages', { after: seen.cursor, timeout: 0 })
        seen.cursor = (await use('read_chat', { chat: group(1) })).cursor
        provider.record(live('both', 1, 5))
        provider.record(live('live', 1, 1))
        provider.record(live('whole', 2, 7, { time: minutesAgo(7).replace(/\.\d+/, '') }))
      },
      2: async use => {
        seen.read = await use('read_chat', { chat: group(1) })
        seen.live = await use('wait_for_messages', { after: seen.cursor, timeout: 0 })
        seen.chats = await use('list_chats', { unread: true })
        seen.last = (await use('list_chats', { query: '0100002' })).chats.map(({ last }) => last.text)
      }
    } })
  await provider.syncHistory()
  assert.deepEqual(ids(seen.waited), [])
  assert.deepEqual(ids(seen.read), ['older', 'old', 'both', 'live'])
  assert.deepEqual(ids(seen.live), ['both', 'live', 'whole'])
  assert.deepEqual(seen.last, ['text live', 'text whole'])
  assert.deepEqual(seen.chats.chats.map(({ chat, last }) => [chat, last.text]), [[group(1), 'text live'], [group(2), 'text whole'], ['mailto:friend@example.invalid', 'Test 100%']])
  assert.match(seen.chats.importing, missing)
  assert.deepEqual(ids(provider.arrivals({ after: seen.cursor, limit: 10 })), ['both', 'live', 'whole'])
})

test('live edits and unsends hide stale previews, and a live reaction appears once', { timeout: 40000 }, async t => {
  const look = async use => Promise.all(['edited', 'unsent', 'liked'].map(message => use('get_message', { message })))
  let before, during, results, last
  const { provider, use } = await open(t, { chats: [record(1)], pages: [[item('edited', 'chat1', 5), item('unsent', 'chat1', 6), item('liked', 'chat1', 7)], []],
    during: { 1: async use => {
      before = await look(use)
      provider.record(live('e1', 1, 2, { event: 'edit', target: 'edited', part: 0, parts: [{ type: 'text', idx: 0, text: 'better' }] }))
      provider.record(live('u1', 1, 2, { event: 'unsend', target: 'unsent', part: 0, parts: undefined }))
      provider.record(live('r1', 1, 2, { event: 'react', target: 'liked', part: 0, parts: undefined, reaction: 'heart', enable: true }))
      during = await look(use)
      results = ids(await use('search_messages', { query: 'text' }))
      last = (await use('list_chats', { query: '0100002' })).chats[0].last
    } } })
  await provider.syncHistory()
  assert.deepEqual(before.map(m => m.id), ['edited', 'unsent', 'liked'])
  assert.deepEqual(during.slice(0, 2).map(m => m.error.code), ['unknown_message', 'unknown_message'])
  assert.deepEqual(results, ['liked'])
  assert.equal(last.text, 'text liked')
  assert.deepEqual(during[2].reactions, (await look(use))[2].reactions)
  assert.deepEqual(during[2].reactions, [{ from: '+15550100001', reaction: 'love' }])
})

test('a live membership change has no earlier members just because a group is visible', { timeout: 40000 }, async t => {
  const { provider } = await open(t, { chats: [record(1)], pages: [[item('old', 'chat1', 20)], []],
    during: { 1: async use => {
      assert.deepEqual(ids(await use('read_chat', { chat: group(1) })), ['old'])
      provider.record(live('change', 1, 5, { event: 'change_participants', parts: undefined, participants: [me, bo, cy], group_version: 2 }))
    } } })
  await provider.syncHistory()
  const { added, removed } = JSON.parse(provider.db.prepare("SELECT data FROM events WHERE id='change'").get().data)
  assert.deepEqual([added, removed], [[bo, cy], []])
})

test('a stranger is still new to the store when a stopped import resumes', { timeout: 40000 }, async t => {
  const { provider, icloud, use, pushes } = await open(t, { chats: [record(1, { members: [] })], pages: [[item('outside', 'chat1', 5, { sender: cy })], Error()] })
  provider.record(live('earlier', 1, 30))
  await assert.rejects(provider.syncHistory(), { code: 'history_failed' })
  assert.deepEqual(ids(await use('read_chat', { chat: group(1) })), ['earlier', 'outside'])
  assert.equal(provider.db.prepare("SELECT 1 FROM messages WHERE id='outside'").get(), undefined)
  icloud.pages[1] = []
  await provider.syncHistory()
  assert.equal((await use('send_message', { to: group(1), text: 'test' })).error.code, 'members_unknown')
  assert.equal(pushes.length, 0)
})

test('a restart drops a withdrawn item, and a live copy follows the normal group reconciliation', { timeout: 40000 }, async t => {
  const copy = item('copy', 'chat1', 10)
  const { provider, icloud, use } = await open(t, { chats: [record(1)], pages: [[copy, item('gone', 'chat1', 12)], Error()] })
  const cursor = provider.latest()
  for (let i = 0; i < 2; i++) await assert.rejects(provider.syncHistory(), { code: 'history_failed' })
  assert.deepEqual(ids(await use('read_chat', { chat: group(1) })), ['gone', 'copy'])
  const page = cli('read', group(1), '--limit', '1')
  assert.match(page.older, /^import-/)
  assert.deepEqual(ids(cli('read', group(1), '--before', page.older)), ['gone'])
  provider.record(live('copy', 1, 10, { conversation: undefined, service: 'sms' }))
  const liveCopy = await use('get_message', { message: 'copy' })
  assert.notEqual(liveCopy.chat, group(1))
  assert.deepEqual(ids(await use('read_chat', { chat: group(1) })), ['gone'])
  assert.deepEqual(ids(await use('wait_for_messages', { after: cursor, timeout: 0 })), ['copy'])
  icloud.pages = [[copy]]
  await provider.syncHistory()
  assert.equal((await use('get_message', { message: 'gone' })).error.code, 'unknown_message')
  assert.deepEqual(ids(await use('read_chat', { chat: group(1) })), ['copy'])
  assert.deepEqual(ids(await use('wait_for_messages', { after: cursor, timeout: 0 })), ['copy'])
})

test('pages keep their place while older messages arrive and after the import ends', { timeout: 40000 }, async t => {
  // Four messages share each millisecond, so that a page can end between them.
  const all = Array.from({ length: 24 }, (_, i) => item('m' + String(99 - i), 'chat1', Math.floor(i / 4)))
  const late = item('m99-late', 'chat1', 0)
  for (const query of [undefined, 'text']) {
    const found = []
    let before
    const next = async use => {
      const page = query ? await use('search_messages', { query, chat: group(1), limit: 3, before }) : await use('read_chat', { chat: group(1), limit: 3, before })
      found.push(...(query ? ids(page) : ids(page).reverse()))
      before = page.older
    }
    const { provider, use } = await open(t, { chats: [record(1)], pages: [all.slice(0, 10), [late, ...all.slice(10, 18)], all.slice(18)], during: { 1: next, 2: next } })
    await provider.syncHistory()
    for (let i = 0; before && i < all.length; i++) await next(use)
    assert.deepEqual(found, all.map(({ id }) => id))
  }
})

test('a stopped import still shows what it has, and a date limit holds', { timeout: 40000 }, async t => {
  const pages = [[item('a', 'chat1', 5, { text: 'Kelvin İ' }), item('too old', 'chat1', 500)], [item('b', 'chat1', 50)]]
  const { provider, icloud, use } = await open(t, { chats: [record(1)], pages: pages.with(1, Error()) })
  const since = minutesAgo(100)
  for (let i = 0; i < 3; i++) {
    await assert.rejects(provider.syncHistory({ since }), { code: 'history_failed' })
    const read = await use('read_chat', { chat: group(1) })
    assert.deepEqual(ids(read), ['a'])
    assert.deepEqual(ids(await use('search_messages', { query: 'Kelvin i' })), ['a'])
    assert.match(read.importing, missing)
    assert.equal(provider.status().messages, 1)
  }
  icloud.pages = pages
  assert.equal((await provider.syncHistory({ since })).imported_messages, 2)
  assert.deepEqual(ids(await use('read_chat', { chat: group(1) })), ['b', 'a'])
  assert.deepEqual(provider.db.prepare("SELECT phase FROM import_state WHERE phase='since'").all(), [])
})

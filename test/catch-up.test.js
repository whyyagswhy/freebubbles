import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { Client } from '@modelcontextprotocol/client'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'
import { saveAccess } from '../src/access.js'
import { append } from '../src/data.js'
import { OpenBubbles } from '../src/provider.js'
import { cli, connect, liveFixture, service } from './support.js'

const me = 'mailto:me@example.invalid'
const phone = 'tel:+15550100009'
const [ann, bo, cy] = [1, 2, 3].map(n => `tel:+1555010000${n}`)
const guid = '0A1B2C3D-0000-4000-8000-000000000001'
const group = `group:${guid.toLowerCase()}`
const start = Date.now() - 3600000
const at = n => new Date(start + n * 1000).toISOString()
const frame = (id, n, text, data) => ({ event: 'message', id, sender: ann, members: [ann], own: me, service: 'imessage',
  parts: [{ type: 'text', idx: 0, text }], time: at(n), ...data })
const inGroup = { members: [ann, bo], conversation: guid, isGroup: true, title: 'Trip' }
const heart = (id, n, target, data) => ({ ...frame(id, n), event: 'react', parts: undefined, target, part: 0, reaction: 'heart', enable: true, ...data })
const relayed = { service: 'sms', sender: me, sms: { is_phone: true, using_number: phone, from_handle: ann.slice(4) } }

const pushes = () => (existsSync(process.env.FAKE_REQUESTS) ? readFileSync(process.env.FAKE_REQUESTS, 'utf8') : '').split('\n')
  .filter(Boolean).map(line => JSON.parse(line)).filter(({ method }) => method === 'push')

// This process runs the engine, as the background service does. The agent and the owner use it from their own processes.
async function box(t, { names = [[ann, 'Ann Lee'], [bo, 'Bo Park']], access = 'send' } = {}) {
  const home = liveFixture(t)
  process.env.FAKE_REQUESTS = join(home, 'requests.ndjson')
  process.env.FAKE_PHONE = phone
  assert.equal(cli('setup', '--no-contacts', '--no-history').connected, true)
  saveAccess('openbubbles', access)
  const live = new OpenBubbles()
  t.after(() => { live.engine.close(); live.db.close() })
  await live.connect()
  await live.engine.share(live.handles)
  const put = live.db.prepare('INSERT OR REPLACE INTO contacts VALUES (?,?)')
  for (const row of names) put.run(...row)
  live.db.exec("DELETE FROM messages WHERE id='first'; DELETE FROM chats")
  const arrive = async (...events) => { for (const event of events) await live.receive(event) }
  return { home, live, arrive }
}

async function agent(t, ...args) {
  const client = new Client({ name: 'agent', version: '1' })
  t.after(() => client.close())
  await client.connect(new StdioClientTransport({ command: 'bin/freebubbles', args: ['mcp', ...args], env: { ...process.env }, stderr: 'inherit' }))
  const call = async (name, input = {}) => JSON.parse((await client.callTool({ name, arguments: input })).content[0].text)
  return { client, call, last: async query => (await call('list_chats', { query })).chats[0]?.last }
}

async function approve(id) {
  const child = spawn('python3', ['test/terminal.py', 'approve', id, 'y', '--mode', 'live'])
  const output = child.stdout.setEncoding('utf8').toArray()
  const [code] = await once(child, 'close')
  const said = (await output).join('')
  assert.equal(code, 0, said)
  return said
}

function terminal(...args) {
  const child = spawnSync('python3', ['test/drive.py', '[]', 'bin/freebubbles', ...args], { encoding: 'utf8', timeout: 10000 })
  assert.equal(child.status, 0, child.stdout + child.stderr)
  return child.stdout.replaceAll('\r', '')
}

test('one catch-up call has what a reaction and a reply need, and looking tells nobody', { timeout: 60000 }, async t => {
  const { live, arrive } = await box(t)
  await arrive(frame('plan', 1, 'Dinner at 7?', { sender: 'me' }), frame('answer', 2, 'Yes! Can you book it?', { reply_to: 'plan' }),
    frame('elsewhere', 3, 'A secret from another chat', { sender: bo, members: [bo] }),
    frame('forged', 4, 'And this?', { reply_to: 'elsewhere' }), frame('lost', 5, 'Or this?', { reply_to: 'gone' }))
  const { call } = await agent(t)
  const before = live.db.prepare('SELECT * FROM messages').all()
  const { chats: [chat] } = await call('list_chats', { unread: true, query: 'Ann' })
  assert.deepEqual(chat.messages.map(([, from, text, details]) => [from, text, details]), [
    ['Ann Lee', 'Yes! Can you book it?', { id: 'answer', reply_to: 'plan', quote: { from: 'me', text: 'Dinner at 7?' } }],
    ['Ann Lee', 'And this?', { id: 'forged', reply_to: 'elsewhere' }], ['Ann Lee', 'Or this?', { id: 'lost', reply_to: 'gone' }]])
  await call('list_chats')
  await call('read_chat', { chat: 'Ann Lee' })
  await call('get_message', { message: 'answer' })
  assert.deepEqual(live.db.prepare('SELECT * FROM messages').all(), before)
  assert.deepEqual(pushes(), [])

  const [, , , { id }] = chat.messages[0]
  assert.equal((await call('react', { message: id, reaction: 'love' })).state, 'sent')
  assert.equal((await call('send_message', { to: chat.chat, text: 'Booked', reply_to: id })).state, 'sent')
  assert.deepEqual(pushes().map(({ kind, target, reply_to, participants }) => [kind, target ?? reply_to, participants]), [['react', 'answer', [ann]], ['message', 'answer', [ann]]])
})

test('unread, opened, acknowledged and answered are separate facts on the last message', { timeout: 60000 }, async t => {
  const { arrive } = await box(t)
  const { call, last } = await agent(t)
  const facts = async () => {
    const { chats: [{ unread, last: { id, from, my_reaction, read } }] } = await call('list_chats', { query: 'Ann' })
    return { id, from, unread, opened: Boolean(read), my_reaction }
  }
  const question = { id: 'question', from: 'Ann Lee', unread: undefined, opened: true, my_reaction: undefined }
  await arrive(frame('question', 1, 'Can you drive on Friday?'))
  assert.deepEqual(await facts(), { ...question, unread: 1, opened: false })
  const opened = { event: 'message_read_on_device', id: 'question', sender: me, members: [me], time: at(2) }
  await arrive(opened, opened)
  assert.deepEqual(await facts(), question)
  await arrive(heart('hers', 3, 'question'))
  assert.deepEqual(await facts(), question)

  const added = await call('react', { message: 'question', reaction: 'love' })
  assert.deepEqual(await facts(), { ...question, my_reaction: 'love' })
  const [{ time }] = (await call('read_chat', { chat: ann })).messages.filter(({ id }) => id === added.message)
  const replay = heart(added.message, 0, 'question', { sender: 'me', time })
  await arrive(replay, replay)
  assert.deepEqual(await facts(), { ...question, my_reaction: 'love' })

  const later = n => at(10 + n)
  await arrive(heart('removed', 0, 'question', { sender: 'me', enable: false, time: later(1) }), replay)
  assert.deepEqual(await facts(), question)
  await arrive(heart('older', 0, 'question', { sender: 'me', reaction: 'like', time }))
  assert.deepEqual(await facts(), question)
  await arrive(heart('again', 0, 'question', { sender: 'me', reaction: 'emoji', emoji: '🍐', time: later(2) }))
  assert.equal((await last('Ann')).my_reaction, '🍐')

  await arrive(frame('second', 0, 'And on Saturday?', { time: later(3) }))
  assert.deepEqual(await facts(), { ...question, id: 'second', unread: 1, opened: false })
  assert.equal((await call('mark_read', { chat: ann })).state, 'sent')
  assert.deepEqual(await facts(), { ...question, id: 'second' })
  await arrive(frame('mine', 0, 'Yes', { sender: 'me', time: later(4) }))
  assert.deepEqual(await facts(), { ...question, id: 'mine', from: 'me', opened: false })
})

test('in a group only my own reaction counts, and a remote client gets the same facts', { timeout: 60000 }, async t => {
  const { home, arrive } = await box(t)
  await arrive(frame('trip', 1, 'Who drives?', inGroup), heart('theirs', 2, 'trip', { ...inGroup, sender: bo }))
  const { resource } = await service(t, { mode: 'live' })
  const { call } = await connect(t, resource, readFileSync(join(home, 'openbubbles/write.token'), 'utf8'))
  const listed = async () => (await call('list_chats')).result.chats.find(({ chat }) => chat === group).last
  assert.deepEqual(await listed(), { id: 'trip', from: 'Ann Lee', time: at(1).replace(/\.\d+/, ''), text: 'Who drives?' })
  await arrive(heart('mine', 3, 'trip', { ...inGroup, sender: 'me', reaction: 'like' }))
  assert.equal((await listed()).my_reaction, 'like')
  const { result } = await call('list_chats', { unread: true })
  assert.deepEqual(result.chats, [])
})

test('a failed SMS is not a reply: it says so, and the messages before it stay unread until the iPhone confirms it', { timeout: 60000 }, async t => {
  const { arrive } = await box(t)
  await arrive(frame('one', 1, 'Are you there?', relayed), frame('two', 2, 'Hello?', relayed))
  process.env.FAKE_SMS = 'pending'
  const { call, last } = await agent(t)
  const unread = async () => (await call('list_chats', { unread: true })).chats.flatMap(({ messages }) => messages.map(([, , , { id }]) => id))
  assert.deepEqual(await unread(), ['one', 'two'])
  const time = at(3)
  await arrive(frame('reply', 3, 'Yes', { sender: 'me', service: 'sms', sms: { is_phone: false, using_number: phone } }))
  assert.deepEqual([await unread(), (await last('Ann')).failed], [[], undefined])
  const confirm = (id, ok) => ({ event: 'sms_confirm_sent', id, ok, sender: me, members: [ann], target: 'reply', time })
  await arrive(confirm('no', false))
  assert.deepEqual(await unread(), ['one', 'two'])
  const { id, from, failed, service: how } = await last('Ann')
  assert.deepEqual([id, from, failed, how], ['reply', 'me', true, 'sms'])
  assert.equal((await call('get_message', { message: 'reply' })).failed, true)
  assert.deepEqual((await call('read_chat', { chat: ann })).messages.map(m => [m.id, m.failed]), [['one', undefined], ['two', undefined], ['reply', true]])
  for (const args of [['chats'], ['read', ann], ['message', 'reply']]) assert.match(terminal(...args), /Yes \[failed\]/)
  await arrive(confirm('yes', true))
  assert.deepEqual([await unread(), (await last('Ann')).failed], [[], undefined])
})

test('me is always the owner, also when a contact is saved as me', { timeout: 60000 }, async t => {
  const { arrive } = await box(t, { names: [[ann, 'me'], [bo, ' Me ']] })
  await arrive(frame('hers', 1, 'From the contact'), frame('mine', 2, 'From the owner', { sender: 'me' }), frame('answer', 3, 'And back', { reply_to: 'hers' }),
    frame('his', 4, 'In the group', { ...inGroup, title: null, sender: bo }))
  const { call } = await agent(t)
  assert.deepEqual((await call('read_chat', { chat: ann })).messages.map(({ id, from }) => [id, from]), [['hers', '+15550100001'], ['mine', 'me'], ['answer', '+15550100001']])
  assert.equal((await call('get_message', { message: 'hers' })).from, '+15550100001')
  assert.deepEqual((await call('search_messages', { query: 'From the', from: 'me' })).messages.map(({ id }) => id), ['mine'])
  assert.equal((await call('list_chats')).chats.find(({ chat }) => chat === ann).last.from, '+15550100001')
  const { chats } = await call('list_chats', { unread: true })
  assert.deepEqual(chats.map(({ name, members, messages }) => [name, members, messages.map(([, from, , { quote }]) => [from, quote?.from])]), [
    ['+15550100001, +15550100002', ['+15550100001', '+15550100002'], [['+15550100002', undefined]]], ['+15550100001', undefined, [['+15550100001', '+15550100001']]]])
  assert.deepEqual((await call('find_contact', { query: 'me' })).contacts.map(({ name, handle }) => [name, handle]).sort(), [[' Me ', '+15550100002'], ['me', '+15550100001']])
})

test('the approval of Mark Read says who can see it, and exactly that happens', { timeout: 90000 }, async t => {
  const { arrive } = await box(t, { access: 'ask', names: [[ann, 'Ann Lee'], [bo, 'Bo Park'], [cy, 'Cy Moe']] })
  await arrive(frame('direct', 1, 'Hi'), frame('trip', 2, 'Hi all', inGroup), frame('note', 3, 'To myself', { sender: 'me', members: [me] }),
    frame('text', 4, 'By SMS', { ...relayed, members: [cy], own: phone, sms: { ...relayed.sms, from_handle: cy.slice(4) } }), frame('from-me', 5, 'From another of my addresses', { sender: phone, members: [me] }))
  const { client, call } = await agent(t)
  const ask = async chat => (await call('mark_read', { chat })).request_id
  const visible = /Mark the chat with Ann Lee \(\+15550100001\) as read and send a read receipt that they can see\?/
  const own = /Mark the chat with .+ as read on your own devices only\?/
  assert.match(await approve(await ask('Ann Lee')), visible)
  assert.deepEqual(pushes().at(-1).participants, [ann])
  for (const chat of [group, cy, me]) {
    assert.match(await approve(await ask(chat)), own)
    assert.deepEqual([pushes().at(-1).kind, pushes().at(-1).participants], ['read', [pushes().at(-1).sender]])
    assert.ok([me, phone].includes(pushes().at(-1).sender))
  }
  const waiting = await ask(cy)
  await arrive(frame('blue', 6, 'Now by iMessage', { sender: cy, members: [cy], own: phone }))
  assert.match(await approve(waiting), own)
  assert.notDeepEqual(pushes().at(-1).participants, [cy])
  const { description } = (await client.listTools()).tools.find(({ name }) => name === 'mark_read')
  assert.match(description, /one-to-one iMessage chat this sends a read receipt, which the other person can see/)
  assert.match(description, /group or SMS chat only the devices of the owner see it/)
})

test('following older gets every unread chat once with its message IDs, and plain pages stay under the size too', { timeout: 60000 }, async t => {
  const { live } = await box(t, { names: [] })
  const people = Array.from({ length: 260 }, (_, i) => `tel:+1555020${1000 + i}`)
  const id = i => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`
  const members = people.slice(0, 24)
  const put = live.db.prepare('INSERT INTO contacts VALUES (?,?)')
  for (const handle of people) put.run(handle, 'A rather long contact name '.repeat(2) + handle)
  append(live.db, { chats: people.map((chat, i) => i % 2 ? { id: chat, title: chat, members: [chat] } : { id: 'group:' + i, title: 'Team ' + i, members }),
    messages: people.map((chat, i) => ({ id: id(i), chat: i % 2 ? chat : 'group:' + i, sender: chat, time: at(i), text: 'm'.repeat(300), service: 'imessage', content: {} })) })
  const { call } = await agent(t)
  const collect = async (input, next) => {
    const found = []
    for (let page = {}, pages = 0; pages === 0 || next(page); pages++) {
      page = await call('list_chats', { ...input, ...(pages && next(page)) })
      assert.ok(JSON.stringify(page).length < 45000, String(JSON.stringify(page).length))
      found.push(...page.chats.map(chat => chat.messages ? chat.messages.at(-1)[3].id : chat.last.id))
    }
    return found
  }
  const newestFirst = people.map((_, i) => id(i)).toReversed()
  assert.deepEqual(await collect({ unread: true }, ({ older }) => older && { before: older }), newestFirst)
  assert.deepEqual(await collect({ limit: 100 }, ({ next_offset }) => next_offset && { offset: next_offset }), newestFirst)
})

test('a sender cannot fill the page with the ID that a message claims to answer', { timeout: 60000 }, async t => {
  const { arrive } = await box(t)
  await arrive(frame('normal', 1, 'Fine', { sender: bo, members: [bo] }), frame('huge', 2, 'Look', { reply_to: 'x'.repeat(100000) }))
  const { call } = await agent(t)
  for (const page of [await call('list_chats', { unread: true }), await call('read_chat', { chat: ann }), await call('list_chats')]) assert.ok(JSON.stringify(page).length < 45000)
  const { chats } = await call('list_chats', { unread: true })
  assert.deepEqual(chats.map(({ messages }) => messages.map(([, , text, { id }]) => [id, text])), [[['huge', 'Look']], [['normal', 'Fine']]])
})

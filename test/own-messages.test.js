import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { Client } from '@modelcontextprotocol/client'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'
import { saveAccess } from '../src/access.js'
import { clearOnMessage, runOnMessage, setOnMessage, showOnMessage } from '../src/on-message.js'
import { OpenBubbles } from '../src/provider.js'
import { cli, liveFixture } from './support.js'

const friend = 'mailto:friend@example.invalid'
const [ann, bo] = [1, 2].map(n => `tel:+1555010000${n}`)
const words = 'On my way'

const pushes = () => (existsSync(process.env.FAKE_REQUESTS) ? readFileSync(process.env.FAKE_REQUESTS, 'utf8') : '').split('\n')
  .filter(Boolean).map(line => JSON.parse(line)).filter(request => request.method === 'push')

async function until(ready) {
  const deadline = performance.now() + 10000
  while (!ready()) {
    assert.ok(performance.now() < deadline, 'Waited too long.')
    await sleep(10)
  }
}

async function receiver(t) {
  const live = new OpenBubbles()
  t.after(() => { live.engine.close(); if (live.db.isOpen) live.db.close() })
  await live.connect()
  await live.engine.share(live.handles)
  return live
}

// This process runs the engine, as the background service does. The agent sends and waits from its own process.
async function box(t, env = {}) {
  const home = liveFixture(t)
  process.env.FAKE_REQUESTS = join(home, 'requests.ndjson')
  process.env.FAKE_PHONE = 'tel:+15550100009'
  assert.equal(cli('setup', '--no-contacts', '--no-history').connected, true)
  const gate = join(home, 'allow-push')
  Object.assign(process.env, env.hold ? { FAKE_PUSH_GATE: gate } : env)
  t.after(() => { if (!existsSync(gate)) writeFileSync(gate, 'exit') })
  saveAccess('openbubbles', 'send')
  const live = await receiver(t)
  return { home, live, release: () => writeFileSync(gate, 'go on') }
}

const message = (id, chat, data) => ({ event: 'message', id, sender: chat, members: [chat], service: 'imessage', time: new Date().toISOString(),
  parts: [{ type: 'text', idx: 0, text: words }], ack: `ack-${id}`, ...data })
const typed = (id, chat, data) => message(id, chat, { sender: 'me', ...data })

async function agent(t) {
  const client = new Client({ name: 'agent', version: '1' })
  const transport = new StdioClientTransport({ command: 'bin/freebubbles', args: ['mcp'], env: { ...process.env }, stderr: 'ignore' })
  t.after(() => client.close())
  await client.connect(transport)
  const call = async (name, input) => JSON.parse((await client.callTool({ name, arguments: input })).content[0].text)
  return { call, pid: transport.pid }
}

// Follows the cursor to the end, in both interfaces, and gives each message as often as it came.
async function follow(call, after, chat) {
  const seen = []
  for (let cursor = after; ;) {
    const page = await call('wait_for_messages', { after: cursor, timeout: 0, ...(chat && { chat }) })
    const { mode, ...same } = cli('wait', ...(chat ? ['--chat', chat] : []), '--after', String(cursor), '--timeout', '0')
    assert.deepEqual(same, page)
    if (!page.messages.length) return { seen, cursor: page.cursor }
    seen.push(...page.messages.map(item => item.id))
    cursor = page.cursor
  }
}

test('the same words from the phone reach a wait once while a send is on its way, and the send itself never does', { timeout: 30000 }, async t => {
  const { live, release } = await box(t, { hold: true })
  const { call } = await agent(t)
  const start = live.latest()
  const sending = call('send_message', { to: friend, text: words, request_id: 'in-flight' })
  await until(() => pushes().length)
  await live.receive(typed('other-chat', ann))
  await live.receive(typed('same-chat', friend))
  await live.receive(message('answer', ann))
  const { seen, cursor } = await follow(call, start)
  assert.deepEqual(seen, ['other-chat', 'same-chat', 'answer'])
  assert.deepEqual((await follow(call, start, ann)).seen, ['other-chat', 'answer'])
  release()
  const sent = await sending
  assert.equal(sent.state, 'sent')
  assert.deepEqual((await follow(call, cursor)).seen, [])
  assert.deepEqual((await follow(call, start)).seen, seen)
  assert.ok((await call('read_chat', { chat: friend })).messages.some(item => item.id === sent.message))
  assert.equal(pushes().length, 1)
})

test('an unconfirmed send hides only its own echo, also when that comes late', { timeout: 30000 }, async t => {
  const { live } = await box(t, { FAKE_FAILURE: 'send_failed' })
  const { call } = await agent(t)
  const start = live.latest()
  const send = () => call('send_message', { to: friend, text: words, request_id: 'uncertain' })
  await send()
  const state = async () => (await call('get_request', { request_id: 'uncertain' })).state
  assert.equal(await state(), 'unconfirmed')
  await live.receive(typed('other-chat', ann))
  const { seen, cursor } = await follow(call, start)
  assert.deepEqual(seen, ['other-chat'])
  assert.equal((await send()).state, 'unconfirmed')
  await live.receive(typed(pushes()[0].uuid, friend))
  assert.deepEqual((await follow(call, cursor)).seen, [])
  assert.equal(await state(), 'sent')
  assert.equal(pushes().length, 1)
})

test('a photo without words from the phone is not taken for a tapback that nobody confirmed', { timeout: 30000 }, async t => {
  const { live } = await box(t, { FAKE_FAILURE: 'send_failed' })
  const { call } = await agent(t)
  const start = live.latest()
  await call('react', { message: 'first', reaction: 'love', request_id: 'tapback-1' })
  assert.equal((await call('get_request', { request_id: 'tapback-1' })).state, 'unconfirmed')
  await live.receive(typed('photo', ann, { parts: [{ type: 'attachment', idx: 0, name: 'a.jpg', mime: 'image/jpeg', uti: 'public.jpeg', size: 3, source: { inline: 'eHh4' } }] }))
  assert.deepEqual((await follow(call, start)).seen, ['photo'])
})

test('a request that waits for approval hides nothing before or after the owner approves it', { timeout: 30000 }, async t => {
  const { live } = await box(t, { FAKE_FAILURE: 'send_failed' })
  saveAccess('openbubbles', 'ask')
  const { call } = await agent(t)
  const start = live.latest()
  assert.equal((await call('send_message', { to: friend, text: words, request_id: 'approval-1' })).state, 'needs_approval')
  await live.receive(typed('before', ann))
  const { seen, cursor } = await follow(call, start)
  assert.deepEqual([seen, pushes().length], [['before'], 0])
  await once(spawn('python3', ['test/terminal.py', 'approve', 'approval-1', 'y', '--mode', 'live'], { stdio: 'ignore' }), 'close')
  assert.equal((await call('get_request', { request_id: 'approval-1' })).state, 'unconfirmed')
  await live.receive(typed('after', ann))
  const later = await follow(call, cursor)
  assert.deepEqual(later.seen, ['after'])
  await live.receive(typed(pushes()[0].uuid, friend))
  assert.deepEqual((await follow(call, later.cursor)).seen, [])
  assert.equal(pushes().length, 1)
})

test('after the sender and the receiver stop midway, the old cursor still brings the message from the phone once', { timeout: 30000 }, async t => {
  const { live } = await box(t, { hold: true })
  const sender = await agent(t)
  const start = live.latest()
  sender.call('send_message', { to: friend, text: words, request_id: 'cut-short' }).catch(() => {})
  await until(() => pushes().length)
  process.kill(sender.pid, 'SIGKILL')
  live.engine.close()
  live.db.close()
  delete process.env.FAKE_PUSH_GATE
  const again = await receiver(t)
  const { call } = await agent(t)
  assert.equal((await call('get_request', { request_id: 'cut-short' })).state, 'unconfirmed')
  await again.receive(typed('other-chat', ann))
  const { seen, cursor } = await follow(call, start)
  assert.deepEqual(seen, ['other-chat'])
  await again.receive(typed(pushes()[0].uuid, friend))
  assert.deepEqual((await follow(call, cursor)).seen, [])
  assert.equal(pushes().length, 1)
})

// Nobody has seen which ID the iPhone gives an SMS that it sends for us, if it reports that one back.
test('an unconfirmed SMS hides the same words in its own chat, but not in another', { timeout: 30000 }, async t => {
  const { live } = await box(t, { FAKE_FAILURE: 'send_failed' })
  const { call } = await agent(t)
  const start = live.latest()
  await call('send_message', { to: ann, text: words, sms: true, request_id: 'sms-direct' })
  await call('send_message', { to: [ann, bo], text: words, sms: true, request_id: 'sms-group' })
  assert.deepEqual(pushes().map(request => request.service), ['sms', 'sms'])
  await live.receive(typed('relayed', ann, { service: 'sms' }))
  await live.receive(typed('relayed-group', ann, { service: 'sms', members: [ann, bo], isGroup: true }))
  await live.receive(typed('other-chat', bo, { service: 'sms' }))
  await live.receive(typed('other-words', ann, { service: 'sms', parts: [{ type: 'text', idx: 0, text: 'Here' }] }))
  assert.deepEqual((await follow(call, start)).seen, ['other-chat', 'other-words'])
})

test('an unconfirmed SMS does not hide an iMessage or a forwarded reply with the same words in that chat', { timeout: 30000 }, async t => {
  const { live } = await box(t, { FAKE_FAILURE: 'send_failed' })
  const { call } = await agent(t)
  const start = live.latest()
  await call('send_message', { to: ann, text: words, sms: true, request_id: 'sms-direct' })
  assert.equal((await call('get_request', { request_id: 'sms-direct' })).state, 'unconfirmed')
  await live.receive(typed('unknown-service', ann, { service: undefined, parts: undefined, text: words }))
  await live.receive(typed('own-imessage', ann))
  const sms = { is_phone: false, using_number: process.env.FAKE_PHONE, from_handle: ann.slice(4) }
  await live.receive(typed('forwarded', ann, { service: 'sms', sms }))
  const { seen, cursor } = await follow(call, start, ann)
  assert.deepEqual(seen, ['own-imessage', 'forwarded'])
  await live.receive(typed(pushes()[0].uuid, ann))
  assert.deepEqual((await follow(call, cursor, ann)).seen, [])
})

test('the on-message command gets the message from the phone, and one left over is listed as missed', { timeout: 30000 }, async t => {
  const { home, live } = await box(t, { FAKE_FAILURE: 'send_failed' })
  const { call } = await agent(t)
  await call('send_message', { to: friend, text: words, request_id: 'uncertain' })
  const log = join(home, 'log')
  setOnMessage(live.db, ['sh', '-c', 'cat >> "$0"', log])
  const stop = new AbortController()
  t.after(() => stop.abort())
  const running = runOnMessage(live, { retryDelay: 10, stop: stop.signal })
  await live.receive(typed('other-chat', ann))
  await until(() => showOnMessage(live.db).last_run)
  assert.deepEqual(readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line).messages.map(item => item.id)), [['other-chat']])
  stop.abort()
  await running.catch(() => {})
  await live.receive(typed('left-over', ann))
  await live.receive(typed(pushes()[0].uuid, friend))
  assert.equal(clearOnMessage(live.db, after => live.arrivals({ after, limit: -1 }).messages).missed, 1)
})

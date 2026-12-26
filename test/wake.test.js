import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import test from 'node:test'
import { Client } from '@modelcontextprotocol/client'
import { EventsClientExtension } from '@modelcontextprotocol/client/ext/events'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'
import { saveAccess } from '../src/access.js'
import { changeOrTimeout, OpenBubbles } from '../src/provider.js'
import { restAfter } from '../src/wake.js'
import { cli, liveFixture } from './support.js'

const friend = 'mailto:friend@example.invalid'
const stranger = 'tel:+15550100001'

function terminal(chat) {
  const child = spawnSync('python3', ['test/terminal.py', 'wake', chat, '', '--mode', 'live'],
    { encoding: 'utf8', timeout: 10000 })
  assert.equal(child.status, 0, child.stdout + child.stderr)
}

async function box(t) {
  const home = liveFixture(t)
  process.env.FAKE_REQUESTS = join(home, 'requests.ndjson')
  assert.equal(cli('setup', '--no-contacts', '--no-history').connected, true)
  const live = new OpenBubbles()
  t.after(() => { live.engine.close(); live.db.close() })
  await live.connect()
  await live.engine.share(live.handles)
  const receive = (id, { sender = friend, chat = sender, ...data } = {}) => live.engine.child.stdio[3].push(Buffer.from(JSON.stringify({
    event: 'message', id, sender, members: [chat], service: 'imessage', time: new Date().toISOString(), parts: [{ type: 'text', idx: 0, text: `text of ${id}` }], ...data
  }) + '\n'))
  receive('before')
  receive('before-stranger', { sender: stranger })
  await live.engine.call('status')
  return { live, receive }
}

async function agent(t, mode = { pin: '2026-07-28' }) {
  const events = new EventsClientExtension()
  const client = new Client({ name: 'agent', version: '1' }, { versionNegotiation: { mode }, extensions: [events] })
  await client.connect(new StdioClientTransport({ command: 'bin/freebubbles', args: ['mcp'], env: { ...process.env }, stderr: 'inherit' }))
  t.after(() => client.close())
  return { client, events }
}

function follow(subscription) {
  const got = []
  const ended = (async () => { for await (const event of subscription) got.push(event) })().catch(error => error)
  const until = async count => {
    for (let tries = 0; got.length < count; tries++) {
      assert.ok(tries < 1000, `only ${got.length} of ${count} events arrived`)
      await sleep(20)
    }
  }
  return { got, ended, until }
}

const chats = event => event.data.chats

test('events are off until the owner allows a chat in a terminal, and older clients never see them', { timeout: 40000 }, async t => {
  await box(t)
  const plain = await agent(t)
  assert.equal(plain.events.supported, false)
  assert.deepEqual(plain.client.getServerCapabilities(), { tools: {} })
  const { tools } = await plain.client.listTools()
  const instructions = plain.client.getInstructions()

  assert.equal(cli('wake', friend).error.code, 'owner_required')
  assert.deepEqual(cli('wake').chats, [])
  terminal(friend)
  assert.deepEqual(cli('wake').chats.map(row => row.chat), [friend])

  const older = await agent(t, 'legacy')
  assert.equal(older.client.getNegotiatedProtocolVersion(), '2025-11-25')
  assert.deepEqual(older.client.getServerCapabilities(), plain.client.getServerCapabilities())
  for (const { client } of [older, await agent(t)]) {
    assert.deepEqual((await client.listTools()).tools, tools)
    assert.equal(client.getInstructions(), instructions)
  }
  assert.deepEqual(cli('wake', friend, '--off').chats, [])
})

test('a message from an allowed chat wakes the agent once, without its text, and nobody else can', { timeout: 40000 }, async t => {
  const { receive } = await box(t)
  terminal(friend)
  const { events } = await agent(t)
  const { got, until } = follow(await events.subscribe({ name: 'message.received' }))
  receive('stranger', { sender: stranger })
  receive('own', { sender: 'me', chat: friend })
  await sleep(1500)
  assert.equal(got.length, 0)
  const start = performance.now()
  receive('hello')
  await until(1)
  assert.ok(performance.now() - start < 900, 'pushed, not polled')
  assert.deepEqual(chats(got[0]), [{ chat: friend, new_messages: 1 }])
  assert.equal(got[0].eventId, 'hello')
  assert.ok(!JSON.stringify(got[0]).includes('text of'))
  await assert.rejects(events.subscribe({ name: 'message.received', arguments: { chat: stranger } }), { kind: 'forbidden' })
  terminal(stranger)
  const filtered = follow(await events.subscribe({ name: 'message.received', arguments: { chat: friend } }))
  receive('other-allowed', { sender: stranger })
  receive('only-friend')
  await filtered.until(1)
  assert.deepEqual(chats(filtered.got[0]), [{ chat: friend, new_messages: 1 }])
})

test('a burst becomes one more event, and a message sent by the agent does not count', { timeout: 60000 }, async t => {
  const { receive } = await box(t)
  terminal(friend)
  saveAccess('openbubbles', 'send')
  const { client, events } = await agent(t)
  const { got, until } = follow(await events.subscribe({ name: 'message.received' }))
  receive('one')
  await until(1)
  for (let i = 0; i < 150; i++) receive(`burst-${i}`)
  const sent = await client.callTool({ name: 'send_message', arguments: { to: friend, text: 'from the agent' } })
  assert.equal(JSON.parse(sent.content[0].text).state, 'sent')
  await until(2)
  await sleep(1500)
  assert.deepEqual(got.map(event => chats(event)[0].new_messages), [1, 150])
})

test('an agent that was away gets what it missed as one event, and removing the chat ends the subscription', { timeout: 60000 }, async t => {
  const { receive, live } = await box(t)
  terminal(friend)
  const first = await agent(t)
  const before = await first.events.subscribe({ name: 'message.received' })
  const { cursor } = before
  await first.client.close()
  for (let i = 0; i < 250; i++) receive(`missed-${i}`)
  await live.engine.call('status')
  const { events } = await agent(t)
  const subscription = await events.subscribe({ name: 'message.received', cursor })
  const { got, ended, until } = follow(subscription)
  await until(1)
  assert.deepEqual(chats(got[0]), [{ chat: friend, new_messages: 250 }])
  assert.equal(cli('wake', '--off').chats.length, 0)
  receive('too late')
  const error = await ended
  assert.equal(error?.kind, 'forbidden')
  assert.equal(got.length, 1)
})

test('a chat that never stops wakes the agent at most 40 times in any hour', () => {
  const times = []
  for (let now = 0; now < 5 * 3600000; now += restAfter(times.slice(-20), now)) {
    times.push(now)
    assert.ok(times.length <= 200)
  }
  assert.equal(times[1] - times[0], 10000)
  for (const start of times) assert.ok(times.filter(time => time >= start && time < start + 3600000).length <= 40)
})

test('a stored message still wakes a subscriber if the receiver skips its change notice', { timeout: 45000 }, async t => {
  const { live, receive } = await box(t)
  terminal(friend)
  const { events } = await agent(t)
  const subscription = await events.subscribe({ name: 'message.received' })
  const { got, until } = follow(subscription)
  await sleep(1500)
  const notifyChange = live.engine.notifyChange
  let skipped = 0
  live.engine.notifyChange = () => { skipped++ }
  try {
    receive('without-notice')
    await live.engine.call('status')
    assert.ok(live.db.prepare('SELECT id FROM messages WHERE id=?').get('without-notice'))
    assert.equal(skipped, 1)
    await until(1)
    assert.deepEqual(got.map(event => [event.eventId, chats(event)]), [
      ['without-notice', [{ chat: friend, new_messages: 1 }]]
    ])
    await subscription.cancel()
  } finally {
    live.engine.notifyChange = notifyChange
  }
})

test('repeated timeouts do not accumulate callbacks on the pending receiver notice', async () => {
  const { promise, resolve } = Promise.withResolvers()
  const then = promise.then.bind(promise)
  let callbacks = 0
  promise.then = (...args) => {
    callbacks++
    return then(...args)
  }
  for (let i = 0; i < 5; i++) await changeOrTimeout(promise, 1)
  const stop = new AbortController()
  const cancelled = changeOrTimeout(promise, 60000, stop.signal)
  const waiting = changeOrTimeout(promise, 60000)
  stop.abort()
  await assert.rejects(cancelled, { name: 'AbortError' })
  resolve()
  await waiting
  assert.equal(callbacks, 1)
})

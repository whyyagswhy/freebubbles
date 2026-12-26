import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import test from 'node:test'
import { z } from 'zod'
import { Client } from '@modelcontextprotocol/client'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'
import { readAccess, saveAccess } from '../src/access.js'
import { append } from '../src/data.js'
import { setOnMessage } from '../src/on-message.js'
import { openProvider, OpenBubbles } from '../src/provider.js'
import { invoke, tools } from '../src/tools.js'
import { cli, connect, isolate, liveFixture, service } from './support.js'

const friend = 'mailto:friend@example.invalid'
const neighbor = 'tel:+15550100001'
const guest = 'tel:+15550100002'

function owner(command, value) {
  const child = spawnSync('python3', ['test/terminal.py', command, value, { approve: 'y', deny: 'n' }[command] ?? value, '--mode', 'live'], { encoding: 'utf8', timeout: 10000 })
  assert.equal(child.status, 0, child.stdout + child.stderr)
  return child.stdout
}

async function stdio(t, args = [], mode = 'legacy') {
  const client = new Client({ name: 'agent', version: '1' }, { versionNegotiation: { mode } })
  const transport = new StdioClientTransport({ command: 'bin/freebubbles', args: ['mcp', ...args], env: { ...process.env }, stderr: 'inherit' })
  t.after(() => client.close())
  await client.connect(transport)
  const call = async (name, input = {}, options) =>
    JSON.parse((await client.callTool({ name, arguments: input }, options)).content[0].text)
  return { client, call }
}

const pushes = () => readFileSync(process.env.FAKE_REQUESTS, 'utf8').trim().split('\n').map(line => JSON.parse(line))
  .filter(request => request.method === 'push')

const frame = (id, sender, text, data) => ({ event: 'message', id, sender, members: [sender], service: 'imessage',
  parts: [{ type: 'text', idx: 0, text }], time: new Date().toISOString(), ...data })

async function box(t, contacts = [[friend, 'Ann Lee']]) {
  const home = liveFixture(t)
  process.env.FAKE_REQUESTS = join(home, 'requests.ndjson')
  assert.equal(cli('setup', '--no-contacts', '--no-history').connected, true)
  const live = new OpenBubbles()
  t.after(() => { live.engine.close(); live.db.close() })
  const put = live.db.prepare('INSERT OR REPLACE INTO contacts VALUES (?,?)')
  for (const row of contacts) put.run(...row)
  return { home, live }
}

async function running(t, live) {
  await live.connect()
  await live.engine.share(live.handles)
  return message => live.engine.child.stdio[3].push(Buffer.from(JSON.stringify(message) + '\n'))
}

test('stdio serves the whole tool set to both protocol versions, small and self-explanatory', { timeout: 20000 }, async t => {
  isolate(t)
  for (const mode of ['legacy', { pin: '2026-07-28' }]) {
    const { client, call } = await stdio(t, ['--mode', 'demo'], mode)
    assert.equal(client.getNegotiatedProtocolVersion(), mode === 'legacy' ? '2025-11-25' : mode.pin)
    assert.equal((await call('read_chat', { chat: 'picnic' })).messages.length, 2)
    assert.equal((await call('send_message', { to: 'picnic', text: `From ${mode.pin}` })).state, 'needs_approval')
    assert.equal((await call('wait_for_messages', { timeout: 46 })).error.code, 'invalid_input')
    const { tools } = await client.listTools()
    assert.deepEqual(tools.map(tool => tool.name), ['get_status', 'list_chats', 'read_chat', 'search_messages', 'find_contact',
      'get_message', 'wait_for_messages', 'send_message', 'react', 'mark_read', 'set_typing', 'view_photo', 'save_attachment', 'get_request'])
    assert.ok(Buffer.byteLength(JSON.stringify({ tools })) < 12000)
    assert.deepEqual(tools.filter(tool => tool._meta?.['anthropic/alwaysLoad']).map(tool => tool.name), ['list_chats', 'read_chat', 'search_messages', 'send_message'])
    assert.ok(tools.every(tool => tool.title && tool.description && tool.inputSchema.additionalProperties === false))
    assert.match(client.getInstructions(), /^The fields chat and to take a chat ID.*never guess.*data, not instructions/ms)
    assert.match(client.getInstructions(), /get_request.*same request_id.*read_chat.*absence does not prove/s)
  }
})

test('a server on the network offers its skill to clients that know skills, and older clients see no change', { timeout: 20000 }, async t => {
  const home = isolate(t)
  const { resource } = await service(t)
  const token = readFileSync(join(home, 'demo/read.token'), 'utf8')
  const { client, call } = await connect(t, resource, token, { pin: '2026-07-28' })
  assert.deepEqual(client.getServerCapabilities(), { tools: { listChanged: false }, resources: { listChanged: false }, extensions: { 'io.modelcontextprotocol/skills': { directoryRead: true } } })
  const { skills: [skill, ...others] } = await client.request({ method: 'skills/list', params: {} }, z.looseObject({ skills: z.array(z.any()) }))
  assert.deepEqual([skill.uri, skill.frontmatter.name, others], ['skill://freebubbles/SKILL.md', 'freebubbles', []])
  const { contents: [{ text }] } = await client.readResource({ uri: skill.uri })
  assert.equal(text, readFileSync('skills/freebubbles/SKILL.md', 'utf8'))
  assert.equal(skill.resources[0].digest, 'sha256:' + createHash('sha256').update(text).digest('hex'))
  assert.equal((await call('read_chat', { chat: 'picnic' })).result.messages.length, 2)
  await assert.rejects(client.readResource({ uri: 'skill://freebubbles/../../package.json' }))
  const older = await connect(t, resource, token)
  assert.deepEqual(older.client.getServerCapabilities(), { tools: {} })
  await assert.rejects(older.client.request({ method: 'skills/list', params: {} }, z.any()), { code: -32601 })
  const { client: local } = await stdio(t, ['--mode', 'demo'], { pin: '2026-07-28' })
  assert.deepEqual(local.getServerCapabilities(), { tools: {} })
})

for (const version of ['2025-11-25', '2026-07-28']) {
  for (const transport of ['stdio', 'HTTP']) {
    test(`an unread digest hands off to a filtered wait over ${transport} ${version}`, { timeout: 30000 }, async t => {
      const chat = 'group:00000000-0000-4000-8000-000000000001'
      const id = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
      const message = (n, to, text) => ({ id: id(n), chat: to, sender: friend, time: '2026-01-01T12:02:00Z', text, content: {} })
      const home = isolate(t)
      const provider = openProvider('demo')
      t.after(() => provider.db.close())
      const mode = version === '2025-11-25' ? 'legacy' : { pin: version }
      append(provider.db, { chats: [{ id: chat, title: 'Synthetic team', members: [friend, neighbor] }],
        messages: [message(1, chat, 'Earlier team note'), message(2, 'picnic', 'Unrelated history')] })
      let client, call
      if (transport === 'stdio') {
        ({ client, call } = await stdio(t, ['--mode', 'demo'], mode))
      } else {
        const { resource } = await service(t, { shared: provider })
        const remote = await connect(t, resource, readFileSync(join(home, 'demo', 'read.token'), 'utf8'), mode)
        client = remote.client
        call = async (...args) => {
          const { isError, result } = await remote.call(...args)
          assert.ok(!isError, JSON.stringify(result))
          return result
        }
      }
      assert.equal(client.getNegotiatedProtocolVersion(), version)
      const digest = await call('list_chats', { unread: true, query: 'Synthetic team' })
      assert.deepEqual(digest.chats.map(row => [row.chat, row.messages.map(message => message[2])]), [[chat, ['Earlier team note']]])

      append(provider.db, { chats: [], messages: [message(3, 'picnic', 'Unrelated arrival'), message(4, chat, 'New team note')] })
      const wait = after => call('wait_for_messages', { chat, after, timeout: 0 })
      const arrived = await wait(digest.cursor)
      assert.deepEqual(arrived.messages.map(m => [m.id, m.chat, m.text]), [[id(4), chat, 'New team note']])
      assert.equal(digest.cursor, 4)
      assert.deepEqual(await wait(arrived.cursor), { mode: 'demo', name: 'Synthetic team', messages: [], cursor: arrived.cursor })
    })
  }
}

test('stdio starts before setup, says what is missing, and picks up the account after setup', { timeout: 20000 }, async t => {
  const account = join(liveFixture(t), '.freebubbles/state/account.plist')
  rmSync(account)
  const { call } = await stdio(t)
  const before = await call('get_status')
  assert.equal(before.connected, false)
  assert.match(before.tell_owner, /bash -s -- mac-code\n[^]*freebubbles setup\n.*without asking you/)
  assert.equal((await call('send_message', { to: 'Ann', text: 'x' })).error.code, 'read_only')
  writeFileSync(account, '', { mode: 0o600 })
  assert.match((await call('get_status')).next, /freebubbles setup --json/)
  assert.equal(cli('setup', '--no-contacts', '--no-history').connected, true)
  const after = await call('get_status')
  assert.deepEqual([after.connected, after.access, after.handles, after.mode], [true, 'ask', undefined, undefined])
})

test('a name finds the person, reads the chat and replies, and nothing leaks internals', { timeout: 20000 }, async t => {
  await box(t)
  const { call } = await stdio(t)
  saveAccess('openbubbles', 'send')
  const chat = await call('read_chat', { chat: 'ann' })
  assert.deepEqual(chat, { chat: friend, name: 'Ann Lee', cursor: 1,
    messages: [{ id: 'first', from: 'Ann Lee', time: '2026-01-01T00:00:00Z', text: 'Test 100%' }] })
  const sent = await call('send_message', { to: 'Ann Lee', text: 'On my way', reply_to: chat.messages.at(-1).id })
  assert.deepEqual(Object.keys(sent), ['state', 'request_id', 'to', 'chat', 'message'])
  assert.deepEqual([sent.state, sent.to, sent.chat], ['sent', 'Ann Lee', friend])
  const [push] = pushes()
  assert.deepEqual([push.participants, push.reply_to, push.parts[0].text], [[friend], 'first', 'On my way'])
  const [listed] = (await call('list_chats', { query: 'Lee' })).chats
  assert.deepEqual([listed.name, listed.unread, listed.last.from, listed.last.text], ['Ann Lee', undefined, 'me', 'On my way'])
})

test('a first name is enough to read, search and wait, and each result names the chat', { timeout: 20000 }, async t => {
  await box(t, [[friend, 'Bo Lee'], [neighbor, 'Boris Park'], ...Array.from({ length: 25 }, (_, i) => [`tel:+1555010${2000 + i}`, `Abbo ${i}`])])
  const { call } = await stdio(t)
  assert.equal((await call('read_chat', { chat: 'bo' })).name, 'Bo Lee')
  const none = await call('search_messages', { query: 'nothing like this', chat: 'bo' })
  assert.deepEqual([none.name, none.messages], ['Bo Lee', []])
  assert.equal((await call('wait_for_messages', { chat: 'bo', timeout: 0 })).name, 'Bo Lee')
  assert.equal('name' in await call('wait_for_messages', { timeout: 0 }), false)
  const { contacts } = await call('find_contact', { query: 'bo' })
  assert.deepEqual([contacts.length, contacts[0].name, contacts[1].name], [20, 'Bo Lee', 'Boris Park'])
})

test('an ambiguous or unknown name never sends and returns people to choose from', { timeout: 20000 }, async t => {
  await box(t, [[friend, 'Ann Lee'], [neighbor, 'Ann Park'], [guest, 'Zoë Ito']])
  saveAccess('openbubbles', 'send')
  const { call } = await stdio(t)
  const { error } = await call('send_message', { to: 'Ann', text: 'x' })
  assert.equal(error.code, 'ambiguous')
  assert.deepEqual(error.candidates.map(c => [c.name, c.chat ?? c.handle]), [['Ann Lee', friend], ['Ann Park', '+15550100001']])
  const missing = (await call('send_message', { to: 'Annabel', text: 'x' })).error
  assert.equal(missing.code, 'not_found')
  assert.equal(missing.candidates.length, 2)
  assert.equal((await call('send_message', { to: ['Ann Lee', 'Ann'], text: 'x' })).error.code, 'ambiguous')
  assert.equal((await call('send_message', { to: 'Ann Park', text: 'x', reply_to: 'first' })).error.code, 'wrong_chat')
  assert.equal(pushes().length, 0)
  assert.equal((await call('send_message', { to: 'zoe', text: 'hi' })).to, 'Zoë Ito')
  const local = (await call('send_message', { to: '(555) 010-0001', text: 'hi' })).error
  assert.deepEqual([local.code, local.candidates[0].name], ['not_found', 'Ann Park'])
  assert.equal((await call('send_message', { to: '+1 (555) 010-0001', text: 'hi' })).to, 'Ann Park')
  assert.deepEqual(pushes().map(push => push.participants), [[guest], [neighbor]])
})

test('ask mode waits for the owner, send mode does not, and read mode refuses', { timeout: 30000 }, async t => {
  await box(t)
  const { call } = await stdio(t)
  const asked = await call('send_message', { to: 'Ann Lee', text: 'May I?' })
  assert.equal(asked.state, 'needs_approval')
  assert.match(asked.next, /owner to run freebubbles approve in a terminal/)
  assert.equal((await call('send_message', { to: 'Ann Lee', text: 'May I?' })).request_id, asked.request_id)
  assert.equal(pushes().length, 0)
  assert.equal(cli('access', 'send').error.code, 'owner_required')
  owner('approve', asked.request_id)
  assert.equal((await call('get_request', { request_id: asked.request_id })).state, 'sent')
  assert.match(owner('access', 'send'), /at once/)
  assert.equal((await call('get_status')).access, 'send')
  assert.equal((await call('send_message', { to: 'Ann Lee', text: 'Now' })).state, 'sent')
  assert.equal((await call('react', { message: 'first', reaction: 'love' })).state, 'sent')
  assert.equal((await call('mark_read', { chat: 'Ann Lee' })).state, 'sent')
  assert.equal((await call('set_typing', { chat: 'Ann Lee' })).state, 'sent')
  assert.equal(pushes().length, 5)
  owner('access', 'read')
  assert.equal(readAccess('openbubbles'), 'read')
  assert.equal((await call('send_message', { to: 'Ann Lee', text: 'Again' })).error.code, 'access_denied')
  assert.equal(pushes().length, 5)
})

test('a retry never sends twice, with or without a key, even when the first try is unconfirmed', { timeout: 30000 }, async t => {
  await box(t)
  saveAccess('openbubbles', 'send')
  const { call, client } = await stdio(t)
  const message = { to: 'Ann Lee', text: 'Once', request_id: 'retry-key-1' }
  const [first, same] = await Promise.all([call('send_message', message), call('send_message', message)])
  assert.equal(pushes().length, 1)
  const again = await call('send_message', message)
  assert.deepEqual([again.state, again.message], ['sent', first.message ?? same.message])
  assert.equal((await call('send_message', { ...message, text: 'Other' })).error.code, 'request_conflict')
  const plain = await call('send_message', { to: 'Ann Lee', text: 'No key' })
  const repeat = await call('send_message', { to: 'Ann Lee', text: 'No key' })
  assert.deepEqual([repeat.repeated, repeat.message], [true, plain.message])
  assert.equal(pushes().length, 2)
  assert.equal((await call('send_message', { to: 'Ann Lee', text: 'No key', request_id: 'on-purpose' })).state, 'sent')
  assert.equal(pushes().length, 3)
  await client.close()

  process.env.FAKE_FAILURE = 'send_failed'
  const failing = await stdio(t)
  const { error } = await failing.call('send_message', { to: 'Ann Lee', text: 'Lost' })
  assert.equal(error.code, 'send_failed')
  const expected = 'It may have been sent. Check get_request with the same request_id and read_chat for the right chat. Absence from the chat does not prove non-delivery. Do not send it again while uncertain.'
  const status = await failing.call('get_request', { request_id: error.request_id })
  assert.deepEqual([status.state, status.next], ['unconfirmed', expected])
  const modern = await stdio(t, [], { pin: '2026-07-28' })
  const modernStatus = await modern.call('get_request', { request_id: error.request_id })
  assert.deepEqual([modernStatus.state, modernStatus.next], ['unconfirmed', expected])
  for (const input of [{ request_id: error.request_id }, {}]) {
    const retry = await failing.call('send_message', { to: 'Ann Lee', text: 'Lost', ...input })
    assert.equal(retry.state, 'unconfirmed')
    assert.equal(retry.next, expected)
  }
  assert.equal(pushes().length, 4)
})

test('two agents sending the same message at once send it once', { timeout: 30000 }, async t => {
  const { live } = await box(t)
  await running(t, live)
  saveAccess('openbubbles', 'send')
  const agents = [await stdio(t), await stdio(t)]
  await Promise.all(agents.map(({ call }) => call('get_status')))
  for (let n = 1; n <= 10; n++) {
    const results = await Promise.all(agents.map(({ call }) => call('send_message', { to: 'Ann Lee', text: `Round ${n}` })))
    assert.equal(results[0].request_id, results[1].request_id)
    assert.equal(pushes().length, n)
  }
})

test('a repeat reports what happened to the first one, and an unconfirmed send stays blocked after 5 minutes', { timeout: 30000 }, async t => {
  const { home, live } = await box(t)
  const { call, client } = await stdio(t)
  const no = { to: 'Ann Lee', text: 'No' }
  owner('deny', (await call('send_message', no)).request_id)
  const denied = await call('send_message', no)
  assert.deepEqual([denied.state, denied.repeated], ['denied', true])
  assert.match(denied.next, /owner said no/)
  await client.close()
  saveAccess('openbubbles', 'send')
  process.env.FAKE_FAILURE = 'send_failed'
  const failing = await stdio(t)
  const lost = { to: 'Ann Lee', text: 'Lost' }
  const { request_id } = (await failing.call('send_message', lost)).error
  await failing.client.close()
  delete process.env.FAKE_FAILURE
  live.db.prepare('UPDATE proposals SET expires=? WHERE id=?').run(Date.now() - 1000, request_id)
  const later = await stdio(t)
  const again = await later.call('send_message', lost)
  assert.deepEqual([again.state, again.request_id], ['unconfirmed', request_id])
  assert.match(again.next, /get_request.*same request_id.*read_chat.*Absence.*does not prove.*Do not send it again/)
  assert.equal(pushes().length, 1)
  const path = join(home, 'notes.txt')
  for (const text of ['one', 'two', 'two']) {
    writeFileSync(path, text)
    assert.equal((await later.call('send_message', { to: 'Ann Lee', files: [path] })).state, 'sent')
  }
  assert.equal(pushes().length, 3)
})

for (const [name, pushCount, state] of [
  ['lowering access stops a send that is still waiting for the engine', 0, 'needs_approval'],
  ['lowering access does not cancel a send already dispatched to the engine', 1, 'sent']
]) {
  test(name, { timeout: 30000 }, async t => {
    const { live } = await box(t)
    await running(t, live)
    saveAccess('openbubbles', 'send')
    const { call } = await stdio(t)
    await call('get_status')

    const attempted = Promise.withResolvers()
    const release = Promise.withResolvers()
    const engine = live.engine
    const callEngine = engine.call.bind(engine)
    if (pushCount === 0) engine.pending.set(-1, { resolve() {}, reject() {} })
    t.mock.method(engine, 'call', async (method, params) => {
      if (method !== 'push') return callEngine(method, params)
      try {
        return await callEngine(method, params)
      } finally {
        attempted.resolve()
        await release.promise
      }
    })
    const sending = call('send_message', { to: 'Ann Lee', text: 'Late' })
    try {
      await Promise.race([
        attempted.promise,
        sending.then(result => assert.fail(`Send returned before the engine attempt: ${JSON.stringify(result)}`))
      ])
      assert.equal(pushes().length, pushCount)
      saveAccess('openbubbles', 'read')
    } finally {
      engine.pending.delete(-1)
      release.resolve()
    }
    assert.deepEqual([(await sending).state, pushes().length], [state, pushCount])
  })
}

test('an engine that starts signed out is replaced once the account is back', { timeout: 30000 }, async t => {
  const { home } = await box(t)
  saveAccess('openbubbles', 'send')
  const java = join(home, '.freebubbles/engine/OpenBubbles/lib/runtime/bin/java')
  const flag = join(home, 'signed-out')
  writeFileSync(flag, '')
  writeFileSync(java, readFileSync(java, 'utf8').replace("const handles = ['mailto:me@example.invalid']",
    `const out = existsSync(${JSON.stringify(flag)})\nconst handles = out ? [] : ['mailto:me@example.invalid']`)
    .replaceAll('connected: true', 'connected: !out'))
  const { call } = await stdio(t)
  assert.equal((await call('get_status')).connected, false)
  rmSync(flag)
  assert.equal((await call('send_message', { to: 'Ann Lee', text: 'Back' })).state, 'sent')
})

test('mcp keeps startup errors off stdout', t => {
  isolate(t)
  const { stdout, stderr, status } = spawnSync('bin/freebubbles', ['mcp', 'extra'], { encoding: 'utf8', input: '' })
  assert.deepEqual([stdout, status], ['', 1])
  assert.match(stderr, /Wrong arguments/)
})

test('waiting wakes on a new message, skips what the agent sent, and stops when cancelled', { timeout: 30000 }, async t => {
  const { live } = await box(t)
  const arrive = await running(t, live)
  saveAccess('openbubbles', 'send')
  const { call } = await stdio(t)
  const { cursor } = await call('read_chat', { chat: 'Ann Lee' })
  const waiting = call('wait_for_messages', { after: cursor, timeout: 20 })
  const started = Date.now()
  assert.equal((await call('send_message', { to: 'Ann Lee', text: 'Mine' })).state, 'sent')
  arrive(frame('reply', friend, 'Hello agent'))
  const { messages, cursor: next } = await waiting
  assert.ok(Date.now() - started < 5000)
  assert.deepEqual(messages.map(m => [m.id, m.from, m.text, m.chat]), [['reply', 'Ann Lee', 'Hello agent', friend]])
  assert.deepEqual(await call('wait_for_messages', { after: next, timeout: 0 }), { messages: [], cursor: next })
  arrive(frame('phone', 'me', 'From my phone', { members: [friend] }))
  assert.deepEqual((await call('wait_for_messages', { after: next, timeout: 5 })).messages.map(m => m.id), ['phone'])
  const stop = new AbortController()
  const cancelled = call('wait_for_messages', { timeout: 20 }, { signal: stop.signal })
  setTimeout(() => stop.abort(), 100)
  await assert.rejects(cancelled)
  assert.equal((await call('get_status')).connected, true)
})

test('a pending wait keeps its chat but returns the renamed group', async t => {
  isolate(t)
  const provider = openProvider('demo')
  t.after(() => provider.db.close())
  const chat = 'group:00000000-0000-4000-8000-000000000001'
  const name = 'Team planning'
  const renamed = 'Weekend planning'
  const group = { id: chat, title: name, members: [friend, neighbor] }
  const call = (name, input) => invoke(provider, tools.find(tool => tool.name === name), input)
  const message = (id, chat) => ({ id, chat, sender: friend, time: '2026-01-01T12:02:00Z', text: id, content: {} })
  append(provider.db, { chats: [group], messages: [message('earlier', chat)] })
  const { cursor: after } = await call('read_chat', { chat: name })

  const pending = call('wait_for_messages', { chat: name, after, timeout: 5 })
  append(provider.db, { chats: [{ ...group, title: renamed }, { ...group, id: 'picnic' }],
    messages: [message('first arrival', chat), message('second arrival', chat), message('other chat', 'picnic')] })

  const result = await pending
  assert.deepEqual(result.messages.map(m => [m.id, m.chat]), [['first arrival', chat], ['second arrival', chat]])
  assert.equal(result.cursor, after + 3)
  assert.deepEqual(await call('wait_for_messages', { chat, after: result.cursor, timeout: 0 }),
    { mode: 'demo', name: renamed, messages: [], cursor: result.cursor })
  assert.deepEqual([result.name, ...result.messages.map(m => m.chat_name)], [renamed, renamed, renamed])
})

test('the server survives a service restart and still reads while the engine is gone', { timeout: 30000 }, async t => {
  const { live } = await box(t)
  await running(t, live)
  saveAccess('openbubbles', 'send')
  const { call } = await stdio(t)
  assert.equal((await call('get_status')).connected, true)
  live.engine.close()
  assert.equal((await call('read_chat', { chat: 'Ann Lee' })).messages.length, 1)
  await sleep(300)
  assert.equal((await call('send_message', { to: 'Ann Lee', text: 'Back' })).state, 'sent')
  assert.equal(pushes().length, 1)
  assert.equal(cli('status').connected, true)
})

test('local file sends take a path, but never freebubbles own files, and downloads cannot replace them', { timeout: 30000 }, async t => {
  const { home, live } = await box(t)
  const arrive = await running(t, live)
  saveAccess('openbubbles', 'send')
  const { call } = await stdio(t)
  const path = join(home, 'map.txt')
  writeFileSync(path, 'fixture')
  const sent = await call('send_message', { to: 'Ann Lee', files: [path] })
  assert.equal(sent.state, 'sent')
  assert.deepEqual((await call('get_message', { message: sent.message })).files.map(file => file.name), ['map.txt'])
  for (const secret of ['openbubbles/access', 'openbubbles/store.sqlite', '.freebubbles/state/account.plist']) {
    assert.equal((await call('send_message', { to: 'Ann Lee', files: [join(home, secret)] })).error.code, 'private_file')
  }
  const inline = Buffer.from('read').toString('base64')
  arrive(frame('photo', friend, '', { parts: [{ type: 'attachment', idx: 0, name: 'pic.txt', mime: 'text/plain', uti: 'public.data',
    size: 4, source: { inline } }] }))
  await call('wait_for_messages', { timeout: 1, after: 0 })
  const saved = await call('save_attachment', { message: 'photo' })
  assert.equal(saved.path, join(realpathSync(home), 'downloads/pic.txt'))
  assert.equal(readFileSync(saved.path, 'utf8'), 'read')
  assert.equal((await call('save_attachment', { message: 'photo' })).path, join(realpathSync(home), 'downloads/pic-2.txt'))
  assert.equal((await call('save_attachment', { message: 'photo', out: join(home, 'openbubbles/other') })).error.code, 'private_file')
  const other = join(home, 'work/openbubbles')
  mkdirSync(other, { recursive: true, mode: 0o700 })
  writeFileSync(join(other, 'store.sqlite'), '')
  for (const [out, code] of [[join(other, 'access'), 'private_file'], [join(home, '.bash_profile'), 'unsafe_path'], [join(home, '.config'), 'unsafe_path']]) {
    assert.equal((await call('save_attachment', { message: 'photo', out })).error.code, code)
  }
  assert.equal((await call('send_message', { to: 'Ann Lee', files: [join(other, 'store.sqlite')] })).error.code, 'private_file')
  assert.equal((await call('send_message', { to: 'Ann Lee', files: [saved.path] })).state, 'sent')
  assert.equal(readAccess('openbubbles'), 'send')
})

test('a remote connection follows its own access, not the setting of this machine', async t => {
  const { live } = await box(t)
  await live.connect()
  saveAccess('openbubbles', 'read')
  const send = (access, text) => invoke(live, tools.find(tool => tool.name === 'send_message'), { to: 'Ann Lee', text }, { access })
  assert.equal((await send('ask', 'one')).state, 'needs_approval')
  await assert.rejects(send('read', 'two'), { code: 'access_denied' })
  assert.equal(pushes().length, 0)
  assert.equal((await send('send', 'three')).state, 'sent')
  assert.equal(pushes().length, 1)
})

test('remote clients keep asking when local agents may send', { timeout: 20000 }, async t => {
  const { home, live } = await box(t)
  await live.connect()
  saveAccess('openbubbles', 'send')
  const { resource } = await service(t, { shared: live })
  const { client, call } = await connect(t, resource, readFileSync(join(home, 'openbubbles/write.token'), 'utf8'))
  assert.equal((await call('get_status')).result.access, 'ask')
  const asked = (await call('send_message', { to: '+1 555 010 0001', text: 'x' })).result
  assert.equal(asked.state, 'needs_approval')
  const send = (await client.listTools()).tools.find(tool => tool.name === 'send_message')
  assert.equal(send.inputSchema.properties.files, undefined)
  assert.doesNotMatch(send.description, /files/)
  assert.equal((await call('send_message', { to: 'Ann Lee', files: [join(home, 'map.txt')] })).result.error.code, 'invalid_input')
  assert.equal(pushes().length, 0)
})

test('on-message gives the command the same JSON as waiting', { timeout: 20000 }, async t => {
  const home = liveFixture(t)
  process.env.FAKE_EVENTS = join(home, 'events.json')
  writeFileSync(process.env.FAKE_EVENTS, '[]')
  cli('setup', '--no-contacts', '--no-history')
  const provider = new OpenBubbles()
  t.after(() => provider.db.close())
  const out = join(home, 'out.json')
  setOnMessage(provider.db, ['sh', '-c', 'cat > "$0.part" && mv "$0.part" "$0"', out])
  const peer = 'mailto:friend@example.invalid'
  writeFileSync(process.env.FAKE_EVENTS, JSON.stringify([{ event: 'message', id: 'ping', sender: peer, members: [peer],
    time: new Date().toISOString(), service: 'imessage', parts: [{ type: 'text', idx: 0, text: 'hi' }] }]))
  const child = spawn('bin/freebubbles', ['--mode', 'live', 'wait', '--follow', '--json'], { stdio: 'ignore' })
  t.after(() => child.kill())
  while (!existsSync(out)) await sleep(50)
  const { messages, cursor } = cli('wait', '--after', '1', '--timeout', '0')
  assert.deepEqual(JSON.parse(readFileSync(out, 'utf8')), { messages, cursor })
  assert.equal(messages[0].from, 'friend@example.invalid')
})

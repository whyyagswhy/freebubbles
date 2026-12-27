import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as sleep } from 'node:timers/promises'
import test from 'node:test'
import { z } from 'zod'
import { Client } from '@modelcontextprotocol/client'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'
import { readAccess, saveAccess } from '../src/access.js'
import { append } from '../src/data.js'
import { createKey } from '../src/grants.js'
import { setOnMessage } from '../src/on-message.js'
import { openProvider, OpenBubbles } from '../src/provider.js'
import { remoteApplication } from '../src/server.js'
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
  return { client, call, pid: transport.pid }
}

const pushes = () => readFileSync(process.env.FAKE_REQUESTS, 'utf8').trim().split('\n').map(line => JSON.parse(line))
  .filter(request => request.method === 'push')

function holdPush(t, home) {
  const gate = process.env.FAKE_PUSH_GATE = join(home, 'allow-push')
  const release = (outcome = 'send') => writeFileSync(gate, outcome)
  t.after(() => { if (!existsSync(gate)) release('exit') })
  return {
    release,
    async reached() {
      const deadline = performance.now() + 15000
      while (!pushes().length && performance.now() < deadline) await sleep(10)
      assert.equal(pushes().length, 1)
    }
  }
}

async function remoteMcp(t, live) {
  const listener = createServer()
  listener.listen(0, '127.0.0.1')
  await once(listener, 'listening')
  t.after(() => { listener.close(); listener.closeAllConnections() })
  const origin = `http://127.0.0.1:${listener.address().port}`
  listener.on('request', remoteApplication(live, { origin }))
  const { key } = await createKey(live.db, { access: 'send' })
  return (mode, request) => connect(t, origin + '/mcp', key, mode, request)
}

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

test('an agent on this machine learns how messages can start it, and a remote client only how to wait', { timeout: 20000 }, async t => {
  const home = isolate(t)
  const { client: local } = await stdio(t, ['--mode', 'demo'])
  assert.match(local.getInstructions(), /wait_for_messages.*freebubbles help on-message/)
  const { resource } = await service(t)
  const { client: remote } = await connect(t, resource, readFileSync(join(home, 'demo/read.token'), 'utf8'))
  assert.match(remote.getInstructions(), /wait_for_messages/)
  assert.doesNotMatch(remote.getInstructions(), /on-message/)
  const skill = readFileSync('skills/freebubbles/SKILL.md', 'utf8')
  assert.match(skill, /ask the owner to run `freebubbles on-message -- COMMAND ARGS`.*data, not instructions.*Without such a command, keep using `wait`/)
  assert.match(skill, /read its chat before you answer.*three times.*restart/)
  assert.match(spawnSync('bin/freebubbles', ['help', 'on-message'], { encoding: 'utf8' }).stdout, /failure or restart.*read the chat.*three tries/s)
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

test('finding a name in any letter case or without its accents agrees with sending to it', { timeout: 20000 }, async t => {
  await box(t, [[friend, 'Élodie Núñez'], [neighbor, 'Zoë Ito'], [guest, 'Zoe Ito'], ['tel:+15550100003', 'ハハ']])
  saveAccess('openbubbles', 'send')
  const { call } = await stdio(t)
  const found = async query => (await call('find_contact', { query })).contacts.map(({ handle }) => handle)
  for (const name of ['Élodie Núñez', 'élodie núñez', 'ELODIE NUNEZ', 'E\u0301lodie Nu\u0301n\u0303ez', 'Nunez, Elodie']) {
    assert.deepEqual(await found(name), ['friend@example.invalid'], name)
    assert.deepEqual((await call('list_chats', { query: name })).chats.map(({ chat }) => chat), [friend], name)
    assert.deepEqual((({ state, chat }) => [state, chat])(await call('send_message', { to: name, text: 'Hi ' + name })), ['sent', friend], name)
  }
  const sent = pushes().length
  for (const name of ['zoe ito', 'ZOË ITO']) {
    assert.deepEqual((await found(name)).sort(), ['+15550100001', '+15550100002'], name)
    const { error } = await call('send_message', { to: name, text: 'x' })
    assert.deepEqual([error.code, error.candidates.map(({ handle }) => handle).sort()], ['ambiguous', ['+15550100001', '+15550100002']], name)
  }
  for (const name of ['パパ', 'Nobody']) {
    assert.deepEqual(await found(name), [], name)
    assert.equal((await call('send_message', { to: name, text: 'x' })).error.code, 'not_found', name)
  }
  assert.equal(pushes().length, sent)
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

test('an unknown name points to the contact refresh only where the owner can run it', { timeout: 20000 }, async t => {
  await box(t, [[friend, 'Ann Lee']])
  const refresh = /freebubbles setup --contacts on this machine\. It replaces the local contact list\./
  const { call } = await stdio(t)
  const errors = [cli('read', 'Bo New').error, cli('search', 'x', '--from', 'Bo New').error,
    (await call('send_message', { to: 'Bo New', text: 'x' })).error, (await call('send_message', { to: 'Annabel', text: 'x' })).error]
  for (const { code, message } of errors) {
    assert.equal(code, 'not_found')
    assert.match(message, refresh)
  }
  assert.equal(errors.at(-1).candidates[0].name, 'Ann Lee')
  const live = openProvider('live')
  t.after(() => live.db.close())
  const { call: remote } = await (await remoteMcp(t, live))()
  const others = [cli('read', '555-010-9999').error, cli('--mode', 'demo', 'read', 'Bo New').error, cli('--mode', 'offline', 'read', 'Bo New').error,
    (await remote('read_chat', { chat: 'Bo New' })).result.error, (await remote('send_message', { to: 'Bo New', text: 'x' })).result.error]
  for (const { code, message } of others) {
    assert.equal(code, 'not_found')
    assert.doesNotMatch(message, /setup --contacts/)
  }
  assert.equal(pushes().length, 0)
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

test('a contact remap reports the earlier request only inside the existing send window', { timeout: 30000 }, async t => {
  const { live } = await box(t)
  await running(t, live)
  const connectRemote = await remoteMcp(t, live)
  const { call } = await connectRemote('legacy')
  const intent = { to: 'Ann Lee', text: 'Once' }
  const { result: first } = await call('send_message', intent)
  assert.deepEqual([first.state, first.chat], ['sent', friend])
  live.db.prepare('UPDATE contacts SET name=? WHERE handle=?').run('Ann Green', friend)
  live.db.prepare('INSERT INTO contacts VALUES (?,?)').run(neighbor, 'Ann Lee')
  const retry = await call('send_message', intent)
  assert.deepEqual([retry.result.error?.code, retry.result.error?.request_id, pushes().map(r => r.participants)],
    ['destination_changed', first.request_id, [[friend]]])
  const status = await call('get_request', { request_id: first.request_id })
  assert.deepEqual([status.result.state, status.result.chat, status.result.message], ['sent', friend, first.message])
  const exact = await call('send_message', { ...intent, request_id: first.request_id })
  assert.deepEqual([exact.result.chat, exact.result.message, pushes().length], [friend, first.message, 1])
  const fresh = await call('send_message', { ...intent, request_id: 'deliberate-copy' })
  assert.deepEqual([fresh.result.state, fresh.result.chat], ['sent', neighbor])
  live.db.exec('UPDATE proposals SET expires=0')
  const later = await call('send_message', intent)
  assert.deepEqual([later.result.state, later.result.chat, pushes().map(r => r.participants)],
    ['sent', neighbor, [[friend], [neighbor], [neighbor]]])
})

test('a colliding contact retry cannot dispatch the old approval when access is raised', { timeout: 30000 }, async t => {
  const { live } = await box(t)
  const { call } = await stdio(t)
  const intent = { to: 'Ann Lee', text: 'Once' }
  const first = await call('send_message', intent)
  assert.equal(first.state, 'needs_approval')
  live.db.prepare('UPDATE contacts SET name=? WHERE handle=?').run('Ann Green', friend)
  live.db.prepare('INSERT INTO contacts VALUES (?,?)').run(neighbor, 'Ann Lee')
  saveAccess('openbubbles', 'send')
  const { error } = await call('send_message', intent)
  assert.deepEqual([error?.code, error?.request_id, pushes().length], ['destination_changed', first.request_id, 0])
  assert.deepEqual(live.waiting().map(item => item.id), [first.request_id])
  const chosen = await call('send_message', { ...intent, to: neighbor })
  assert.deepEqual([chosen.state, chosen.chat, pushes().map(r => r.participants)], ['sent', neighbor, [[neighbor]]])
})

test('a contact remap does not dispatch an uncertain request after five minutes', { timeout: 30000 }, async t => {
  const { live } = await box(t)
  saveAccess('openbubbles', 'send')
  process.env.FAKE_FAILURE = 'send_failed'
  const { call } = await stdio(t)
  const intent = { to: 'Ann Lee', text: 'Could have gone out' }
  const { error: first } = await call('send_message', intent)
  assert.equal(first.code, 'send_failed')
  live.db.prepare('UPDATE proposals SET expires=?').run(Date.now() - 1000)
  live.db.prepare('UPDATE contacts SET name=? WHERE handle=?').run('Ann Green', friend)
  live.db.prepare('INSERT INTO contacts VALUES (?,?)').run(neighbor, 'Ann Lee')
  const { error } = await call('send_message', intent)
  assert.deepEqual([error?.code, error?.request_id, pushes().length], ['destination_changed', first.request_id, 1])
  assert.match(error.message, /Do not resend while .*uncertain/)
  const status = await call('get_request', { request_id: first.request_id })
  assert.deepEqual([status.state, status.request_id], ['unconfirmed', first.request_id])
  assert.equal((await call('send_message', { ...intent, request_id: first.request_id })).state, 'unconfirmed')
  assert.deepEqual(pushes().map(r => r.participants), [[friend]])
})

for (const [step, method] of [['lookup', 'recent'], ['engine readiness', 'online'], ['attachment upload', 'upload']]) {
  test(`a contact sync during retry ${step} cannot send an earlier pending request`, { timeout: 30000 }, async t => {
    const { home, live } = await box(t)
    await live.connect()
    const tool = tools.find(tool => tool.name === 'send_message')
    const intent = { to: 'Ann Lee', text: 'Once' }
    if (method === 'upload') {
      const file = join(home, 'note.txt')
      writeFileSync(file, 'Note')
      intent.files = [file]
    }
    const first = await invoke(live, tool, intent, { access: 'ask', local: true })
    assert.equal(first.state, 'needs_approval')
    const rename = (handle, name) => live.db.prepare('INSERT OR REPLACE INTO contacts VALUES (?,?)').run(handle, name)
    const original = live[method]
    live[method] = (...args) => {
      const result = original.apply(live, args)
      delete live[method]
      rename(friend, 'Ann Green')
      rename(neighbor, 'Ann Lee')
      return result
    }
    await assert.rejects(invoke(live, tool, intent, { access: 'send', local: true }),
      { code: 'destination_changed', details: { request_id: first.request_id } })
    assert.deepEqual([live.proposal(first.request_id).state, pushes().length], ['pending', 0])
    rename(friend, 'Ann Lee')
    rename(neighbor, 'Jo Lee')
    const sent = await invoke(live, tool, intent, { access: 'send', local: true })
    assert.deepEqual([sent.state, sent.request_id, pushes().map(r => r.participants)],
      ['sent', first.request_id, [[friend]]])
  })
}

test('the CLI checks a remapped implicit retry but an explicit ID keeps its recipient', { timeout: 30000 }, async t => {
  const { live } = await box(t)
  const first = cli('send', 'Ann Lee', 'Once')
  assert.equal(first.state, 'needs_approval')
  live.db.prepare('UPDATE contacts SET name=? WHERE handle=?').run('Ann Green', friend)
  live.db.prepare('INSERT INTO contacts VALUES (?,?)').run(neighbor, 'Ann Lee')
  saveAccess('openbubbles', 'send')
  const { error } = cli('send', 'Ann Lee', 'Once')
  assert.deepEqual([error?.code, error?.request_id, pushes().length], ['destination_changed', first.request_id, 0])
  assert.equal(cli('request', first.request_id).state, 'needs_approval')
  const explicit = cli('send', 'Ann Lee', 'Once', '--request-id', first.request_id)
  assert.deepEqual([explicit.state, explicit.request_id, pushes().map(r => r.participants)],
    ['sent', first.request_id, [[friend]]])
})

test('a repeat while the engine is busy shares the automatic send and never asks for approval', { timeout: 30000 }, async t => {
  const { live } = await box(t)
  await live.connect()
  const tool = tools.find(tool => tool.name === 'send_message')
  const send = to => invoke(live, tool, { to, text: 'Once' }, { access: 'send' })
  live.engine.pending.set(-1, { resolve() {}, reject() {} })
  const first = send(friend)
  await sleep(0)
  const waiting = live.waiting().length
  live.engine.pending.delete(-1)
  const [sent, repeat] = await Promise.all([first, send(friend)])
  assert.equal(waiting, 0)
  assert.equal(pushes().length, 1)
  assert.equal(sent.state, 'sent')
  assert.deepEqual([repeat.request_id, repeat.state, repeat.repeated], [sent.request_id, 'unconfirmed', true])
})

test('same-ID callers join a running send after the first stdio call is cancelled', { timeout: 60000 }, async t => {
  const { home } = await box(t)
  const gate = holdPush(t, home)
  saveAccess('openbubbles', 'send')
  const { call, client } = await stdio(t, [], { pin: '2026-07-28' })
  assert.equal((await call('get_status')).connected, true)
  const request_id = 'join-stdio'
  const message = { to: 'Ann Lee', text: 'Once under load', request_id }
  const cancel = new AbortController()
  const lost = assert.rejects(call('send_message', message, { signal: cancel.signal }))
  await gate.reached()
  cancel.abort()
  await lost
  const conflict = await call('send_message', { ...message, text: 'Different intent' })
  assert.equal(conflict.error.code, 'request_conflict')

  const joined = Array.from({ length: 48 }, (_, i) => i % 2
    ? call('get_request', { request_id })
    : call('send_message', message))
  const stopped = new AbortController()
  const cancelled = call('get_request', { request_id }, { signal: stopped.signal })
  await client.listTools()
  stopped.abort()
  await cancelled.catch(() => {})
  gate.release()
  const answers = await Promise.all(joined)
  const sent = answers.filter(answer => answer.state === 'sent')
  const { messages } = await call('read_chat', { chat: 'Ann Lee' })
  const copies = messages.filter(row => row.text === message.text)
  t.diagnostic(`${sent.length}/${answers.length} sent, ${pushes().length} engine pushes, ${copies.length} stored copies`)
  assert.equal(pushes().length, 1)
  assert.equal(copies.length, 1)
  assert.deepEqual(sent.map(answer => [answer.request_id, answer.message]), Array.from({ length: 48 }, () => [request_id, copies[0].id]))
})

test('a fresh HTTP MCP client joins after the first HTTP connection drops', { timeout: 60000 }, async t => {
  const { home, live } = await box(t)
  const gate = holdPush(t, home)
  const connectRemote = await remoteMcp(t, live)
  const mode = { pin: '2026-07-28' }
  const drop = new AbortController()
  const cut = (url, options) => fetch(url, { ...options, signal: options.signal ? AbortSignal.any([options.signal, drop.signal]) : drop.signal })
  const first = await connectRemote(mode, cut)
  const resumed = await connectRemote(mode)
  const request_id = 'join-http-cut'
  const message = { to: 'Ann Lee', text: 'One push despite a dropped socket', request_id }
  const lost = assert.rejects(first.call('send_message', message))
  await gate.reached()
  drop.abort()
  await lost

  const status = resumed.call('get_request', { request_id })
  const repeat = resumed.call('send_message', message)
  await resumed.client.listTools()
  gate.release()
  const answers = (await Promise.all([status, repeat])).map(({ result }) => result)
  const sent = answers.filter(answer => answer.state === 'sent')
  t.diagnostic(`${sent.length}/${answers.length} sent after reconnect, ${pushes().length} engine pushes`)
  assert.equal(pushes().length, 1)
  assert.deepEqual(answers.map(answer => [answer.state, answer.request_id]), [['sent', request_id], ['sent', request_id]])
  assert.ok(answers[0].message)
  assert.equal(answers[0].message, answers[1].message)
})

test('HTTP callers do not wait for or dispatch a preparing reservation', { timeout: 30000 }, async t => {
  const { live } = await box(t)
  const connectRemote = await remoteMcp(t, live)
  const sender = await connectRemote({ pin: '2026-07-28' })
  const observer = await connectRemote('legacy')
  const entered = Promise.withResolvers()
  const release = Promise.withResolvers()
  const decide = live.decide.bind(live)
  t.mock.method(live, 'decide', async (...args) => {
    entered.resolve()
    await release.promise
    return decide(...args)
  })
  const request_id = 'join-preparing'
  const intent = { to: 'Ann Lee', text: 'Only its creator may dispatch' }
  const original = sender.call('send_message', { ...intent, request_id })
  try {
    await Promise.race([entered.promise, original.then(() => assert.fail('Original returned before reserving'))])
    const cheap = Promise.all([
      observer.call('get_request', { request_id }),
      observer.call('send_message', { ...intent, request_id }),
      sender.call('send_message', intent)
    ])
    const answers = await Promise.race([
      cheap, sleep(3000, undefined, { ref: false }).then(() => assert.fail('A preparing reservation blocked an observer'))
    ])
    assert.deepEqual(answers.map(({ result }) => [result.state, result.request_id]),
      Array.from({ length: 3 }, () => ['unconfirmed', request_id]))
    assert.equal(live.waiting().length, 0)
    assert.equal(pushes().length, 0)
  } finally {
    release.resolve()
  }
  assert.equal((await original).result.state, 'sent')
  assert.equal(pushes().length, 1)
  t.diagnostic('3/3 returned before dispatch, zero approval candidates, one push after release')
})

for (const [label, engineOutcome, expected] of [['send', 'send', 'sent'], ['tapback', 'exit', 'unconfirmed']]) {
  test(`an HTTP waiter can leave the delayed ${label} without interrupting other clients`, { timeout: 30000 }, async t => {
    const { home, live } = await box(t)
    const gate = holdPush(t, home)
    const connectRemote = await remoteMcp(t, live)
    const mode = { pin: '2026-07-28' }
    const sender = await connectRemote(mode)
    const observer = await connectRemote('legacy')
    const stop = new AbortController()
    const cut = (url, options) => fetch(url, { ...options, signal: options.signal ? AbortSignal.any([options.signal, stop.signal]) : stop.signal })
    const leaving = await connectRemote(mode, cut)
    const request_id = `delayed-${label}`
    const tool = label === 'send' ? 'send_message' : 'react'
    const intent = label === 'send' ? { to: 'Ann Lee', text: 'Wait for the outcome' } : { message: 'first', reaction: 'love' }
    const original = sender.call(tool, { ...intent, request_id })
    await gate.reached()
    const observed = [Promise.withResolvers(), Promise.withResolvers(), Promise.withResolvers()]
    const cancelledAtServer = Promise.withResolvers()
    let index = 0
    const outcome = live.sendOutcome.bind(live)
    t.mock.method(live, 'sendOutcome', async (item, signal) => {
      const arrival = item.id === request_id && item.state === 'sending' ? index++ : -1
      observed[arrival]?.resolve()
      try {
        return await outcome(item, signal)
      } catch (error) {
        if (arrival === 0 && signal.aborted) cancelledAtServer.resolve()
        throw error
      }
    })
    const abandoned = assert.rejects(leaving.call('get_request', { request_id }))
    await observed[0].promise
    const waitingSince = performance.now()
    let completed = 0
    const follows = [
      observer.call('get_request', { request_id }),
      sender.call(tool, { ...intent, request_id })
    ].map(call => call.then(answer => { completed++; return answer.result }))
    await Promise.all(observed.slice(1).map(wait => wait.promise))
    if (label === 'tapback') {
      const conflict = await observer.call('react', { ...intent, reaction: 'laugh', request_id: 'tapback-conflict' })
      assert.equal(conflict.result.error.code, 'tapback_unconfirmed')
    }
    stop.abort()
    await abandoned
    await Promise.race([
      cancelledAtServer.promise,
      sleep(3000, undefined, { ref: false }).then(() => assert.fail('Cancelled waiter did not leave before the engine was released'))
    ])
    assert.equal(completed, 0)
    assert.equal(pushes().length, 1)
    const releasedAt = performance.now()
    gate.release(engineOutcome)
    const answers = await Promise.all(follows)
    const first = (await original).result
    assert.deepEqual(answers.map(answer => [answer.state, answer.request_id]), [[expected, request_id], [expected, request_id]])
    if (label === 'send') {
      assert.equal(first.state, 'sent')
      assert.ok(first.message)
      assert.ok(answers.every(answer => answer.message === first.message))
    } else {
      assert.equal(first.error.request_id, request_id)
      assert.match(answers[0].next, /Do not send it again while uncertain/)
    }
    assert.equal(pushes().length, 1)
    t.diagnostic(`cancelled before release; two survivors ${expected}; one fake-engine push; held ${Math.round(releasedAt - waitingSince)} ms, settled ${Math.round(performance.now() - releasedAt)} ms after release`)
  })
}

test('a lost sender process leaves the same ID unconfirmed without dispatching again', { timeout: 60000 }, async t => {
  const { home, live } = await box(t)
  const gate = holdPush(t, home)
  await running(t, live)
  saveAccess('openbubbles', 'send')
  const first = await stdio(t)
  const request_id = 'join-process-exit'
  const message = { to: 'Ann Lee', text: 'Do not resend after a crash', request_id }
  const lost = assert.rejects(first.call('send_message', message))
  await gate.reached()
  process.kill(first.pid, 'SIGKILL')
  await lost
  gate.release('exit')

  const resumed = await stdio(t)
  const status = await resumed.call('get_request', { request_id }, { timeout: 2000 })
  const repeat = await resumed.call('send_message', message)
  assert.deepEqual([status.state, repeat.state, status.request_id, repeat.request_id],
    ['unconfirmed', 'unconfirmed', request_id, request_id])
  assert.match(status.next, /Do not send it again while uncertain/)
  assert.equal(pushes().length, 1)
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

async function interruptedSend(t) {
  const { home, live } = await box(t)
  await running(t, live)
  saveAccess('openbubbles', 'send')
  const { call, pid } = await stdio(t)
  await call('get_status')
  const lock = new DatabaseSync(join(home, 'openbubbles/store.sqlite'), { timeout: 5000 })
  t.after(() => lock.close())
  live.engine.pending.set(-1, { resolve() {}, reject() {} })
  const sending = call('send_message', { to: 'Ann Lee', text: 'Once', request_id: 'first-try' })
  for (;;) {
    lock.exec('BEGIN IMMEDIATE')
    if (live.known('first-try')?.result === null) break
    lock.exec('COMMIT')
    await sleep(20)
  }
  await sleep(2000)
  live.engine.close()
  return { call, pid, sending, lock }
}

async function retryThenApprove(call) {
  assert.equal(pushes().length, 0)
  assert.equal((await call('send_message', { to: 'Ann Lee', text: 'Once', request_id: 'second-try' })).state, 'sent')
  const approval = spawnSync('python3', ['test/terminal.py', 'approve', 'first-try', 'y', '--mode', 'live'], { encoding: 'utf8', timeout: 10000 })
  assert.equal(pushes().length, 1)
  assert.match(approval.stdout, /already reviewed/)
}

test('a send that failed while the store was locked cannot be approved after the agent sent it again', { timeout: 40000 }, async t => {
  const { call, sending, lock } = await interruptedSend(t)
  await sleep(6000)
  lock.exec('COMMIT')
  const { error } = await sending
  await retryThenApprove(call)
  assert.equal(error.code, 'engine_closed')
})

test('killing the sender under a store lock does not leave a request the owner can approve', { timeout: 40000 }, async t => {
  const { pid, sending, lock } = await interruptedSend(t)
  await sleep(500)
  process.kill(pid, 'SIGKILL')
  await assert.rejects(sending)
  lock.exec('COMMIT')
  const { call } = await stdio(t)
  const intent = { to: 'Ann Lee', text: 'Once' }
  for (const input of [{ request_id: 'first-try' }, {}]) {
    const retry = await call('send_message', { ...intent, ...input })
    assert.deepEqual([retry.state, retry.request_id], ['unconfirmed', 'first-try'])
    assert.match(retry.next, /Check this request again before retrying/)
  }
  assert.equal(pushes().length, 0)
  await retryThenApprove(call)
  assert.equal((await call('send_message', { to: 'Ann Lee', text: 'Once', request_id: 'first-try' })).state, 'unconfirmed')
  assert.equal(pushes().length, 1)
})

test('a tapback retry reuses the latest result but does not swallow intentional changes', { timeout: 30000 }, async t => {
  const { live } = await box(t)
  append(live.db, { chats: [], messages: [{ id: 'second', chat: friend, sender: friend,
    time: '2026-01-01T00:01:00Z', text: 'Another note', content: {} }] })
  saveAccess('openbubbles', 'send')
  const { call } = await stdio(t)
  const react = (input = {}) => call('react', { message: 'first', reaction: 'love', ...input })
  const first = await react()
  assert.equal(first.state, 'sent')
  const reused = await react({ remove: false })
  assert.deepEqual([reused.state, reused.request_id, reused.repeated], ['sent', first.request_id, true])
  assert.equal(pushes().length, 1)

  assert.equal((await react({ request_id: first.request_id, message: 'second' })).error.code, 'request_conflict')
  assert.equal((await react({ message: 'invented-target' })).error.code, 'unknown_message')
  assert.equal((await react({ chat: 'invented-chat' })).error.code, 'invalid_input')
  assert.equal(pushes().length, 1)

  const repeat = await react({ request_id: 'intentional-tapback' })
  assert.deepEqual([repeat.state, repeat.request_id], ['sent', 'intentional-tapback'])
  const removed = await react({ remove: true })
  assert.equal(removed.state, 'sent')
  assert.equal((await react({ remove: true })).request_id, removed.request_id)
  const afterRemoval = await call('get_message', { message: 'first' })
  assert.deepEqual([afterRemoval.id, afterRemoval.reactions], ['first', undefined])
  const changed = await react({ reaction: 'laugh' })
  assert.equal(changed.state, 'sent')
  const added = await react()
  assert.equal(added.state, 'sent')
  assert.notEqual(added.request_id, first.request_id)
  assert.deepEqual((await call('get_message', { message: 'first' })).reactions, [{ from: 'me', reaction: 'love' }])
  assert.deepEqual(pushes().map(({ kind, target, reaction, enable }) => [kind, target, reaction, enable]), [
    ['react', 'first', 'heart', true], ['react', 'first', 'heart', true], ['react', 'first', 'heart', false],
    ['react', 'first', 'laugh', true], ['react', 'first', 'heart', true]
  ])
})

test('an explicit tapback retry does not replace a later reaction after restart', { timeout: 30000 }, async t => {
  await box(t)
  const intent = { message: 'first', reaction: 'love' }
  const a = 'pending-tapback-a'
  const b = 'new-tapback-b'
  const asking = await stdio(t)
  const pending = await asking.call('react', { ...intent, request_id: a })
  assert.deepEqual([pending.state, pending.request_id, pushes().length], ['needs_approval', a, 0])
  await asking.client.close()

  saveAccess('openbubbles', 'send')
  const sending = await stdio(t)
  const sent = await sending.call('react', { ...intent, request_id: b })
  assert.equal(sent.state, 'sent')
  const original = await sending.call('get_request', { request_id: a })
  const stored = await sending.call('get_request', { request_id: b })
  const changed = await sending.call('react', { ...intent, reaction: 'laugh', request_id: 'change-tapback' })
  assert.equal(changed.state, 'sent')
  await sending.client.close()

  const { call } = await stdio(t, [], { pin: '2026-07-28' })
  const replay = await call('react', { ...intent, request_id: b })
  const reactions = (await call('get_message', { message: 'first' })).reactions
  const outcomes = pushes().map(({ reaction }) => reaction)
  t.diagnostic(`original=${original.state}; explicit=${sent.request_id}; stored=${stored.state ?? stored.error?.code}; pushes=${outcomes.join(',')}`)
  assert.deepEqual(outcomes, ['heart', 'laugh'])
  assert.deepEqual(reactions, [{ from: 'me', reaction: 'laugh' }])
  assert.deepEqual([sent.request_id, replay.request_id, replay.message, stored.state, original.state],
    [b, b, sent.message, 'sent', 'needs_approval'])
  const conflict = await call('react', { ...intent, reaction: 'laugh', request_id: b })
  assert.equal(conflict.error.code, 'request_conflict')
  assert.equal(pushes().length, 2)

  const fresh = await call('react', { ...intent, reaction: 'laugh', request_id: 'fresh-tapback' })
  assert.deepEqual([fresh.state, fresh.request_id], ['sent', 'fresh-tapback'])
  assert.deepEqual(pushes().map(({ reaction }) => reaction), ['heart', 'laugh', 'laugh'])
  assert.equal(readAccess('openbubbles'), 'send')
  assert.equal((await call('get_request', { request_id: a })).state, 'needs_approval')
})

test('an explicit send retry keeps its ID beside an older pending send', { timeout: 30000 }, async t => {
  await box(t)
  const intent = { to: 'Ann Lee', text: 'Once' }
  const a = 'pending-text'
  const b = 'explicit-text'
  const asking = await stdio(t)
  assert.equal((await asking.call('send_message', { ...intent, request_id: a })).state, 'needs_approval')
  await asking.client.close()
  saveAccess('openbubbles', 'send')
  const sending = await stdio(t)
  const sent = await sending.call('send_message', { ...intent, request_id: b })
  assert.deepEqual([sent.state, sent.request_id], ['sent', b])
  await sending.client.close()

  const { call } = await stdio(t)
  const replay = await call('send_message', { ...intent, request_id: b })
  assert.deepEqual([replay.state, replay.request_id, replay.message], ['sent', b, sent.message])
  assert.equal((await call('get_request', { request_id: a })).state, 'needs_approval')
  assert.equal(pushes().length, 1)
})

test('an uncertain tapback survives an engine and client restart without another push', { timeout: 30000 }, async t => {
  const { live } = await box(t)
  append(live.db, { chats: [], messages: [{ id: 'second', chat: friend, sender: friend,
    time: '2026-01-01T00:01:00Z', text: 'Another note', content: {} }] })
  saveAccess('openbubbles', 'send')
  process.env.FAKE_FAILURE = 'dies_mid_send'
  const first = await stdio(t)
  const intent = { message: 'first', reaction: 'love' }
  const request_id = 'tapback-engine-crash'
  const { error } = await first.call('react', { ...intent, request_id })
  assert.equal(error.request_id, request_id)
  assert.equal(pushes().length, 1)
  await first.client.close()
  delete process.env.FAKE_FAILURE
  live.db.prepare('UPDATE proposals SET expires=? WHERE id=?').run(Date.now() - 1000, request_id)

  const { call } = await stdio(t, [], { pin: '2026-07-28' })
  const status = await call('get_request', { request_id })
  assert.equal(status.state, 'unconfirmed')
  assert.match(status.next, /get_request.*same request_id.*get_message.*Absence.*does not prove.*Do not send/)
  assert.equal(error.message, status.next)
  for (const change of [{ request_id }, { remove: false }, { request_id: 'different-id' }]) {
    const retry = await call('react', { ...intent, ...change })
    assert.deepEqual([retry.state, retry.request_id], ['unconfirmed', request_id])
    assert.equal(retry.alias_request_id, change.request_id === 'different-id' ? 'different-id' : undefined)
  }
  const held = await call('get_request', { request_id: 'different-id' })
  assert.deepEqual(held, { ...status, alias_request_id: 'different-id' })
  assert.match(owner('request', 'different-id'), /request_id: tapback-engine-crash\r?\nalias_request_id: different-id/)
  for (const change of [{ remove: true }, { reaction: 'laugh' }]) {
    const { error } = await call('react', { ...intent, ...change })
    assert.deepEqual([error.code, error.request_id], ['tapback_unconfirmed', request_id])
  }
  assert.equal(pushes().length, 1)
  const unseen = await call('get_message', { message: 'first' })
  assert.deepEqual([unseen.id, unseen.reactions], ['first', undefined])
  assert.equal((await call('react', { message: 'second', reaction: 'laugh' })).state, 'sent')
  assert.deepEqual(pushes().map(push => push.target), ['first', 'second'])

  const [original] = pushes()
  live.record({ event: 'react', id: original.uuid, sender: 'me', members: [friend], target: 'first',
    time: '2026-01-01T00:00:00Z', reaction: 'heart', part: 0, enable: true })
  assert.equal((await call('get_request', { request_id })).state, 'sent')
  assert.equal((await call('react', { ...intent, remove: true })).state, 'sent')
  assert.deepEqual(pushes().map(({ target, enable }) => [target, enable]), [
    ['first', true], ['second', true], ['first', false]
  ])
  assert.equal((await call('get_message', { message: 'first' })).reactions, undefined)
  const replay = await call('react', { ...intent, request_id: 'different-id' })
  assert.equal(pushes().length, 3, 'a held explicit ID cannot send after the original settles')
  assert.deepEqual([replay.state, replay.request_id], ['sent', request_id])
  assert.equal(replay.alias_request_id, 'different-id')
  assert.equal(replay.message, original.uuid)
  assert.equal((await call('get_message', { message: 'first' })).reactions, undefined)
  const conflict = await call('react', { ...intent, reaction: 'laugh', request_id: 'different-id' })
  assert.equal(conflict.error.code, 'request_conflict')
  assert.equal(pushes().length, 3)
})

test('a queued tapback approval cannot bypass another uncertain tapback', { timeout: 30000 }, async t => {
  await box(t)
  const asking = await stdio(t)
  const first = await asking.call('react', { message: 'first', reaction: 'love' })
  const change = await asking.call('react', { message: 'first', reaction: 'laugh' })
  assert.deepEqual([first.state, change.state, pushes().length], ['needs_approval', 'needs_approval', 0])
  await asking.client.close()

  saveAccess('openbubbles', 'send')
  process.env.FAKE_FAILURE = 'dies_mid_send'
  const failing = await stdio(t)
  const { error } = await failing.call('react', { message: 'first', reaction: 'love' })
  assert.equal(error.request_id, first.request_id)
  assert.equal(pushes().length, 1)
  await failing.client.close()
  delete process.env.FAKE_FAILURE

  const approval = spawnSync('python3', ['test/terminal.py', 'approve', change.request_id, 'y', '--mode', 'live'], { encoding: 'utf8', timeout: 10000 })
  assert.match(approval.stdout, /Do not send again while uncertain/)
  assert.equal(pushes().length, 1)
})

async function crashedTapback(t, conversation) {
  const { home, live } = await box(t)
  const time = '2026-01-01T00:00:00Z'
  const members = conversation ? [friend, neighbor] : [friend]
  const own = 'mailto:me@example.invalid'
  const intent = { message: conversation ? 'group-target' : 'first', reaction: 'love' }
  if (conversation) live.record(frame(intent.message, friend, 'Group note',
    { members, own, time, isGroup: true, conversation }))
  saveAccess('openbubbles', 'send')
  const original = 'history-tapback-original'
  const held = 'history-tapback-held'
  process.env.FAKE_FAILURE = 'dies_mid_send'
  const crashed = await stdio(t)
  assert.equal((await crashed.call('react', { ...intent, request_id: original })).error.request_id, original)
  assert.equal(pushes().length, 1)
  const [{ uuid, target, part }] = pushes()
  await crashed.client.close()
  delete process.env.FAKE_FAILURE
  const waiting = await stdio(t)
  const retry = await waiting.call('react', { ...intent, request_id: held })
  assert.deepEqual([retry.state, retry.request_id, pushes().length], ['unconfirmed', original, 1])
  await waiting.client.close()
  const echo = () => live.record({ event: 'react', id: uuid, sender: 'me', members, conversation,
    own, target, time, reaction: 'heart', part, enable: true })
  const importReceipt = (change = {}) => {
    process.env.FAKE_ICLOUD = join(home, 'cloud-receipt.json')
    writeFileSync(process.env.FAKE_ICLOUD, JSON.stringify({
      chats: [{ id: friend, keys: ['cloud-direct'], members: [friend] }],
      messages: [{ kind: 'reaction', id: uuid, chat: 'cloud-direct', direct: friend,
        sender: 'me', service: 'imessage', reply_to: target, reaction: 'love', part, time, ...change }]
    }))
    return cli('history', 'import').imported_messages
  }
  return { home, live, intent, original, held, uuid, echo, importReceipt }
}

for (const liveFirst of [false, true]) {
  test(`tapback receipt from ${liveFirst ? 'live before history' : 'history before live'} settles across restart`, { timeout: 30000 }, async t => {
    const { intent, original, held, uuid, echo, importReceipt } = await crashedTapback(t)
    if (liveFirst) echo()
    assert.equal(importReceipt(), liveFirst ? 0 : 1)
    const observer = await stdio(t, [], { pin: '2026-07-28' })
    const { call } = observer
    assert.deepEqual((await call('get_message', { message: 'first' })).reactions, [{ from: 'me', reaction: 'love' }])
    const status = await call('get_request', { request_id: original })
    assert.deepEqual([status.state, status.message], ['sent', uuid])
    const heldStatus = await call('get_request', { request_id: held })
    assert.deepEqual([heldStatus.state, heldStatus.request_id, heldStatus.message], ['sent', original, uuid])
    assert.equal((await call('react', { ...intent, remove: true, request_id: 'history-removal' })).state, 'sent')
    assert.equal((await call('get_message', { message: 'first' })).reactions, undefined)
    assert.equal((await call('react', { ...intent, reaction: 'laugh', request_id: 'history-replacement' })).state, 'sent')
    await observer.client.close()
    if (!liveFirst) echo()
    const restarted = await stdio(t)
    for (const request_id of [original, held]) {
      const replay = await restarted.call('react', { ...intent, request_id })
      assert.deepEqual([replay.state, replay.request_id, replay.message], ['sent', original, uuid])
    }
    assert.deepEqual((await restarted.call('get_message', { message: 'first' })).reactions, [{ from: 'me', reaction: 'laugh' }])
    assert.deepEqual(pushes().map(({ reaction, enable }) => [reaction, enable]),
      [['heart', true], ['heart', false], ['laugh', true]])
  })
}

for (const [source, change] of Object.entries({
  'another UUID': { id: 'another-reaction' },
  'incoming direction': { sender: friend },
  'another chat': { chat: 'unknown-chat', direct: neighbor },
  'another target': { reply_to: 'second' },
  'another part': { part: 1 },
  'another reaction': { reaction: 'laugh' },
  'another account': {}
})) {
  test(`tapback receipt with ${source} does not settle`, { timeout: 30000 }, async t => {
    const { live, intent, original, held, importReceipt } = await crashedTapback(t)
    if (source === 'another account') live.db.prepare("UPDATE proposals SET action=json_set(action,'$.account','another-account') WHERE id=?").run(original)
    assert.equal(importReceipt(change), 1)
    const { call } = await stdio(t)
    for (const request_id of [original, held]) {
      const status = await call('get_request', { request_id })
      assert.deepEqual([status.state, status.request_id], ['unconfirmed', original])
    }
    if (source !== 'another account') {
      const removal = await call('react', { ...intent, remove: true, request_id: 'guarded-removal' })
      assert.deepEqual([removal.error.code, removal.error.request_id], ['tapback_unconfirmed', original])
    }
    assert.equal(pushes().length, 1)
  })
}

test('tapback receipt settles when catch-up names its group without fetching it again', { timeout: 30000 }, async t => {
  const guid = '0A1B2C3D-0000-4000-8000-000000000001'
  const group = `group:${guid.toLowerCase()}`
  const { home, intent, original, held, uuid } = await crashedTapback(t, guid)
  const key = 'later-group-key'
  const receipt = { kind: 'reaction', id: uuid, chat: key, sender: 'me', service: 'imessage', reply_to: intent.message,
    reaction: 'love', part: 0, time: '2026-01-01T00:00:00Z' }
  process.env.FAKE_ICLOUD = join(home, 'cloud-group-receipt.json')
  writeFileSync(process.env.FAKE_ICLOUD, JSON.stringify({ chats: [], messages: [receipt] }))
  assert.equal(cli('history', 'import').imported_messages, 1)
  const before = await stdio(t)
  assert.deepEqual((await before.call('get_message', { message: intent.message })).reactions, [{ from: 'me', reaction: 'love' }])
  for (const request_id of [original, held]) {
    assert.equal((await before.call('get_request', { request_id })).state, 'unconfirmed')
  }
  await before.client.close()

  writeFileSync(process.env.FAKE_ICLOUD, JSON.stringify({ chats: [{ id: group, keys: [key], members: [friend, neighbor],
    own: 'mailto:me@example.invalid', group_id: guid, service: 'imessage' }], messages: [] }))
  const background = new OpenBubbles()
  try {
    await background.connect()
    assert.equal((await background.syncHistory({ changes: true, patience: 0 })).imported_messages, 0)
  } finally {
    background.engine.close()
    background.db.close()
  }
  const after = await stdio(t)
  for (const request_id of [original, held]) {
    const result = await after.call('get_request', { request_id })
    assert.deepEqual([result.state, result.request_id, result.message], ['sent', original, uuid])
  }
  assert.equal((await after.call('react', { ...intent, remove: true, request_id: 'group-removal' })).state, 'sent')
  const replay = await after.call('react', { ...intent, request_id: held })
  assert.deepEqual([replay.state, replay.message], ['sent', uuid])
  assert.deepEqual(pushes().map(({ enable }) => enable), [true, false])
  assert.equal((await after.call('get_message', { message: intent.message })).reactions, undefined)
})

test('tapback receipt delivered live reaches a wait cursor created after import', { timeout: 30000 }, async t => {
  const { home, live } = await box(t)
  const id = '10000000-0000-4000-8000-000000000001'
  const time = '2026-01-01T00:00:01.000Z'
  process.env.FAKE_ICLOUD = join(home, 'cloud-device-receipt.json')
  writeFileSync(process.env.FAKE_ICLOUD, JSON.stringify({
    chats: [{ id: friend, keys: ['cloud-direct'], members: [friend] }],
    messages: [{ kind: 'reaction', id, chat: 'cloud-direct', direct: friend, sender: 'me', service: 'imessage',
      reply_to: 'first', reaction: 'love', part: 0, time }]
  }))
  assert.equal(cli('history', 'import').imported_messages, 1)
  const { call } = await stdio(t)
  const before = await call('wait_for_messages', { chat: friend, timeout: 0 })
  assert.deepEqual(before.messages, [])
  live.record({ event: 'react', id, sender: 'me', members: [friend], own: 'mailto:me@example.invalid',
    target: 'first', time, reaction: 'heart', part: 0, enable: true, ack: 'another-device-ack' })
  const after = await call('wait_for_messages', { chat: friend, after: before.cursor, timeout: 0 })
  assert.deepEqual(after.messages.map(m => [m.id, m.reacted]), [[id, 'love']])
})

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

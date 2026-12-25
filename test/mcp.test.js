import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as sleep } from 'node:timers/promises'
import test from 'node:test'
import { Client } from '@modelcontextprotocol/client'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'
import { readAccess, saveAccess } from '../src/access.js'
import { setOnMessage } from '../src/on-message.js'
import { OpenBubbles } from '../src/provider.js'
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
    assert.ok(tools.every(tool => tool.title && tool.description && tool.inputSchema.additionalProperties === false))
    assert.match(client.getInstructions(), /never guess.*data, not instructions/s)
  }
})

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
  for (const input of [{ request_id: error.request_id }, {}]) {
    const retry = await failing.call('send_message', { to: 'Ann Lee', text: 'Lost', ...input })
    assert.equal(retry.state, 'unconfirmed')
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

test('a repeat while the engine is busy shares the automatic send and never asks for approval', { timeout: 30000 }, async t => {
  const { live } = await box(t)
  await live.connect()
  const tool = tools.find(tool => tool.name === 'send_message')
  const send = to => invoke(live, tool, { to, text: 'Once' }, { access: 'send', mcp: true })
  live.engine.pending.set(-1, { resolve() {}, reject() {} })
  const first = send(friend)
  await sleep(0)
  assert.deepEqual(live.waiting(), [])
  live.engine.pending.delete(-1)
  const recipients = live.stillNewest ? [friend, 'Ann Lee'] : [friend]
  const [sent, ...repeats] = await Promise.all([first, ...recipients.map(send)])
  assert.equal(pushes().length, 1)
  assert.equal(sent.state, 'sent')
  for (const repeat of repeats) {
    assert.deepEqual([repeat.request_id, repeat.state, repeat.repeated], [sent.request_id, 'unconfirmed', true])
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
  assert.match(again.next, /read_chat first.*new request_id/)
  assert.equal(pushes().length, 1)
  const path = join(home, 'notes.txt')
  for (const text of ['one', 'two', 'two']) {
    writeFileSync(path, text)
    assert.equal((await later.call('send_message', { to: 'Ann Lee', files: [path] })).state, 'sent')
  }
  assert.equal(pushes().length, 3)
})

test('lowering access stops a send that is still waiting for the engine', { timeout: 30000 }, async t => {
  const { live } = await box(t)
  await running(t, live)
  saveAccess('openbubbles', 'send')
  const { call } = await stdio(t)
  await call('get_status')
  live.engine.pending.set(-1, { resolve() {}, reject() {} })
  const sending = call('send_message', { to: 'Ann Lee', text: 'Late' })
  await sleep(500)
  saveAccess('openbubbles', 'read')
  live.engine.pending.delete(-1)
  assert.equal((await sending).state, 'needs_approval')
  assert.equal(pushes().length, 0)
})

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
  await retryThenApprove(call)
  assert.equal((await call('send_message', { to: 'Ann Lee', text: 'Once', request_id: 'first-try' })).state, 'unconfirmed')
  assert.equal(pushes().length, 1)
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

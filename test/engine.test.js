import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { chmodSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { createConnection, createServer } from 'node:net'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { PassThrough, Readable } from 'node:stream'
import test from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { saveAccess } from '../src/access.js'
import { processLock } from '../src/data.js'
import { openProvider } from '../src/provider.js'
import { Engine, linesOf, saveSession } from '../src/engine.js'
import { setOnMessage, showOnMessage } from '../src/on-message.js'
import { cli, connect, liveFixture as fixture, stored } from './support.js'

const chat = 'mailto:friend@example.invalid'

function inStore(read) {
  const provider = openProvider('live')
  try {
    return read(provider)
  } finally {
    provider.db.close()
  }
}

test('named single-peer group stays separate from an existing direct chat', async t => {
  fixture(t)
  cli('setup')
  const provider = openProvider('live')
  t.after(() => provider.db.close())
  const direct = provider.chat(chat)
  const message = { id: 'labelled', title: 'Group', members: [chat], sender: chat,
    time: new Date().toISOString(), text: 'fixture', conversation: 'Team' }
  provider.record(message)
  assert.deepEqual(provider.chat(chat), direct)
  assert.equal(provider.messages({ chat: 'group:team', limit: 5 }).messages.length, 1)
  assert.throws(() => provider.propose('send', { chat: 'group:team' }), { code: 'unsupported_action' })
  provider.record({ ...message, id: 'next', title: null })
  assert.equal(provider.messages({ chat: 'group:team', limit: 5 }).messages.length, 2)
  provider.record({ ...message, id: 'direct', title: null, conversation: 'Direct' })
  assert.equal(provider.messages({ chat, limit: 5 }).messages.length, 2)
})

test('cloud history corrects a legacy group message filed under a direct chat', async t => {
  fixture(t)
  cli('setup')
  const provider = openProvider('live')
  t.after(() => { provider.engine.close(); provider.db.close() })
  await provider.connect()
  provider.record({ id: 'second', members: [chat], sender: chat, time: new Date().toISOString(), text: 'fixture' })
  await provider.syncHistory()
  assert.deepEqual(provider.messages({ chat, limit: 5 }).messages.map(m => m.id), ['first'])
  assert.equal(provider.messages({ chat: 'group:team', limit: 5 }).messages.length, 2)
})

test('group metadata survives filtering the owner out of an unnamed conversation', t => {
  fixture(t)
  cli('setup')
  const provider = openProvider('live')
  t.after(() => provider.db.close())
  provider.record({ id: 'filtered', members: [chat], sender: chat, conversation: 'Group',
    isGroup: true, time: new Date().toISOString(), text: 'fixture' })
  assert.equal(provider.messages({ chat, limit: 5 }).messages.length, 1)
  assert.equal(provider.messages({ chat: 'group:group', limit: 5 }).messages.length, 1)
})

test('an engine refusal before dispatch leaves an approval retryable', async t => {
  fixture(t)
  cli('setup')
  const owner = openProvider('live')
  const peer = openProvider('live')
  t.after(() => {
    for (const p of [peer, owner]) { p.engine.close(); p.db.close() }
  })
  await owner.connect()
  await owner.engine.share(owner.handles)
  await peer.connect()
  const item = peer.propose('send', { request_id: 'busy-peer', chat, text: 'fixture' })
  const write = owner.engine.output.write.bind(owner.engine.output)
  let resume
  owner.engine.output.write = data => { resume = () => write(data); return true }
  const busy = owner.syncContacts()
  owner.engine.output.write = write
  try {
    await assert.rejects(peer.decide(item, true), { code: 'engine_busy' })
  } finally {
    resume()
    await busy
  }
  assert.equal(peer.proposal(item.id).state, 'pending')
  assert.equal(peer.status().messages, 1)
  assert.equal((await peer.decide(item, true)).state, 'accepted')
  assert.equal(peer.status().messages, 2)
})

test('verification can finish after a minute without killing the engine', async t => {
  fixture(t)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const engine = new Engine()
  const requests = new PassThrough()
  const replies = new PassThrough()
  engine.attach(replies, requests)
  const pending = engine.enrollCode('')
  const { id } = JSON.parse(requests.read())
  t.mock.timers.tick(81000)
  replies.end(JSON.stringify({ id, result: { state: 'done' } }) + '\n')
  assert.equal((await pending).state, 'done')
})

test('an SMS send outlives the 90 seconds the engine may wait for the iPhone', async t => {
  fixture(t)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const engine = new Engine()
  const requests = new PassThrough()
  const replies = new PassThrough()
  engine.attach(replies, requests)
  const pending = engine.call('push', { kind: 'message', service: 'sms' })
  const { id } = JSON.parse(requests.read())
  t.mock.timers.tick(91000)
  replies.end(JSON.stringify({ id, result: { message: 'text', confirmed: true, sms: 'pending' } }) + '\n')
  assert.equal((await pending).sms, 'pending')
})

test('existing session directory and account must be private', t => {
  const home = fixture(t)
  const path = join(home, '.freebubbles/state')
  chmodSync(path, 0o755)
  assert.equal(cli('setup').error?.code, 'unsafe_directory')
  chmodSync(path, 0o700)
  chmodSync(join(path, 'account.plist'), 0o644)
  assert.equal(cli('setup').error?.code, 'unsafe_session')
})

test('invalid commands and arguments do not start the default live engine', t => {
  const home = fixture(t)
  cli('setup')
  process.env.FAKE_GROUP = '1'
  assert.equal(cli('mistyped').error.code, 'usage')
  assert.equal(cli('chats', '--offset', 'bogus').error.code, 'invalid_input')
  assert.equal(cli('serve', '--via', 'https://service.invalid').error.code, 'usage')
  const db = new DatabaseSync(join(home, 'openbubbles/store.sqlite'), { readOnly: true })
  t.after(() => db.close())
  assert.equal(db.prepare('SELECT COUNT(*) n FROM messages').get().n, 1)
})

test('the owner can inspect and decline a request when the engine is unavailable', t => {
  const home = fixture(t)
  cli('setup')
  const item = cli('send', chat, 'fixture')
  const java = join(home, '.freebubbles/engine/OpenBubbles/lib/runtime/bin/java')
  renameSync(java, java + '.missing')
  const state = () => cli('request', item.request_id).state
  assert.equal(state(), 'needs_approval')
  execFileSync('python3', ['test/terminal.py', 'deny', item.request_id, 'n', '--mode', 'live'], { stdio: 'ignore', timeout: 10000 })
  assert.equal(state(), 'denied')
})

test('a live server exits when its shared receiver disconnects', { timeout: 12000 }, async t => {
  fixture(t)
  cli('setup')
  const owner = openProvider('live')
  t.after(() => { owner.engine.close(); owner.db.close() })
  await owner.connect()
  await owner.engine.share(owner.handles)
  const listener = createServer().listen(0, '127.0.0.1')
  await once(listener, 'listening')
  const port = String(listener.address().port)
  listener.close()
  const child = spawn('bin/freebubbles', ['--json', 'serve', '--port', port])
  t.after(() => child.kill())
  const exit = once(child, 'exit', { signal: AbortSignal.timeout(8000) })
  const rows = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  assert.ok(JSON.parse((await rows.next()).value).listening)
  owner.engine.close()
  assert.equal((await exit)[0], 1)
  assert.equal(JSON.parse((await rows.next()).value).error.code, 'engine_closed')
})

test('setup enables live CLI reads, deduplicates replay and keeps archives separate', t => {
  const home = fixture(t)
  assert.equal(cli('status').mode, 'offline')
  assert.equal(cli('setup', '--history', '--no-history').error.code, 'usage')
  if (process.platform !== 'darwin') assert.equal(cli('mac-code').error.code, 'unsupported_platform')
  process.env.FAKE_EMPTY = '1'
  assert.equal(cli('setup', '--history', '--no-contacts').connected, true)
  assert.equal(cli('setup', '--history', '--no-contacts').imported_messages, 0)
  delete process.env.FAKE_EMPTY
  assert.equal(cli('setup', '--no-history', '--no-contacts').note, undefined)
  assert.equal(cli('setup', '--no-contacts', '--no-history').connected, true)
  const status = cli('status')
  assert.equal(status.mode, 'live')
  assert.deepEqual(status, cli('--mode', 'live', 'status'))
  assert.deepEqual(cli('status').handles, ['mailto:me@example.invalid'])
  assert.equal(cli('chats').chats[0].chat, chat)
  assert.equal(cli('contacts', 'friend@').contacts[0].chat, chat)
  assert.equal(cli('contacts', 'A Friend').contacts.length, 0)
  assert.equal(cli('setup', '--contacts').imported_contacts, 2)
  const [friend] = cli('contacts', 'A Friend').contacts
  assert.deepEqual([friend.name, friend.handle, friend.chat], ['A Friend', 'friend@example.invalid', chat])
  process.env.FAKE_EMPTY = '1'
  assert.equal(cli('setup', '--contacts').imported_contacts, 0)
  assert.equal(cli('contacts', 'A Friend').contacts.length, 0)
  assert.deepEqual(inStore(p => p.listContacts({ query: '', limit: 20, offset: 0 }).contacts.map(c => ({ ...c }))), [{ handle: chat, name: chat }])
  assert.equal(cli('read', chat).messages[0].text, 'Test 100%')
  assert.equal(cli('search', '%').messages.length, 1)
  assert.equal(cli('wait', '--after', '1', '--timeout', '0').messages.length, 0)
  assert.equal(cli('--mode', 'offline', 'status').messages, 0)
  assert.equal(cli('demo').mode, 'demo')
  for (const file of ['store.sqlite', 'session.json']) {
    assert.equal(statSync(join(home, 'openbubbles', file)).mode & 0o777, 0o600)
  }
})

test('history is opt-in, pages oldest first in the store, and preserves live rows on replay', t => {
  fixture(t)
  const first = cli('setup', '--no-history')
  assert.equal(first.connected, true, JSON.stringify(first.error))
  assert.equal(first.imported_messages, undefined)
  assert.equal(cli('status').messages, 1)
  const result = cli('setup', '--history', '--contacts')
  assert.equal(result.imported_chats, 1)
  assert.equal(result.imported_messages, 2)
  assert.equal(result.imported_contacts, 2)
  assert.equal(result.messages, 3)
  assert.deepEqual(cli('read', 'group:team').messages.map(m => m.id), ['older', 'second'])
  assert.equal(cli('read', 'group:team').messages[0].from, 'A Friend')
  assert.deepEqual(cli('read', chat).messages.map(m => m.id), ['first'])
  const retry = cli('setup', '--history')
  assert.equal(retry.imported_chats, 0)
  assert.equal(retry.imported_messages, 0)
  assert.equal(retry.messages, 3)
})

test('status tells a message that arrived live from a connection with only imported and sent ones', t => {
  const home = fixture(t)
  process.env.FAKE_JOURNAL = join(home, 'journal.json')
  writeFileSync(process.env.FAKE_JOURNAL, JSON.stringify({ delivered: { first: 'done' }, pending: [], acked: [] }))
  assert.equal(cli('setup', '--history').imported_messages, 3)
  saveAccess('openbubbles', 'send')
  assert.equal(cli('send', chat, 'Hello').state, 'sent')
  const text = () => spawnSync('python3', ['test/drive.py', '[]', 'bin/freebubbles', 'status'], { encoding: 'utf8', timeout: 10000 }).stdout
  const quiet = cli('status')
  assert.deepEqual([quiet.connected, quiet.messages, quiet.last_received], [true, 4, undefined])
  assert.match(text(), /^Last live message: none yet\r$/m)

  const live = { event: 'message', sender: chat, members: [chat], service: 'imessage' }
  process.env.FAKE_EVENTS = join(home, 'events.json')
  writeFileSync(process.env.FAKE_EVENTS, JSON.stringify([
    { ...live, id: 'live', parts: [{ type: 'text', idx: 0, text: 'hi' }], time: '2026-02-03T04:05:06.789Z' },
    { ...live, id: 'mine', sender: 'me', parts: [{ type: 'text', idx: 0, text: 'hey' }], time: '2026-02-03T05:00:00Z' }
  ]))
  assert.equal(cli('status').last_received, '2026-02-03T04:05:06Z')
  assert.match(text(), /^Last live message: 2026-02-03T04:05:06Z\r$/m)
})

test('a matching cloud message identifies a legacy group without merging groups by members', t => {
  fixture(t)
  process.env.FAKE_MIXED_GROUPS = '1'
  assert.equal(cli('setup', '--no-history').chats, 4)
  const result = cli('setup', '--history')
  assert.equal(result.imported_messages, 1)
  assert.equal(result.chats, 3)
  assert.deepEqual(cli('read', 'group:team').messages.map(m => m.id), ['older', 'second', 'live'])
  const provider = openProvider('live')
  assert.deepEqual(provider.messages({ chat: 'group:team', after: 0, limit: 10 }).messages.map(m => m.id), ['second', 'live', 'older'])
  provider.db.close()
  assert.deepEqual(cli('wait', '--chat', 'group:team', '--after', '0', '--timeout', '0').messages.map(m => m.id), ['second', 'live'])
  assert.deepEqual(cli('read', 'group:another').messages.map(m => m.id), ['unrelated'])
})

test('failed history leaves no partial pages and does not discard the saved session', t => {
  fixture(t)
  process.env.FAKE_FAILURE = 'history_locked'
  assert.equal(cli('setup', '--history').error.code, 'history_locked')
  const status = cli('status')
  assert.deepEqual([status.mode, status.connected], ['live', true])
  process.env.FAKE_FAILURE = 'history_failed'
  assert.equal(cli('setup', '--history').error.code, 'history_failed')
  assert.equal(cli('status').messages, 1)
  assert.equal(cli('status').chats, 1)
  delete process.env.FAKE_FAILURE
  assert.equal(cli('setup', '--history').imported_messages, 2)
})

test('group history follows the conversation ID through membership changes', t => {
  fixture(t)
  process.env.FAKE_GROUP = '1'
  assert.equal(cli('setup').connected, true)
  const groups = cli('chats').chats.filter(c => c.members?.length > 1)
  assert.equal(groups.length, 2)
  const group = groups.find(c => c.members.length === 3)
  assert.deepEqual(cli('read', group.chat).messages.map(m => m.id), ['second', 'third'])
  assert.deepEqual(cli('wait', '--after', '2', '--chat', group.chat, '--timeout', '0').messages.map(m => m.id), ['third'])
})

test('a peer reports an engine disconnect instead of stale live status', async t => {
  fixture(t)
  assert.equal(cli('setup').connected, true)
  const owner = openProvider('live')
  const peer = openProvider('live')
  t.after(() => {
    for (const provider of [owner, peer]) {
      provider.engine.close()
      provider.db.close()
    }
  })
  await owner.connect()
  await owner.engine.share(owner.handles)
  await peer.connect()
  assert.equal(peer.status().connected, true)
  assert.deepEqual(await peer.syncHistory(), { imported_chats: 1, imported_messages: 2 })
  assert.equal(owner.status().messages, 3)
  const end = once(peer.engine.output, 'close')
  owner.engine.child.kill()
  await end
  assert.throws(() => peer.status(), { code: 'engine_closed' })
})

test('failed setup leaves offline default and strips raw diagnostics', t => {
  fixture(t)
  process.env.FAKE_FAILURE = 'not_signed_in'
  assert.equal(cli('setup').error.code, 'not_signed_in')
  process.env.FAKE_FAILURE = 'malformed'
  const error = cli('setup').error
  assert.equal(error.code, 'invalid_response')
  assert.doesNotMatch(error.message, /private diagnostic/)
  assert.equal(cli('status').mode, 'offline')
})

test('live sends require an owner decision and a matching recorded confirmation', async t => {
  fixture(t)
  assert.equal(cli('setup').connected, true)
  assert.equal(cli('send', '--chat', chat, chat, 'test').error.code, 'usage')
  const request = cli('send', chat, 'outgoing')
  assert.equal(request.state, 'needs_approval')
  assert.equal(cli('approve', request.request_id).error.code, 'owner_required')
  const provider = openProvider('live')
  t.after(() => { provider.engine.close(); provider.db.close() })
  await provider.connect()
  const item = provider.proposal(request.request_id)
  assert.equal(item.state, 'pending')
  assert.equal(item.action.sender, 'mailto:me@example.invalid')
  const sent = await provider.decide(item, true)
  assert.equal(sent.state, 'accepted')
  assert.equal(sent.result.confirmed, true)
  assert.equal(sent.result.chat, chat)
  await assert.rejects(provider.decide(item, true), { code: 'not_pending' })
  assert.deepEqual(cli('read', chat).messages.map(m => m.text), ['Test 100%', 'outgoing'])
})

test('a failed send cannot be repeated or appear in history', async t => {
  fixture(t)
  assert.equal(cli('setup').connected, true)
  process.env.FAKE_FAILURE = 'send_failed'
  const request = cli('send', chat, 'not sent')
  const provider = openProvider('live')
  t.after(() => { provider.engine.close(); provider.db.close() })
  await provider.connect()
  const item = provider.proposal(request.request_id)
  await assert.rejects(provider.decide(item, true), { code: 'send_failed' })
  assert.equal(provider.proposal(request.request_id).state, 'unknown')
  assert.equal(cli('request', request.request_id).state, 'unconfirmed')
  await assert.rejects(provider.decide(item, true), { code: 'not_pending' })
  assert.equal(provider.status().messages, 1)
})

test('interactive send reviews the exact request before sending once', t => {
  fixture(t)
  assert.equal(cli('setup').connected, true)
  const output = execFileSync('python3', ['test/terminal.py', 'send', 'terminal-test', 'y',
    'friend@example.invalid', 'check terminal'], { encoding: 'utf8', timeout: 10000 })
  assert.match(output, /Only the owner may answer\. Send "check terminal" to friend@example\.invalid\? \[y\/N\]/)
  assert.match(output, /^sent: friend@example\.invalid\r?\nrequest_id: terminal-test\r?$/m)
  assert.equal(cli('search', 'check terminal').messages.length, 1)
})

test('wait --follow shares one engine with a concurrent sender', { timeout: 10000 }, async t => {
  fixture(t)
  assert.equal(cli('setup').connected, true)
  const child = spawn('bin/freebubbles', ['--json', 'wait', '--follow', '--after', '0'], { stdio: ['ignore','pipe','inherit'] })
  t.after(() => child.kill())
  const rows = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  assert.equal(JSON.parse((await rows.next()).value).cursor, 1)
  const provider = openProvider('live')
  t.after(() => { provider.engine.close(); provider.db.close() })
  await provider.connect()
  const item = await provider.propose('send', { request_id: 'watch-test', chat, text: 'live change' })
  assert.equal(provider.engine.child, undefined)
  const { result } = await provider.decide(item, true)
  assert.equal(stored(result.message).text, 'live change')
  assert.equal((await provider.syncHistory()).imported_messages, 2)
  child.kill()
  await once(child, 'close')
  assert.equal((await rows.next()).done, true)
})

test('the quiet receiver runs message hooks without displaying the messages itself', { timeout: 15000 }, async t => {
  const home = fixture(t)
  saveSession(join(home, '.freebubbles/state'))
  const log = join(home, 'hook.json')
  const { db } = openProvider('live')
  t.after(() => db.close())
  setOnMessage(db, ['sh', '-c', 'test -z "$FREEBUBBLES_QUIET_RECEIVER" && cat > "$1"', 'hook', log])
  const probe = 'data:text/javascript,' + encodeURIComponent(`process.stdout.write = () => process.stderr.write('display\\n')`)
  const receiver = spawn(process.execPath, ['--import', probe, 'bin/freebubbles', '--mode', 'live', 'wait', '--follow', '--json'], {
    env: { ...process.env, FREEBUBBLES_QUIET_RECEIVER: '1' }, stdio: ['ignore', 'ignore', 'pipe']
  })
  t.after(() => receiver.kill())
  const finished = once(receiver, 'close')
  let stderr = ''
  receiver.stderr.on('data', chunk => { stderr += chunk })
  const signal = AbortSignal.timeout(9000)
  while (!showOnMessage(db).last_run) await sleep(30, undefined, { signal })
  if (!stderr.includes('display\n')) await once(receiver.stderr, 'data', { signal: AbortSignal.timeout(1600) }).catch(error => {
    if (error.name !== 'AbortError') throw error
  })
  receiver.kill('SIGTERM')
  assert.deepEqual(await finished, [0, null])
  assert.doesNotMatch(stderr, /^display$/m)
  const hook = JSON.parse(readFileSync(log, 'utf8'))
  assert.deepEqual(hook.messages.map(({ id, text }) => [id, text]), [['first', 'Test 100%']])
  assert.equal(stored('first').text, 'Test 100%')
})

test('a following peer reads committed rows and stays when the receiver stops', { timeout: 10000 }, async t => {
  fixture(t)
  assert.equal(cli('setup').connected, true)
  const owner = openProvider('live')
  t.after(() => { owner.engine.close(); owner.db.close() })
  owner.lock = processLock('receiver.lock')
  await owner.connect()
  await owner.engine.share(owner.handles)
  const observer = createConnection(owner.engine.socket)
  t.after(() => observer.destroy())
  const frames = createInterface({ input: observer })[Symbol.asyncIterator]()
  observer.write('{"id":1,"method":"status"}\n')
  assert.equal(JSON.parse((await frames.next()).value).result.notifications, true)
  const peer = spawn('bin/freebubbles', ['--json', 'wait', '--follow', '--after', '0'], { stdio: ['ignore','pipe','inherit'] })
  t.after(() => peer.kill())
  const rows = createInterface({ input: peer.stdout })[Symbol.asyncIterator]()
  assert.equal(JSON.parse((await rows.next()).value).cursor, 1)
  for (const text of ['second', 'third']) {
    const item = owner.propose('send', { request_id: `watch-${text}`, chat, text })
    await owner.decide(item, true)
    assert.deepEqual(JSON.parse((await frames.next()).value), { event: 'change' })
    owner.engine.child.stdio[3].push(Buffer.from(JSON.stringify({ event: 'message', id: `in-${text}`, sender: chat, members: [chat],
      service: 'imessage', parts: [{ type: 'text', idx: 0, text: `${text} back` }], time: new Date().toISOString() }) + '\n'))
    assert.deepEqual(JSON.parse((await frames.next()).value), { event: 'change' })
    assert.deepEqual(JSON.parse((await rows.next()).value).messages.map(m => m.text), [`${text} back`])
  }
  const importer = openProvider('live')
  t.after(() => { importer.engine.close(); importer.db.close() })
  await importer.connect()
  assert.equal((await importer.syncHistory()).imported_messages, 2)
  assert.deepEqual(JSON.parse((await frames.next()).value), { event: 'change' })
  owner.engine.close()
  const next = openProvider('live')
  t.after(() => next.db.close())
  next.record({ id: 'after-stop', sender: chat, members: [chat], time: new Date().toISOString(), text: 'still here' })
  assert.deepEqual(JSON.parse((await rows.next()).value).messages.map(m => m.text), ['still here'])
  assert.equal(peer.exitCode, null)
})

test('live MCP reads the shared local store and cannot approve proposals', { timeout: 15000 }, async t => {
  const home = fixture(t)
  assert.equal(cli('setup').connected, true)
  const listener = createServer().listen(0, '127.0.0.1')
  await once(listener, 'listening')
  const port = String(listener.address().port)
  listener.close()
  const child = spawn('bin/freebubbles', ['--json', 'serve', '--port', port, '--allow-write'])
  t.after(() => child.kill())
  const [line] = await once(createInterface({ input: child.stdout }), 'line')
  const { url } = JSON.parse(line)
  const { status } = cli('probe', '--port', port)
  assert.deepEqual([status.connected, status.mode], [true, undefined])
  const token = scope => readFileSync(join(home, 'openbubbles', `${scope}.token`), 'utf8')
  const reader = await connect(t, url, token('read'))
  assert.equal((await reader.call('read_chat', { chat })).result.messages[0].text, 'Test 100%')
  assert.equal((await reader.call('send_message')).result.error.code, 'insufficient_scope')
  const writer = await connect(t, url, token('write'))
  const tools = (await writer.client.listTools()).tools.filter(t => !t.annotations.readOnlyHint)
  assert.deepEqual(tools.map(t => t.name).sort(), ['mark_read', 'react', 'send_message', 'set_typing'])
  const item = await writer.call('send_message', { to: chat, text: 'pending', request_id: 'mcp-proposal' })
  assert.equal(item.result.state, 'needs_approval')
  const direct = await writer.call('send_message', { to: 'new@example.invalid', text: 'pending', request_id: 'mcp-direct' })
  assert.equal(direct.result.state, 'needs_approval')
  const actionOf = id => inStore(p => p.proposal(id)).action
  assert.deepEqual(actionOf('mcp-proposal').destination.members, [chat])
  assert.deepEqual([actionOf('mcp-direct').kind, actionOf('mcp-direct').destination.members], ['direct', ['mailto:new@example.invalid']])
  assert.equal((await writer.call('approve')).result.error.code, 'unknown_tool')
  assert.equal(cli('status').messages, 1)
})

test('a line ends only at a newline, wherever the chunks are cut', async () => {
  const lines = ['{"text":"a\u2028b\u2029c \ud83c\udf89 \u00e9"}', '', '{"id":1}']
  const bytes = Buffer.from(lines.join('\n') + '\n')
  for (const size of [1, 3, bytes.length]) {
    const chunks = Array.from({ length: Math.ceil(bytes.length / size) }, (_, i) => bytes.subarray(i * size, (i + 1) * size))
    assert.deepEqual(await Array.fromAsync(linesOf(Readable.from(chunks, { objectMode: false }))), lines)
  }
})

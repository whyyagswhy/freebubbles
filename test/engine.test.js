import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { readFileSync, statSync } from 'node:fs'
import { createConnection, createServer } from 'node:net'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import test from 'node:test'
import { openProvider } from '../src/provider.js'
import { cli, connect, liveFixture as fixture } from './support.js'

const chat = 'mailto:friend@example.invalid'

test('setup enables live CLI reads, deduplicates replay and keeps archives separate', t => {
  const home = fixture(t)
  assert.equal(cli('status').mode, 'offline')
  assert.equal(cli('setup', '--history', '--no-history').error.code, 'usage')
  if (process.platform !== 'darwin') assert.equal(cli('setup', '--hardware-only').error.code, 'unsupported_platform')
  process.env.FAKE_EMPTY = '1'
  assert.equal(cli('setup', '--history', '--no-contacts').connected, true)
  assert.equal(cli('setup', '--history', '--no-contacts').imported_messages, 0)
  delete process.env.FAKE_EMPTY
  assert.equal(cli('setup', '--no-history', '--no-contacts').note, undefined)
  assert.equal(cli('setup', '--no-contacts', '--no-history').connected, true)
  const status = cli('status')
  assert.equal(status.mode, 'live')
  assert.deepEqual(status, cli('--mode', 'live', 'status'))
  assert.deepEqual(cli('handles').handles, ['mailto:me@example.invalid'])
  assert.equal(cli('chats').chats[0].id, chat)
  assert.equal(cli('contacts').contacts[0].handle, chat)
  assert.equal(cli('contacts', '--query', 'A Friend').contacts.length, 0)
  assert.equal(cli('setup', '--contacts').imported_contacts, 2)
  assert.equal(cli('contacts', '--query', 'A Friend').contacts[0].handle, chat)
  process.env.FAKE_EMPTY = '1'
  assert.equal(cli('setup', '--contacts').imported_contacts, 0)
  assert.deepEqual(cli('contacts').contacts, [{ handle: chat, name: chat }])
  assert.equal(cli('history', '--chat', chat).messages[0].text, 'Test 100%')
  assert.equal(cli('search', '--query', '%').messages.length, 1)
  assert.equal(cli('watch', '--after', '1').messages.length, 0)
  assert.equal(cli('--mode', 'offline', 'status').messages, 0)
  assert.equal(cli('demo').mode, 'demo')
  for (const file of ['store.sqlite', 'session.json']) {
    assert.equal(statSync(join(home, 'openbubbles', file)).mode & 0o777, 0o600)
  }
})

test('history is opt-in, pages oldest first in the store, and preserves live rows on replay', t => {
  fixture(t)
  assert.equal(cli('setup', '--no-history').imported_messages, undefined)
  assert.equal(cli('status').messages, 1)
  const result = cli('setup', '--history', '--contacts')
  assert.equal(result.imported_chats, 1)
  assert.equal(result.imported_messages, 2)
  assert.equal(result.imported_contacts, 2)
  assert.equal(result.messages, 3)
  assert.deepEqual(cli('history', '--chat', 'group:team').messages.map(m => m.id), ['second', 'older'])
  assert.equal(cli('history', '--chat', 'group:team').messages[1].contact, 'A Friend')
  assert.deepEqual(cli('history', '--chat', chat).messages.map(m => m.id), ['first'])
  const retry = cli('setup', '--history')
  assert.equal(retry.imported_chats, 0)
  assert.equal(retry.imported_messages, 0)
  assert.equal(retry.messages, 3)
})

test('a matching cloud message identifies a legacy group without merging groups by members', t => {
  fixture(t)
  process.env.FAKE_MIXED_GROUPS = '1'
  assert.equal(cli('setup', '--no-history').chats, 4)
  const result = cli('setup', '--history')
  assert.equal(result.imported_messages, 1)
  assert.equal(result.chats, 3)
  assert.deepEqual(cli('history', '--chat', 'group:team').messages.map(m => m.id), ['older', 'live', 'second'])
  assert.deepEqual(cli('history', '--chat', 'group:another').messages.map(m => m.id), ['unrelated'])
})

test('failed history leaves no partial pages and does not discard the saved session', t => {
  fixture(t)
  process.env.FAKE_FAILURE = 'history_locked'
  assert.equal(cli('setup', '--history').error.code, 'history_locked')
  assert.equal(cli('status').live, true)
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
  const groups = cli('chats').chats.filter(c => c.members.length > 1)
  assert.equal(groups.length, 2)
  const group = groups.find(c => c.members.length === 3)
  assert.deepEqual(cli('history', '--chat', group.id).messages.map(m => m.id), ['third', 'second'])
  assert.deepEqual(cli('watch', '--after', '2', '--chat', group.id).messages.map(m => m.id), ['third'])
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
  assert.equal(cli('send', '--chat', chat, '--address', chat, '--text', 'test').error.code, 'invalid_input')
  const request = cli('send', '--address', chat, '--text', 'outgoing')
  assert.equal(request.state, 'pending')
  assert.equal(request.action.sender, 'mailto:me@example.invalid')
  assert.equal(cli('approve', request.id).error.code, 'owner_required')
  const provider = openProvider('live')
  t.after(() => { provider.engine.close(); provider.db.close() })
  await provider.connect()
  const item = provider.proposal(request.id)
  const sent = await provider.decide(item, true)
  assert.equal(sent.state, 'accepted')
  assert.equal(sent.result.confirmed, true)
  assert.equal(sent.result.chat, chat)
  await assert.rejects(provider.decide(item, true), { code: 'not_pending' })
  assert.deepEqual(cli('history', '--chat', chat).messages.map(m => m.text), ['outgoing', 'Test 100%'])
})

test('a failed send cannot be repeated or appear in history', async t => {
  fixture(t)
  assert.equal(cli('setup').connected, true)
  process.env.FAKE_FAILURE = 'send_failed'
  const request = cli('send', '--chat', chat, '--text', 'not sent')
  const provider = openProvider('live')
  t.after(() => { provider.engine.close(); provider.db.close() })
  await provider.connect()
  const item = provider.proposal(request.id)
  await assert.rejects(provider.decide(item, true), { code: 'send_failed' })
  assert.equal(provider.proposal(request.id).state, 'unknown')
  await assert.rejects(provider.decide(item, true), { code: 'not_pending' })
  assert.equal(provider.status().messages, 1)
})

test('interactive send reviews the exact request before sending once', t => {
  fixture(t)
  assert.equal(cli('setup').connected, true)
  const output = execFileSync('python3', ['test/terminal.py', 'send', 'terminal-test', 'terminal-test',
    '--address', 'friend@example.invalid', '--text', 'check terminal'], { encoding: 'utf8', timeout: 10000 })
  const review = output.split('press Enter to cancel:')[0]
  assert.match(review, /check terminal/)
  assert.ok(review.includes(chat))
  assert.match(output, /"state": "accepted"/)
  assert.equal(cli('search', '--query', 'check terminal').messages.length, 1)
})

test('watch --follow shares one engine with a concurrent sender', { timeout: 10000 }, async t => {
  fixture(t)
  assert.equal(cli('setup').connected, true)
  const child = spawn('bin/freebubbles', ['--json', 'watch', '--follow', '--after', '0'])
  t.after(() => child.kill())
  const rows = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  assert.equal(JSON.parse((await rows.next()).value).cursor, 1)
  const provider = openProvider('live')
  t.after(() => { provider.engine.close(); provider.db.close() })
  await provider.connect()
  const item = await provider.propose('send', { request_id: 'watch-test', chat, text: 'live change' })
  await provider.decide(item, true)
  assert.equal(JSON.parse((await rows.next()).value).messages[0].text, 'live change')
  child.kill()
  await once(child, 'close')
})

test('a following peer reads committed rows and exits when the receiver stops', { timeout: 10000 }, async t => {
  fixture(t)
  assert.equal(cli('setup').connected, true)
  const owner = openProvider('live')
  t.after(() => { owner.engine.close(); owner.db.close() })
  await owner.connect()
  await owner.engine.share(owner.handles)
  const observer = createConnection(owner.engine.socket)
  t.after(() => observer.destroy())
  const frames = createInterface({ input: observer })[Symbol.asyncIterator]()
  observer.write('{"id":1,"method":"status"}\n')
  assert.equal(JSON.parse((await frames.next()).value).result.notifications, true)
  const peer = spawn('bin/freebubbles', ['--json', 'watch', '--follow', '--after', '0', '--limit', '1'])
  t.after(() => peer.kill())
  const rows = createInterface({ input: peer.stdout })[Symbol.asyncIterator]()
  assert.equal(JSON.parse((await rows.next()).value).cursor, 1)
  for (const text of ['second', 'third']) {
    const item = owner.propose('send', { request_id: `watch-${text}`, chat, text })
    await owner.decide(item, true)
    assert.deepEqual(JSON.parse((await frames.next()).value), { event: 'change' })
    assert.equal(JSON.parse((await rows.next()).value).messages[0].text, text)
  }
  const importer = openProvider('live')
  t.after(() => { importer.engine.close(); importer.db.close() })
  await importer.connect()
  assert.equal((await importer.syncHistory()).imported_messages, 2)
  assert.deepEqual(JSON.parse((await frames.next()).value), { event: 'change' })
  assert.equal(JSON.parse((await rows.next()).value).messages[0].id, 'older')
  assert.equal(JSON.parse((await rows.next()).value).messages[0].id, 'second')
  owner.engine.close()
  assert.equal(JSON.parse((await rows.next()).value).error.code, 'engine_closed')
})

test('live MCP reads the shared local store and cannot approve proposals', { timeout: 15000 }, async t => {
  const home = fixture(t)
  assert.equal(cli('setup').connected, true)
  assert.equal(cli('serve', '--origin', 'https://service.invalid', '--chatgpt').error.code, 'local_only')
  const listener = createServer().listen(0, '127.0.0.1')
  await once(listener, 'listening')
  const port = String(listener.address().port)
  listener.close()
  const child = spawn('bin/freebubbles', ['--json', 'serve', '--port', port, '--allow-write'])
  t.after(() => child.kill())
  const [line] = await once(createInterface({ input: child.stdout }), 'line')
  const { url } = JSON.parse(line)
  assert.equal(cli('probe', '--port', port).status.live, true)
  const token = scope => readFileSync(join(home, 'openbubbles', `${scope}.token`), 'utf8')
  const reader = await connect(t, url, token('read'))
  assert.equal((await reader.call('get_history', { chat })).structuredContent.messages[0].text, 'Test 100%')
  assert.equal((await reader.call('propose_direct')).structuredContent.error.code, 'insufficient_scope')
  const writer = await connect(t, url, token('write'))
  const tools = (await writer.client.listTools()).tools.filter(t => !t.annotations.readOnlyHint)
  assert.deepEqual(tools.map(t => t.name).sort(), ['propose_direct', 'propose_message'])
  const item = await writer.call('propose_message', { chat, text: 'pending', request_id: 'mcp-proposal' })
  assert.equal(item.structuredContent.state, 'pending')
  const direct = await writer.call('propose_direct', { address: chat, text: 'pending', request_id: 'mcp-direct' })
  assert.deepEqual(direct.structuredContent.action.destination.members, [chat])
  assert.equal((await writer.call('approve')).structuredContent.error.code, 'unknown_tool')
  assert.equal(cli('status').messages, 1)
})

import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { InMemoryTransport } from '@modelcontextprotocol/server'
import { Client } from '@modelcontextprotocol/client'
import { openProvider } from '../src/provider.js'
import { createServer } from '../src/server.js'
import assert from 'node:assert/strict'
import test from 'node:test'

function attributed(text) {
  const payload = Buffer.from(text)
  const length = payload.length
  return Buffer.concat([
    Buffer.from('\x04\x0bstreamtyped\x81\xe8\x03\x84\x01@\x84\x84\x84\x12NSAttributedString\x00\x84\x84\x08NSObject\x00\x85\x92\x84\x84\x84\x08NSString\x01\x94\x84\x01+', 'latin1'),
    length < 128 ? Buffer.from([length]) : Buffer.from([0x81, length & 255, length >> 8]),
    payload, Buffer.from([0x86, 0x86])
  ])
}

function sample(t) {
  const home = mkdtempSync(join(tmpdir(), 'freebubbles-offline-'))
  process.env.FREEBUBBLES_HOME = home
  const path = join(home, 'chat.db')
  const db = new DatabaseSync(path)
  t.after(() => {
    db.close()
    rmSync(home, { recursive: true, force: true })
  })
  db.exec(`
    CREATE TABLE chat(guid, display_name, chat_identifier);
    CREATE TABLE handle(id);
    CREATE TABLE chat_handle_join(chat_id, handle_id);
    CREATE TABLE message(guid, is_from_me, date, text, handle_id, attributedBody);
    CREATE TABLE chat_message_join(chat_id, message_id);
    INSERT INTO chat VALUES ('sample','Practice','sample');
    INSERT INTO handle VALUES ('peer');
    INSERT INTO chat_handle_join VALUES (1,1);
  `)
  function add(id, body, text = null, date = 788918400123456789n) {
    const row = db.prepare('INSERT INTO message VALUES (?,0,?,?,1,?)').run(id, date, text, body)
    db.prepare('INSERT INTO chat_message_join VALUES (1,?)').run(row.lastInsertRowid)
  }
  function cli(...args) {
    const result = spawnSync('bin/freebubbles', ['--json', ...args], { encoding: 'utf8' })
    assert.equal(result.status, 0)
    return JSON.parse(result.stdout)
  }
  return { add, cli, load: () => cli('import-db', path) }
}

test('snapshot preserves nanoseconds without rounding, including before the Apple epoch', t => {
  const { add, load, cli } = sample(t)
  add('nano', null, 'now')
  add('before', null, 'earlier', -1999999999999n)
  add('legacy', null, 'old format', 100)
  load()
  const times = Object.fromEntries(cli('history', '--chat', 'sample').messages.map(m => [m.id, m.time]))
  assert.equal(times.nano, '2026-01-01T00:00:00.123456789Z')
  assert.equal(times.before, '2000-12-31T23:26:40.000000001Z')
  assert.equal(times.legacy, '2001-01-01T00:01:40Z')
})

test('snapshot decodes length-prefixed body text without scanning unrelated bytes or replacing plain text', async t => {
  const { add, load, cli } = sample(t)
  const long = 'café 慢'.repeat(42)
  add('long', attributed(long))
  add('short', attributed('Comet 🌙'), '')
  add('attachment', attributed('\ufffc'))
  add('plain', attributed('discarded'), 'keep')
  add('bad', attributed('truncated').subarray(0, -5))
  add('other', Buffer.from('noise NSString\x01\x94\x84\x01+\x06hidden\x86', 'latin1'))
  const result = load()
  assert.equal(result.inserted, 6)
  assert.equal(result.without_text, 2)
  assert.equal(result.decoded_bodies, 3)
  assert.equal(load().inserted, 0)
  const rows = cli('history', '--chat', 'sample').messages
  assert.deepEqual(Object.fromEntries(rows.map(m => [m.id, m.text])), {
    long, short: 'Comet 🌙', attachment: '\ufffc', plain: 'keep', bad: null, other: null
  })
  const provider = openProvider('offline')
  const server = createServer(provider)
  const [a, b] = InMemoryTransport.createLinkedPair()
  const client = new Client({ name: 'offline-check', version: '1' })
  t.after(async () => {
    await client.close()
    await server.close()
    provider.db.close()
  })
  await server.connect(a)
  await client.connect(b)
  const list = await client.listTools()
  assert.ok(list.tools.every(tool => tool.annotations.readOnlyHint))
  const history = await client.callTool({ name: 'get_history', arguments: { chat: 'sample' } })
  assert.deepEqual(history.structuredContent.messages, rows)
  const resultPage = await client.callTool({ name: 'search_messages', arguments: { query: 'comet' } })
  assert.deepEqual(resultPage.structuredContent, cli('search', '--query', 'comet'))
  assert.equal(resultPage.structuredContent.messages[0].id, 'short')
})

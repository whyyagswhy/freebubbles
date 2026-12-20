import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { closeSync, openSync, writeFileSync, writeSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { importImsg, openDatabase } from '../src/data.js'
import { isolate } from './support.js'

function fixture(t) {
  const path = join(isolate(t), 'export.jsonl')
  const db = openDatabase('offline')
  t.after(() => db.close())
  return { db, path }
}

function record(guid, fields = {}) {
  return { guid, chat_guid: 'group', participants: ['sam'], sender: 'sam', is_from_me: false,
    created_at: '2026-01-02T00:00:00Z', text: 'sample', ...fields }
}

test('imsg import orders exact instants across offsets and preserves input order for ties', t => {
  const { db, path } = fixture(t)
  const rows = [
    record('later', { created_at: '2026-01-02T00:00:00.123000002Z', text: '🌱'.repeat(32768) }),
    record('tie-first', { created_at: '2026-01-02T01:00:00.123000001+01:00' }),
    record('previous-day', { created_at: '2026-01-01T23:59:59.9Z' }),
    record('tie-second', { created_at: '2026-01-01T19:00:00.12300000100-05:00' }),
    record('first-fraction', { created_at: '2026-01-02T00:00:00.1230000009Z',
      chat_name: '  Last title  ', participants: ['jo'] })
  ]
  writeFileSync(path, rows.map(row => JSON.stringify(row)).join('\r\n \r\n'))
  assert.deepEqual(importImsg(db, path), { chats: 1, inserted: rows.length })
  const saved = db.prepare('SELECT id,time FROM messages ORDER BY seq').all()
  assert.deepEqual(saved.map(({ id }) => id), ['previous-day', 'first-fraction', 'tie-first', 'tie-second', 'later'])
  assert.deepEqual(Object.fromEntries(saved.map(({ id, time }) => [id, time])),
    Object.fromEntries(rows.map(({ guid, created_at }) => [guid, created_at])))
  assert.ok(db.prepare('SELECT text FROM messages WHERE id=?').get('later').text === rows[0].text)
  assert.deepEqual({ ...db.prepare('SELECT title,members FROM chats').get() },
    { title: 'Last title', members: '["jo"]' })

  writeFileSync(path, JSON.stringify({ ...rows[0], chat_name: 'Revised', text: 'replacement' }))
  assert.deepEqual(importImsg(db, path), { chats: 1, inserted: 0 })
  assert.equal(db.prepare('SELECT title FROM chats').get().title, 'Revised')
  assert.ok(db.prepare('SELECT text FROM messages WHERE id=?').get('later').text === rows[0].text)
})

for (const [reason, last, code = 'invalid_export'] of [
  ['malformed JSON', '{'],
  ['wrong row shape', JSON.stringify(record('invalid', { participants: 'sam' }))],
  ['invalid timestamp', JSON.stringify(record('invalid', { created_at: 'not a date' }))],
  ['blank sender', JSON.stringify(record('invalid', { sender: '   ' }))],
  ['overlong text', JSON.stringify(record('invalid', { text: 'x'.repeat(65537) }))],
  ['overlong final title', JSON.stringify(record('invalid', { chat_name: 'x'.repeat(513) }))],
  ['duplicate message ID across chats', JSON.stringify(record(' new ', { chat_guid: 'yet-another-chat' })), 'invalid_archive']
]) {
  test(`imsg reports ${reason} on its physical line without publishing partial changes`, t => {
    const { db, path } = fixture(t)
    writeFileSync(path, JSON.stringify(record('original', { chat_name: 'Original' })))
    importImsg(db, path)
    const first = record('new', { chat_name: 'New' })
    const second = record('another', { chat_guid: 'another-chat' })
    writeFileSync(path, `\r\n${JSON.stringify(first)}\r\n \r\n${JSON.stringify(second)}\r\n${last}`)
    assert.throws(() => importImsg(db, path), { code, message: /\bline 5\b/ })
    assert.deepEqual(db.prepare('SELECT id FROM messages').all().map(({ id }) => id), ['original'])
    assert.deepEqual(db.prepare('SELECT title FROM chats').all().map(({ title }) => title), ['Original'])
    writeFileSync(path, JSON.stringify(second))
    assert.deepEqual(importImsg(db, path), { chats: 1, inserted: 1 })
  })
}

test('imsg validates the final chat metadata rather than a superseded title', t => {
  const { db, path } = fixture(t)
  writeFileSync(path, [record('first', { chat_name: 'x'.repeat(513) }), record('second', { chat_name: 'Final' })]
    .map(row => JSON.stringify(row)).join('\n'))
  assert.deepEqual(importImsg(db, path), { chats: 1, inserted: 2 })
  assert.equal(db.prepare('SELECT title FROM chats').get().title, 'Final')
})

test('imsg import rejects an oversized physical line even if the excess is ignored JSON', t => {
  const { db, path } = fixture(t)
  writeFileSync(path, `\n${JSON.stringify(record('oversized', { ignored: 'x'.repeat(4 * 1024 * 1024) }))}`)
  assert.throws(() => importImsg(db, path), { code: 'invalid_export', message: /\bline 2\b/i })
  assert.equal(db.prepare('SELECT count(*) AS count FROM messages').get().count, 0)
})

test('imsg import rolls back chat updates and messages when final publication fails', t => {
  const { db, path } = fixture(t)
  writeFileSync(path, JSON.stringify(record('original', { chat_name: 'Original' })))
  importImsg(db, path)
  db.exec(`CREATE TRIGGER reject_message BEFORE INSERT ON messages WHEN NEW.id = 'reject'
    BEGIN SELECT RAISE(ABORT, 'synthetic store failure'); END`)
  writeFileSync(path, [record('first', { chat_name: 'Revised' }), record('reject', { chat_guid: 'another-chat' })]
    .map(row => JSON.stringify(row)).join('\n'))
  assert.throws(() => importImsg(db, path), /synthetic store failure/)
  assert.deepEqual(db.prepare('SELECT id FROM messages').all().map(({ id }) => id), ['original'])
  assert.deepEqual(db.prepare('SELECT title FROM chats').all().map(({ title }) => title), ['Original'])
})

test('imsg CLI imports more input than fits in a modest V8 heap', t => {
  const { db, path } = fixture(t)
  const count = 6000
  const text = 'x'.repeat(8192)
  const fd = openSync(path, 'w')
  try {
    for (let i = count; i > 0; i--) {
      const created_at = new Date(Date.UTC(2026, 0, 2) + i * 1000).toISOString()
      writeSync(fd, JSON.stringify(record(String(i), { created_at, text })) + '\n')
    }
  } finally {
    closeSync(fd)
  }
  const child = spawnSync(process.execPath, ['--max-old-space-size=32', 'bin/freebubbles',
    '--json', '--mode', 'offline', 'import-imsg', path], { encoding: 'utf8', timeout: 60000 })
  assert.equal(child.status, 0, /heap out of memory/i.test(child.stderr) ?
    'Importer exhausted the 32 MiB V8 old space' : child.error?.message || child.stdout || child.stderr)
  assert.deepEqual(JSON.parse(child.stdout), { mode: 'offline', chats: 1, inserted: count })
  const saved = db.prepare('SELECT count(*) AS count, sum(length(text)) AS text_bytes FROM messages').get()
  assert.deepEqual({ ...saved }, { count, text_bytes: count * text.length })
  assert.equal(db.prepare('SELECT id FROM messages ORDER BY seq LIMIT 1').get().id, '1')
  assert.equal(db.prepare('SELECT id FROM messages ORDER BY seq DESC LIMIT 1').get().id, String(count))
})

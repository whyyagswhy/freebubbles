import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createConnection } from 'node:net'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { DatabaseSync } from 'node:sqlite'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import { openDatabase } from '../src/data.js'
import { Engine } from '../src/engine.js'
import { OpenBubbles, openProvider } from '../src/provider.js'
import { cli, connect, isolate, liveFixture, service, stored, storedEvents } from './support.js'

const me = 'mailto:me@example.invalid'
const friend = 'mailto:friend@example.invalid'
const neighbor = 'tel:+15550100001'
const guest = 'tel:+15550100002'
const chat = 'group:intake'
const at = n => new Date(Date.UTC(2026, 0, 2, 0, 0, n)).toISOString()
const text = (text, idx = 0) => ({ type: 'text', idx, text })
const frame = (event, id, n, data = {}) => ({
  event, id, sender: friend, members: [friend, neighbor], isGroup: true, conversation: 'INTAKE', time: at(n), ...data
})
const message = (id, n, parts, data = {}) => frame('message', id, n, { service: 'imessage', parts, ...data })
const seconds = n => at(n).replace('.000', '')
const setup = () => cli('setup', '--no-contacts', '--no-history')

function inStore(read) {
  const provider = openProvider('live')
  try {
    return read(provider)
  } finally {
    provider.db.close()
  }
}

function script(t, frames) {
  const home = liveFixture(t)
  process.env.FAKE_EVENTS = join(home, 'events.json')
  process.env.FAKE_JOURNAL = join(home, 'journal.json')
  process.env.FAKE_REQUESTS = join(home, 'requests.ndjson')
  writeFileSync(process.env.FAKE_EVENTS, JSON.stringify(frames))
  return home
}

const journal = () => JSON.parse(readFileSync(process.env.FAKE_JOURNAL, 'utf8'))
const requests = () => readFileSync(process.env.FAKE_REQUESTS, 'utf8').trim().split('\n').map(s => JSON.parse(s))
const ackTokens = () => requests().filter(r => r.method === 'ack').map(r => r.event)

const file = {
  type: 'attachment', idx: 2, name: 'map.png', mime: 'image/png', uti: 'public.png', size: 4, iris: true,
  source: { mmcs: [{ signature: 'c2ln', object: 'invented-object', url: 'https://files.example.invalid/map', key: 'a2V5', size: 4 }] }
}
const inline = {
  type: 'attachment', idx: 4, name: 'note.txt', mime: 'text/plain', uti: 'public.plain-text', size: 5,
  source: { inline: 'cGVhcnM=' }
}
const { source: mmcsSource, ...fileMetadata } = file
const { source: inlineSource, ...inlineMetadata } = inline
const noSources = output => {
  assert.doesNotMatch(JSON.stringify(output), /"(?:source|key|url|signature|inline)"|c2ln|a2V5|cGVhcnM=|files\.example\.invalid/)
}

test('intake projects messages, receipts, reactions, chat changes and auxiliary events to CLI and MCP', { timeout: 15000 }, async t => {
  const bold = { ...text('Hello '), format: ['bold'], animation: 'bloom' }
  const mention = { type: 'mention', idx: 1, handle: neighbor, text: 'Neighbor' }
  const object = { type: 'object', idx: 3, object: 'placeholder' }
  const sms = { is_phone: true, from_handle: neighbor, using_number: guest }
  const app = { name: 'Fictional', bundle_id: 'invalid.example.fictional' }
  const frames = [
    message('parent', 1, [text('First')]),
    message('rich', 2, [bold, mention, file, object, inline], {
      service: 'sms', sms, app, voice: true, scheduled: 1767312000000, verification_failed: true, subject: 'Plans',
      reply_to: 'parent', reply_part: '0:0', effect: 'com.apple.messages.effect.CKLasersEffect'
    }),
    message('edited-target', 3, [text('First draft'), { ...text(' and unchanged', 1), format: ['italic'] }],
      { effect: 'unrecognized.example.effect' }),
    message('retracted-file', 4, [file]),
    frame('react', 'love', 5, { sender: neighbor, target: 'rich', part: 0, reaction: 'heart', enable: true }),
    frame('react', 'emoji', 6, { target: 'rich', part: 1, reaction: 'emoji', emoji: '🍐', enable: true }),
    frame('react', 'emoji-remove', 7, { target: 'rich', part: 1, reaction: 'emoji', emoji: '🍐', enable: false }),
    frame('react', 'emoji-other', 8, { sender: neighbor, target: 'rich', part: 1, reaction: 'emoji', emoji: '🍎', enable: true }),
    frame('edit', 'edit', 9, { target: 'edited-target', part: 0, parts: [text('Revised draft')] }),
    frame('unsend', 'unsend', 10, { target: 'retracted-file', part: 2 }),
    frame('delivered', 'rich', 11),
    frame('delivered', 'rich', 12),
    frame('read', 'rich', 13),
    frame('read', 'rich', 14),
    frame('read', 'parent', 15),
    frame('mark_unread', 'parent', 16),
    frame('read', 'not-in-store', 17),
    frame('rename_message', 'rename', 18, { name: 'Picnic plans' }),
    frame('change_participants', 'participants', 19, {
      participants: [guest, me, friend, guest], group_version: 3
    }),
    frame('typing', 'typing', 20, { typing: true, app: app.bundle_id }),
    frame('error', 'error', 21, { target: 'rich', status: 15, reason: 'Invented reason' }),
    frame('future_kind', 'future', 22, { color: 'lavender' }),
    frame('notify_anyways', 'unknown-chat', 23, { conversation: 'Auxiliary' }),
    frame('message_read_on_device', 'edited-target', 24)
  ]
  const home = script(t, frames)
  const status = setup()
  assert.equal(status.connected, true)
  assert.equal(status.skipped_events, undefined)

  const rich = stored('rich')
  assert.equal(rich.text, 'Hello Neighbor')
  assert.deepEqual(rich.parts, [bold, mention, fileMetadata, object, inlineMetadata])
  assert.deepEqual(rich.files, [
    { name: file.name, mime: file.mime, size: file.size, part: file.idx },
    { name: inline.name, mime: inline.mime, size: inline.size, part: inline.idx }
  ])
  assert.equal(rich.service, 'sms')
  assert.deepEqual(rich.sms, sms)
  assert.deepEqual(rich.app, app)
  assert.equal(rich.voice, true)
  assert.equal(rich.scheduled, 1767312000000)
  assert.equal(rich.verification_failed, true)
  assert.equal(rich.subject, 'Plans')
  assert.equal(rich.effect, 'lasers')
  assert.equal(rich.reply_to, 'parent')
  assert.equal(rich.reply_part, '0:0')
  assert.equal(rich.delivered, at(11))
  assert.equal(rich.read, at(13))
  assert.equal(stored('parent').read, null)
  assert.deepEqual(rich.reactions, [
    { sender: neighbor, reaction: 'love', part: 0, time: at(5) },
    { sender: neighbor, reaction: '🍎', part: 1, time: at(8) }
  ])
  assert.deepEqual(rich.events.map(({ kind, data }) => ({ kind, data })),
    [{ kind: 'error', data: { status: 15, reason: 'Invented reason' } }])

  const { mode, ...shown } = cli('message', 'rich')
  assert.equal(mode, 'live')
  assert.deepEqual(shown, {
    id: 'rich', chat, chat_name: 'Picnic plans', from: 'friend@example.invalid', time: seconds(2), text: 'Hello Neighbor', text_part: 0,
    reply_to: 'parent', quote: { from: 'friend@example.invalid', time: seconds(1), text: 'First' }, files: rich.files, voice: true, service: 'sms', effect: 'lasers', subject: 'Plans',
    reactions: [{ from: '+15550100001', reaction: 'love', part: 0 }, { from: '+15550100001', reaction: '🍎', part: 1 }],
    delivered: seconds(11), read: seconds(13)
  })

  const edited = stored('edited-target')
  assert.equal(edited.effect, 'unrecognized.example.effect')
  assert.equal(edited.text, 'Revised draft and unchanged')
  assert.equal(edited.edited, at(9))
  assert.equal(edited.read, at(24))
  assert.deepEqual(edited.events[0].data, { part: 0, parts: [text('Revised draft')], previous: [text('First draft')] })
  assert.deepEqual(cli('message', 'edited-target').edits, [{ time: seconds(9), was: 'First draft' }])
  const unsent = stored('retracted-file')
  assert.deepEqual(unsent.parts, [{ type: 'unsent', idx: file.idx }])
  assert.deepEqual(unsent.files, [])
  assert.equal(unsent.text, null)
  assert.equal(unsent.unsent, at(10))
  const db = new DatabaseSync(join(home, 'openbubbles/store.sqlite'))
  try {
    const sources = db.prepare('SELECT message,part,source FROM attachments ORDER BY part').all()
    assert.deepEqual(sources.map(row => [row.message, row.part, JSON.parse(row.source)]),
      [['rich', 2, mmcsSource], ['rich', 4, inlineSource]])
  } finally {
    db.close()
  }

  const all = storedEvents()
  const events = all.filter(e => e.chat === chat)
  assert.deepEqual(events.map(e => e.kind),
    ['edit', 'unsend', 'rename_message', 'change_participants', 'typing', 'error', 'future_kind'])
  assert.deepEqual(events.slice(2).map(e => e.data), [
    { name: 'Picnic plans', previous: `${friend}, ${neighbor}` },
    { members: [friend, guest], added: [guest], removed: [neighbor], group_version: 3 },
    { typing: true, app: app.bundle_id },
    { status: 15, reason: 'Invented reason' },
    { color: 'lavender' }
  ])
  assert.equal(storedEvents('rename_message').length, 1)
  assert.equal(all.at(-1).chat, 'group:auxiliary')
  const chats = cli('chats').chats
  assert.equal(chats.length, 2)
  const group = chats.find(c => c.chat === chat)
  assert.equal(group.name, 'Picnic plans')
  assert.deepEqual(group.members, ['friend@example.invalid', '+15550100002'])
  const row = inStore(p => p.listChats({ limit: 20, offset: 0 })).chats.find(c => c.id === chat)
  assert.equal(row.last.service, 'imessage')
  assert.deepEqual(row.members, [friend, guest])
  const history = cli('read', chat)
  const removed = history.messages.find(m => m.id === 'emoji-remove')
  assert.deepEqual([removed.unreacted, removed.to], ['🍐', 'rich'])
  assert.equal(history.messages.find(m => m.id === 'rich').service, 'sms')
  assert.equal(history.messages.find(m => m.id === 'edited-target').edited, true)
  assert.equal(history.messages.find(m => m.id === 'retracted-file').unsent, true)
  for (const output of [
    history, cli('search', 'hello', '--chat', chat), cli('wait', '--after', '0', '--chat', chat, '--timeout', '0')
  ]) {
    assert.ok(output.messages.length)
    assert.ok(output.messages.every(m => !Object.hasOwn(m, 'content') && !Object.hasOwn(m, 'parts') && m.id !== 'typing'))
    noSources(output)
  }
  noSources([rich, edited, all, shown])

  const { resource } = await service(t, { mode: 'live', write: false })
  const token = readFileSync(join(home, 'openbubbles/read.token'), 'utf8')
  const { call } = await connect(t, resource, token)
  const messageResult = await call('get_message', { message: 'rich' })
  const chatResult = await call('read_chat', { chat })
  assert.deepEqual(messageResult.result, shown)
  assert.deepEqual({ mode, ...chatResult.result }, history)
  noSources([messageResult, chatResult])
})

test('journal acks all committed frames, including duplicates and no-op receipts, then has nothing to replay', t => {
  const idea = message('idea', 1, [text('Look for pears')])
  const typing = frame('typing', 'typing', 2, { typing: true })
  script(t, [idea, idea, frame('delivered', 'missing', 3), typing, typing])
  assert.equal(setup().messages, 2)
  const state = journal()
  assert.deepEqual(state.pending, [])
  assert.equal(state.acked.length, 6)
  assert.deepEqual(state.acked, Object.values(state.delivered))
  assert.deepEqual(ackTokens(), state.acked)
  assert.deepEqual(storedEvents().map(e => [e.kind, e.id]), [['typing', 'typing']])
  assert.equal(cli('status').messages, 2)
  assert.deepEqual(journal(), state)
  assert.deepEqual(ackTokens(), state.acked)
})

test('a rolled-back frame stays pending, then commits once and acks its original token on restart', t => {
  const home = script(t, [message('blocked', 1, [text('Try later')])])
  const store = new OpenBubbles()
  store.db.exec(`CREATE TRIGGER reject_blocked BEFORE INSERT ON messages WHEN NEW.id='blocked'
    BEGIN SELECT RAISE(ABORT, 'invented failure'); END`)
  store.db.close()
  const first = setup()
  assert.equal(first.messages, 1)
  assert.equal(first.skipped_events, 1)
  assert.equal(cli('message', 'blocked').error.code, 'unknown_message')
  const pending = journal()
  assert.equal(pending.pending.length, 1)
  assert.equal(pending.pending[0].id, 'blocked')
  assert.deepEqual(ackTokens(), [pending.delivered.first])

  const db = new DatabaseSync(join(home, 'openbubbles/store.sqlite'))
  db.exec('DROP TRIGGER reject_blocked')
  db.close()
  const second = cli('status')
  assert.equal(second.messages, 2)
  assert.equal(second.skipped_events, undefined)
  assert.equal(stored('blocked').text, 'Try later')
  assert.deepEqual(journal().pending, [])
  assert.deepEqual(ackTokens(), [pending.delivered.first, pending.pending[0].ack])
  assert.deepEqual(journal().acked, ackTokens())
  assert.equal(cli('status').messages, 2)
  assert.deepEqual(journal().acked, ackTokens())
  assert.equal(ackTokens().length, 2)
})

test('frame order controls edits, retractions, reaction removal and the final chat title', t => {
  script(t, [
    message('note', 1, [text('Private draft')]),
    frame('edit', 'edit-note', 2, { target: 'note', part: 0, parts: [text('Also private')] }),
    frame('unsend', 'retract-note', 3, { target: 'note', part: 0 }),
    frame('react', 'add', 4, { target: 'note', part: 0, reaction: 'like', enable: true }),
    frame('react', 'remove', 5, { target: 'note', part: 0, reaction: 'like', enable: false }),
    frame('rename_message', 'first-name', 6, { name: 'Name A' }),
    frame('rename_message', 'second-name', 7, { name: 'Name B' })
  ])
  assert.equal(setup().messages, 4)
  const note = stored('note')
  assert.equal(note.text, null)
  assert.deepEqual(note.parts, [{ type: 'unsent', idx: 0 }])
  assert.equal(note.edited, at(2))
  assert.equal(note.unsent, at(3))
  assert.deepEqual(note.reactions, [])
  assert.deepEqual(note.events.map(({ kind, data }) => [kind, data]), [
    ['edit', { part: 0, parts: [], previous: [] }], ['unsend', { part: 0 }]
  ])
  assert.equal(inStore(p => p.chat(chat)).title, 'Name B')
  assert.equal(cli('chats').chats.find(c => c.chat === chat).name, 'Name B')
  const events = storedEvents()
  assert.deepEqual(events.map(e => e.id), ['edit-note', 'retract-note', 'first-name', 'second-name'])
  assert.equal(events.at(-1).data.previous, 'Name A')
  assert.doesNotMatch(JSON.stringify([note, events, cli('message', 'note'), cli('read', chat)]), /Private draft|Also private/)
  assert.deepEqual(ackTokens(), Object.values(journal().delivered))
})

test('frames that omit optional engine fields are still recorded and acknowledged', t => {
  script(t, [
    message('loose', 1, [{ type: 'text', text: 'Hi ' }, { type: 'mention', handle: neighbor, text: 'Neighbor' }]),
    frame('edit', 'loose-edit', 2, { target: 'loose', part: 0, parts: [{ type: 'text', text: 'Hello ' }] }),
    frame('react', 'bare-emoji', 3, { target: 'loose', reaction: 'emoji', enable: true }),
    frame('message', 'plain', 4, { text: 'Plain text' }),
    frame('rename_message', 'unnamed', 5, { name: '' })
  ])
  const status = setup()
  assert.equal(status.messages, 4)
  assert.equal(status.skipped_events, undefined)
  const loose = stored('loose')
  assert.equal(loose.text, 'Hello Neighbor')
  assert.deepEqual(loose.parts.map(part => part.idx), [0, 1])
  assert.deepEqual(loose.reactions.map(({ reaction, part }) => [reaction, part]), [['emoji', 0]])
  assert.equal(stored('plain').text, 'Plain text')
  assert.equal(inStore(p => p.chat(chat)).title, `${friend}, ${neighbor}`)
  assert.equal(cli('chats').chats.find(c => c.chat === chat).name, 'friend@example.invalid, +15550100001')
  assert.deepEqual(journal().pending, [])
})

test('read tools validate IDs and cursor, and get_message also works in demo and offline', t => {
  const home = script(t, [])
  assert.ok(setup().connected)
  assert.equal(cli('message', 'nope').error.code, 'unknown_message')
  assert.equal(cli('message', '').error.code, 'invalid_input')
  assert.equal(cli('wait', '--after=-1', '--timeout', '0').error.code, 'invalid_input')
  assert.equal(cli('wait', '--chat', 'nope', '--timeout', '0').error.code, 'not_found')
  for (const mode of ['live', 'demo', 'offline']) assert.equal(cli('--mode', mode, 'events').error.code, 'usage')
  const demo = cli('--mode', 'demo', 'message', 'm2')
  assert.equal(demo.reply_to, 'm1')
  assert.equal(stored('m2', 'demo').service, null)
  assert.deepEqual(stored('m2', 'demo').reactions, [])
  const path = join(home, 'offline.json')
  writeFileSync(path, JSON.stringify({
    chats: [{ id: 'map', title: 'Map', members: [friend] }],
    messages: [{ id: 'route', chat: 'map', sender: friend, text: 'A route', time: at(1) }]
  }))
  assert.equal(cli('--mode', 'offline', 'import', path).inserted, 1)
  assert.equal(cli('--mode', 'offline', 'message', 'route').text, 'A route')
  const offline = stored('route', 'offline')
  assert.deepEqual(offline.events, [])
  assert.equal(offline.edited, null)
})

test('opening existing stores in all modes adds nullable columns without altering history', t => {
  const home = isolate(t)
  for (const mode of ['offline', 'demo', 'openbubbles']) {
    const path = join(home, mode)
    mkdirSync(path, { mode: 0o700 })
    const old = new DatabaseSync(join(path, 'store.sqlite'))
    old.exec(`CREATE TABLE chats (id TEXT PRIMARY KEY, title TEXT, members TEXT);
      CREATE TABLE messages (seq INTEGER PRIMARY KEY,id TEXT,chat TEXT,sender TEXT,time TEXT,
        text TEXT,reply_to TEXT,files TEXT,reaction TEXT,UNIQUE(id));
      INSERT INTO chats VALUES ('fixture','Fixture','[]');
      INSERT INTO messages VALUES (17,'prior','fixture','me','${at(1)}','Old text',NULL,'[]',NULL)`)
    old.close()
    const migrated = openDatabase(mode)
    try {
      assert.deepEqual(migrated.prepare('PRAGMA table_info(messages)').all().slice(-6).map(c => c.name),
        ['service', 'content', 'edited', 'unsent', 'delivered', 'read'])
      const row = migrated.prepare('SELECT seq,text,service,content,edited,unsent,delivered,read FROM messages').get()
      assert.deepEqual({ ...row },
        { seq: 17, text: 'Old text', service: null, content: null, edited: null, unsent: null, delivered: null, read: null })
    } finally {
      migrated.close()
    }
  }
})

test('Engine.ack writes only the fire-and-forget frame and stops writing on failure', () => {
  const engine = new Engine()
  engine.output = new PassThrough()
  engine.ack('synthetic-token')
  assert.equal(engine.output.read().toString(), '{"method":"ack","event":"synthetic-token"}\n')
  assert.equal(engine.pending.size, 0)
  engine.close()
  engine.ack('ignored')
  assert.equal(engine.output.read(), null)
})

test('receive sends ack only after the transaction is visible to a second connection', async t => {
  const home = liveFixture(t)
  const provider = new OpenBubbles()
  const observer = new DatabaseSync(join(home, 'openbubbles/store.sqlite'))
  t.after(() => { observer.close(); provider.db.close() })
  const acks = []
  provider.engine.ack = token => {
    assert.equal(observer.prepare('SELECT count(*) count FROM messages WHERE id=?').get(token).count, 1)
    acks.push(token)
  }
  const event = message('visible', 1, [text('Visible after commit')], { ack: 'visible' })
  await provider.receive(event)
  await provider.receive(event)
  provider.db.exec(`CREATE TRIGGER deny_message BEFORE INSERT ON messages WHEN NEW.id='unwritten'
    BEGIN SELECT RAISE(ABORT, 'invented failure'); END`)
  await assert.rejects(provider.receive(message('unwritten', 2, [text('Not recorded')], { ack: 'unwritten' })))
  assert.deepEqual(acks, ['visible', 'visible'])
})

test('a failed connection leaves the startup frame unacknowledged', t => {
  script(t, [])
  const provider = new OpenBubbles()
  provider.db.exec("CREATE TABLE session (id INTEGER PRIMARY KEY, account TEXT); INSERT INTO session VALUES (1, 'different')")
  provider.db.close()
  assert.equal(setup().error.code, 'session_changed')
  assert.deepEqual(ackTokens(), [])
  assert.equal(journal().pending[0].id, 'first')
})

test('shared receiver ignores peer acknowledgements and forwards full push requests', { timeout: 5000 }, async t => {
  const home = isolate(t)
  const engine = new Engine()
  const input = new PassThrough()
  const output = new PassThrough()
  engine.attach(input, output, () => {})
  engine.child = { kill: () => input.end() }
  engine.socket = join(home, 'peer.sock')
  t.after(() => { engine.close(); input.end() })
  await engine.share([me])
  const peer = createConnection(engine.socket)
  t.after(() => peer.destroy())
  const lines = createInterface({ input: peer })[Symbol.asyncIterator]()
  await once(peer, 'connect')
  const push = { method: 'push', kind: 'message', participants: [friend], sender: me,
    parts: [text('Go ahead')], reply_to: 'parent', reply_part: '0:0', subject: 'Picnic' }
  const forwarded = once(output, 'data')
  peer.write('{"id":1,"method":"ack","event":"change"}\n' + JSON.stringify({ id: 2, ...push }) + '\n')
  const { id, ...actual } = JSON.parse((await forwarded)[0])
  assert.deepEqual(actual, push)
  input.write(JSON.stringify({ id, result: { message: 'sent', confirmed: true } }) + '\n')
  assert.deepEqual(JSON.parse((await lines.next()).value), { id: 2, result: { message: 'sent', confirmed: true } })
})

test('deliver pushes an approved message and records its confirmation echo, acking only the confirmation', async t => {
  script(t, [])
  assert.ok(setup().connected)
  const provider = openProvider('live')
  t.after(() => { provider.engine.close(); provider.db.close() })
  await provider.connect()
  const item = provider.propose('send', { chat: friend, text: 'Confirm this', request_id: 'intake-send' })
  const accepted = await provider.decide(item, true)
  assert.equal(accepted.state, 'accepted')
  const shown = cli('message', accepted.result.message)
  assert.deepEqual([shown.text, shown.from], ['Confirm this', 'me'])
  const row = stored(accepted.result.message)
  assert.equal(row.sender, 'me')
  assert.equal(row.service, 'imessage')
  assert.deepEqual(requests().filter(r => r.method === 'push').map(({ uuid, ...push }) => push), [{
    method: 'push', kind: 'message', participants: [friend], sender: me, parts: [text('Confirm this')]
  }])
  assert.equal(requests().find(r => r.method === 'push').uuid, accepted.result.message)
  assert.deepEqual([ackTokens()[0], ackTokens().length], [journal().delivered.first, 2], 'the echo carries no token, its confirmation does')
})

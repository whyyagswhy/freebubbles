import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { PassThrough, Writable } from 'node:stream'
import test from 'node:test'
import { setImmediate as yieldTurn, setTimeout as sleep } from 'node:timers/promises'
import { append } from '../src/data.js'
import { runOnMessage, setOnMessage } from '../src/on-message.js'
import { OpenBubbles } from '../src/provider.js'
import { ConfirmedLog } from '../src/unread.js'
import { cli, isolate, liveFixture } from './support.js'

const me = 'mailto:me@example.invalid'
const ann = 'mailto:ann@example.invalid'
const bo = 'tel:+15550100001'
const cy = 'tel:+15550100002'
const at = n => new Date(Date.UTC(2026, 0, 2) + n * 1000).toISOString()
const text = (text, idx = 0) => ({ type: 'text', idx, text })
const frame = (event, id, n, data = {}) => ({ event, id, sender: ann, members: [ann], own: me, time: at(n), ack: `ack ${id} ${n}`, ...data })
const message = (id, n, data = {}) => frame('message', id, n, { service: 'imessage', parts: [text(`text of ${id}`)], ...data })
const messages = count => Array.from({ length: count }, (_, i) => message(`m${i}`, i))
const ids = rows => rows.map(({ id }) => id)
const stored = db => ids(db.prepare('SELECT id FROM messages ORDER BY seq').all())

async function until(ready, start = performance.now()) {
  while (!await ready()) {
    assert.ok(performance.now() - start < 30000, 'waited too long')
    await sleep(10)
  }
}

// A provider whose engine is only a pair of streams. Without `batch` it stores one by one.
function receiver(t, { batch = true, onAck = () => {} } = {}) {
  if (!process.emitWarning.mock) t.mock.method(process, 'emitWarning', () => {})
  const home = isolate()
  const provider = new OpenBubbles()
  provider.handles = [me]
  const { engine, db } = provider
  const acks = []
  const input = new PassThrough({ highWaterMark: 1 << 24 })
  const output = new Writable({ write(line, _, done) {
    const { method, event } = JSON.parse(line)
    if (method !== 'ack') return done()
    onAck(event, provider)
    acks.push(event)
    done()
  } })
  if (batch) engine.receiveBatch = events => provider.receiveBatch(events, engine)
  engine.attach(input, output, event => provider.receive(event, engine))
  t.after(() => { engine.close(); if (db.isOpen) db.close() })
  const push = events => input.write(events.map(event => JSON.stringify(event) + '\n').join(''))
  const settled = async () => {
    await yieldTurn()
    await engine.received
  }
  return { home, provider, engine, db, input, acks, push, settled }
}

function countCommits(t, db) {
  const { mock } = t.mock.method(db, 'exec')
  return () => mock.calls.filter(({ arguments: [sql], error }) => sql === 'COMMIT' && !error).length
}

function contents(db) {
  const tables = db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT GLOB 'message_*' ORDER BY name").all()
  return Object.fromEntries([...tables.map(({ name }) => [name, db.prepare(`SELECT * FROM ${name} ORDER BY 1, 2`).all()]),
    ['search', db.prepare('SELECT * FROM message_terms ORDER BY doc, term, offset').all()]])
}

test('messages that wait together share a commit, and each is acknowledged in order once it is on disk', async t => {
  let reader
  const early = []
  const { home, db, acks, push, settled } = receiver(t, { onAck: ack => {
    if (!reader.prepare('SELECT 1 FROM messages WHERE id=?').get(ack.split(' ')[1])) early.push(ack)
  } })
  reader = new DatabaseSync(join(home, 'openbubbles/store.sqlite'), { readOnly: true })
  t.after(() => reader.close())
  const commits = countCommits(t, db)
  const events = messages(321)
  push(events)
  await settled()
  assert.deepEqual(early, [])
  assert.deepEqual(acks, events.map(({ ack }) => ack))
  assert.deepEqual(stored(db), ids(events))
  assert.ok(commits() <= 30, `${commits()} commits`)
})

test('a single message is stored in the turn in which it arrives', async t => {
  const { db, acks, push } = receiver(t)
  for (const event of messages(3)) {
    push([event])
    await new Promise(resolve => process.nextTick(resolve))
    await yieldTurn()
    assert.equal(acks.at(-1), event.ack)
    assert.equal(stored(db).at(-1), event.id)
  }
})

test('others get a turn after each 32 messages of a long burst', async t => {
  const { db, push, settled } = receiver(t)
  let last = 0
  let most = 0
  const look = setInterval(() => {
    const { length } = stored(db)
    most = Math.max(most, length - last)
    last = length
  })
  t.after(() => clearInterval(look))
  push(messages(3000))
  await settled()
  assert.ok(most <= 320, `${most} messages in a row`)
})

test('events that cannot be stored are skipped alone, also in the middle of a burst', async t => {
  const events = messages(100)
  const bad = new Set([20, 21, 50, 99])
  events[20] = { ...events[20], sender: undefined }
  events[21] = frame('react', 'no target', 21, { reaction: 'heart', enable: true })
  events[50] = { ...events[50], id: 'refused' }
  events[99] = { ...events[99], parts: 'no list' }
  const { engine, db, acks, push, settled } = receiver(t)
  db.exec("CREATE TEMP TRIGGER refuse AFTER INSERT ON main.messages WHEN new.id='refused' BEGIN SELECT RAISE(ABORT, 'refused'); END")
  push(events)
  await settled()
  const good = events.filter((_, i) => !bad.has(i))
  assert.equal(engine.skipped, bad.size)
  assert.deepEqual(acks, good.map(({ ack }) => ack))
  assert.deepEqual(stored(db), ids(good))
})

test('a disk that fills up in the middle of a burst delays messages and loses none', { timeout: 30000 }, async t => {
  const { engine, db, acks, push, settled } = receiver(t)
  const events = messages(60)
  events[40].parts = [text('x'.repeat(400000))]
  const { page_count } = db.prepare('PRAGMA page_count').get()
  db.exec(`PRAGMA max_page_count=${page_count + 60}`)
  push(events)
  await until(() => engine.blocked)
  assert.deepEqual(stored(db), ids(events.slice(0, acks.length)))
  assert.ok(acks.length < 41)
  assert.equal(engine.problem, 'storage')
  db.exec('PRAGMA max_page_count=1000000')
  await settled()
  assert.equal(engine.skipped, 0)
  assert.equal(engine.problem, undefined)
  assert.deepEqual(acks, events.map(({ ack }) => ack))
  assert.deepEqual(stored(db), ids(events))
})

test('a burst waits for another writer without holding up the engine', { timeout: 20000 }, async t => {
  const { home, engine, db, acks, push, settled } = receiver(t)
  const events = messages(80)
  push([events[0]])
  await settled()
  const lock = new DatabaseSync(join(home, 'openbubbles/store.sqlite'))
  t.after(() => lock.close())
  lock.exec('BEGIN IMMEDIATE')
  push(events.slice(1))
  const start = performance.now()
  await sleep(250)
  assert.ok(performance.now() - start < 2000)
  assert.equal(acks.length, 1)
  lock.exec('COMMIT')
  await settled()
  assert.equal(engine.skipped, 0)
  assert.deepEqual(stored(db), ids(events))
})

test('a delivery warning waits until the queued messages are stored', { timeout: 5000 }, async t => {
  const { home, provider, engine, db, push, settled } = receiver(t)
  const id = '0A1B2C3D-0000-4000-8000-000000000001'
  const missing = '0A1B2C3D-0000-4000-8000-000000000002'
  const log = join(home, 'logs')
  mkdirSync(log)
  engine.confirmed = new ConfirmedLog(home)
  t.after(() => engine.confirmed.close())
  writeFileSync(join(log, 'java_rCURRENT.log'),
    [id, missing].map(id => `Certifying delivery for message ${id} notify false\n`).join(''))
  const ready = Promise.withResolvers(), release = Promise.withResolvers()
  const receive = engine.receiveBatch
  t.mock.method(engine, 'receiveBatch', async events => {
    ready.resolve()
    await release.promise
    return receive(events)
  })
  push([message(id, 1), message('next', 2)])
  await ready.promise
  provider.reportUnread(engine)
  const before = process.emitWarning.mock.callCount()
  release.resolve()
  await settled()
  provider.reportUnread(engine)
  provider.reportUnread(engine)
  assert.deepEqual(stored(db), [id, 'next'])
  assert.equal(before, 0)
  const calls = process.emitWarning.mock.calls
  assert.equal(calls.length, 1)
  assert.match(calls[0].arguments[0], /could not read a message/)
  assert.doesNotMatch(calls[0].arguments[0], /0A1B2C3D/)
})

// The frames of one send, as the engine writes them. The confirmation has an ack, the copy of the message has none.
const sent = (id, uuid) => [{ event: 'send_confirm', uuid, ok: true, ack: `ack ${uuid}` }, message(uuid, 0, { sender: 'me', ack: undefined }), { id, result: { message: uuid } }]

test('a send is answered after the messages before it are stored, and what came before the end of the engine is kept', async t => {
  const { engine, db, input, acks, push } = receiver(t)
  const events = messages(80)
  const send = engine.call('push', { uuid: 'mine' }).then(() => stored(db))
  push([...events, ...sent(1, 'mine'), { event: 'send_confirm', uuid: 'mine', ok: true, ack: 'ack again' }])
  input.end()
  assert.deepEqual(await send, [...ids(events), 'mine'])
  await engine.closed.promise
  assert.deepEqual(acks, [...events.map(({ ack }) => ack), 'ack mine', 'ack again'])
})

test('a send whose message did not fit in the queue is not confirmed to the engine', async t => {
  const { home, engine, db, acks, push } = receiver(t)
  const lock = new DatabaseSync(join(home, 'openbubbles/store.sqlite'))
  t.after(() => lock.close())
  lock.exec('BEGIN IMMEDIATE')
  const send = engine.call('push', { uuid: 'mine' })
  const events = messages(80)
  push(events)
  await yieldTurn()
  engine.messages.overflow = true
  push(sent(1, 'mine'))
  await yieldTurn()
  lock.exec('COMMIT')
  await assert.rejects(send, { code: 'engine_closed' })
  assert.deepEqual(stored(db), ids(events))
  assert.ok(!acks.includes('ack mine'))
})

// A connected provider whose engine leaves the answer of each send to the test.
async function sender(t) {
  liveFixture(t)
  const provider = new OpenBubbles()
  t.after(() => { provider.engine.close(); provider.db.close() })
  await provider.connect()
  const { engine } = provider
  const { write } = engine.output
  let asked
  t.mock.method(engine.output, 'write', line => {
    const request = JSON.parse(line)
    return request.method === 'push' ? asked.resolve(request) : write.call(engine.output, line)
  })
  const receive = events => engine.child.stdio[3].push(Buffer.from(events.map(event => JSON.stringify(event) + '\n').join('')))
  receive([message('hello', 0)])
  await until(() => stored(provider.db).includes('hello'))
  const decide = async (kind, input, answer) => {
    asked = Promise.withResolvers()
    const request_id = crypto.randomUUID()
    const deciding = provider.decide(provider.propose(kind, { chat: ann, request_id, ...input }), true)
    receive(answer(await asked.promise))
    return deciding
  }
  return { provider, engine, db: provider.db, decide }
}

test('a confirmation that arrives together with the failure of its send counts', { timeout: 20000 }, async t => {
  const { provider, db, decide } = await sender(t)
  for (const before of [[], messages(1), messages(20)]) {
    let uuid
    const { state } = await decide('send', { text: 'mine' }, request => {
      ({ uuid } = request)
      return [...before, { id: request.id, error: 'unconfirmed' }, sent(1, uuid)[0]]
    })
    assert.equal(state, 'accepted')
    assert.ok(stored(db).includes(uuid))
  }
  assert.equal(provider.engine.skipped, 0)
})

test('a refused send stays refused when the engine ends while the store is busy', { timeout: 20000 }, async t => {
  const { provider, engine, decide } = await sender(t)
  const lock = new DatabaseSync(provider.db.location())
  t.after(() => lock.close())
  const deciding = decide('send', { text: 'mine' }, ({ id }) => {
    lock.exec('BEGIN IMMEDIATE')
    return [message('before', 1), { id, error: 'upload_failed' }, { error: 'signed_out' }]
  })
  assert.equal((await engine.closed.promise).code, 'signed_out')
  lock.exec('COMMIT')
  await assert.rejects(deciding, { code: 'upload_failed' })
  assert.equal(provider.db.prepare('SELECT state FROM proposals').get().state, 'failed')
})

test('what a send does with its answer comes before the events after it', { timeout: 20000 }, async t => {
  const { engine, db, decide } = await sender(t)
  for (const before of [[], messages(1), messages(40)]) {
    const { state } = await decide('read', { target: 'hello' }, ({ id }) =>
      [...before, { id, result: { message: 'hello', sent: true } }, frame('mark_unread', 'hello', 9)])
    assert.equal(state, 'accepted')
    await engine.received
    assert.equal(db.prepare('SELECT read FROM messages WHERE id=?').get('hello').read, null)
  }
})

test('an engine that reports a failure after messages closes with that reason and loses none of them', async t => {
  const { engine, db, push } = receiver(t)
  const events = messages(300)
  push([...events, { error: 'signed_out' }])
  assert.equal((await engine.closed.promise).code, 'signed_out')
  assert.deepEqual(stored(db), ids(events))
})

test('receipts that come before their message are not stored together with it', async t => {
  const early = [frame('delivered', 'sent', 1), { event: 'send_confirm', uuid: 'sent', ok: true, ack: 'ack sent' },
    frame('read', 'late', 2), message('late', 3), message('known', 4), frame('read', 'known', 5)]
  for (const [events, together] of [[early.slice(0, 2), false], [early.slice(2, 4), false], [early.slice(4), true]]) {
    const { provider, engine, db } = receiver(t)
    prepare(provider)
    assert.equal(await provider.receiveBatch(events, engine).catch(() => false), together)
    assert.equal(stored(db).length, together ? 3 : 2)
  }
})

function random(seed) {
  return () => {
    seed = seed * 48271 % 2147483647
    return seed / 2147483647
  }
}

// Every kind of event for a few chats, in any order: an edit can come before its message, and some events come twice.
function anyOrder(next, bad) {
  const pick = list => list[Math.floor(next() * list.length)]
  const chats = [{ members: [ann] }, { members: [bo], service: 'sms', sms: { is_phone: false, using_number: null, from_handle: null } },
    { members: [ann, bo], isGroup: true, conversation: 'TEAM' }, { members: [ann, bo], isGroup: true, conversation: 'team', title: 'Team' },
    { members: [ann, cy], isGroup: true }]
  const texts = Array.from({ length: 24 }, (_, i) => {
    const chat = pick(chats)
    return { service: 'imessage', sender: pick([...chat.members, 'me']), parts: [text(`words ${i}`), text(` and ${pick(['more', 'less'])}`, 1)],
      ...(next() < 0.2 && { reply_to: 'm1' }), ...chat, id: ['imported', 'loose', 'waiting'][i] ?? `m${i}` }
  })
  const changes = Array.from({ length: 50 }, (_, i) => {
    const { id: target, service, sms, parts, reply_to, ...chat } = pick(texts)
    const id = `e${i}`
    return pick([
      { event: 'edit', id, ...chat, target, part: 0, parts: [text(`edited ${i}`)] },
      { event: 'unsend', id, ...chat, target, part: pick([0, 1]) },
      { event: 'react', id, ...chat, target, part: 0, reaction: pick(['heart', 'laugh']), enable: next() < 0.7 },
      { event: pick(['read', 'delivered', 'message_read_on_device', 'mark_unread']), ...chat, id: target },
      { event: 'rename_message', id, ...chat, members: [ann, bo], isGroup: true, conversation: 'TEAM', name: pick(['One', 'Two', null]) },
      { event: 'change_participants', id, ...chat, members: [ann, bo], isGroup: true, conversation: 'TEAM', participants: pick([[ann, me], [ann, bo, cy, me]]), group_version: i },
      { event: 'enable_sms_activation', id, ...chat, sender: 'me', enabled: next() < 0.5 },
      { event: 'sms_confirm_sent', id, ...chat, sender: me, target, ok: next() < 0.5 },
      { event: 'something_new', id, ...chat, detail: i },
      ...(bad ? [{ event: 'react', id, ...chat, reaction: 'heart', enable: true }] : [])
    ])
  })
  const confirms = ['sent', 'sent by sms', 'unknown'].map(uuid => ({ event: 'send_confirm', uuid, ok: next() < 0.8 }))
  const all = [...texts.map(item => ({ event: 'message', ...item })), ...changes, ...confirms]
  for (const again of all.filter(() => next() < 0.1)) all.push(again)
  return all.map(event => [next(), event]).sort(([a], [b]) => a - b).map(([, event], i) =>
    ({ own: me, time: at(Math.floor(next() * 500)), ...event, ack: next() < 0.95 || event.event === 'send_confirm' ? `ack ${i}` : undefined }))
}

// Copies from iCloud that come live now, some of them in a chat that iCloud did not name, and sends that nobody confirmed yet.
function prepare({ db }) {
  append(db, { chats: [{ id: ann, title: ann, members: [ann] }, { id: 'history:old', title: '', members: [] }], messages: [
    { id: 'imported', chat: ann, sender: ann, time: at(0), text: 'from iCloud', content: { imported: true } },
    { id: 'loose', chat: 'history:old', sender: ann, time: at(0), text: 'from iCloud', content: { imported: true } }] })
  db.exec(`INSERT INTO events (id, kind, chat, sender, time, data) VALUES ('e0', 'edit', 'history:old', '${ann}', '${at(0)}', '{}');
    INSERT INTO import_loose VALUES ('loose', 'old', NULL), ('e0', 'old', NULL)`)
  const put = db.prepare("INSERT INTO proposals VALUES (?, ?, ?, 'sending', ?)")
  const send = (service, chat) => JSON.stringify({ kind: 'send', chat, text: 'mine', sender: me, service, destination: { id: chat, title: chat, members: [chat] } })
  put.run('one', send(undefined, ann), Date.parse(at(900)), JSON.stringify({ message: 'sent' }))
  put.run('two', send('sms', bo), Date.parse(at(900)), JSON.stringify({ message: 'sent by sms' }))
}

test('a burst in any order gives the same store as one event at a time', { timeout: 60000 }, async t => {
  let together = 0
  for (let seed = 1; seed <= 40; seed++) {
    const events = anyOrder(random(seed), seed % 5 === 0)
    const results = []
    for (const batch of [false, true]) {
      const { provider, engine, db, acks, push, settled } = receiver(t, { batch })
      prepare(provider)
      const { mock } = t.mock.method(provider, 'receiveBatch')
      push(events)
      await settled()
      for (const { result } of mock.calls) if (await result.catch(() => false)) together++
      results.push({ acks, skipped: engine.skipped, ...contents(db) })
      engine.close()
      db.close()
    }
    assert.deepEqual(results[1], results[0], `seed ${seed}`)
  }
  assert.ok(together > 30, `${together} batches`)
})

test('a burst reaches those who wait and the on-message command once and in order', { timeout: 30000 }, async t => {
  const home = liveFixture(t)
  const open = () => {
    const provider = new OpenBubbles()
    t.after(() => { provider.engine.close(); provider.db.close() })
    return provider
  }
  const owner = open()
  await owner.connect()
  await owner.engine.share(owner.handles)
  const reader = open()
  await reader.connect()
  const log = join(home, 'runs')
  setOnMessage(reader.db, ['sh', '-c', 'cat >> "$0"', log])
  runOnMessage(owner, { retryDelay: 10 }).catch(() => {})
  const commits = countCommits(t, owner.db)
  let seen = 0
  const { notifyChange } = owner.engine
  t.mock.method(owner.engine, 'notifyChange', function () {
    seen = stored(owner.db).length
    notifyChange.call(this)
  })
  const events = messages(250)
  let { cursor } = reader.status()
  const waiting = reader.waitForMessages({ after: cursor, timeout: 10000 })
  owner.engine.child.stdio[3].push(Buffer.from(events.map(event => JSON.stringify(event) + '\n').join('')))
  const got = []
  while (got.length < events.length) {
    const page = got.length ? await reader.waitForMessages({ after: cursor, timeout: 10000 }) : await waiting
    assert.ok(page.messages.length)
    got.push(...ids(page.messages))
    cursor = page.cursor
  }
  assert.deepEqual(got, ids(events))
  assert.equal(seen, stored(owner.db).length, 'nobody was told about the last messages')
  assert.ok(commits() < 30, `${commits()} commits`)
  const runs = () => existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(Boolean).flatMap(line => ids(JSON.parse(line).messages)) : []
  await until(() => runs().length >= events.length)
  assert.deepEqual(runs(), ids(events))
})

test('a receiver that is killed at any point, also between commit and acknowledgement, loses and doubles nothing', { timeout: 120000 }, async t => {
  const home = liveFixture(t)
  const journal = join(home, 'journal.json')
  const events = messages(200).map(({ ack, ...event }) => event)
  // A receipt for a message that is not there yet has no effect, also if a crash brings both again.
  const frames = events.flatMap((event, i) => i % 80 !== 3 ? [event] : [{ ...event, event: 'message_read_on_device' }, event])
  process.env.FAKE_EVENTS = join(home, 'events.json')
  writeFileSync(process.env.FAKE_EVENTS, '[]')
  assert.ok(cli('setup', '--no-contacts', '--no-history').connected)
  process.env.FAKE_JOURNAL = journal
  writeFileSync(process.env.FAKE_EVENTS, JSON.stringify(frames))
  const killer = join(home, 'killer.mjs')
  writeFileSync(killer, `import { Engine } from '${new URL('../src/engine.js', import.meta.url)}'
const { ack } = Engine.prototype
let left = Number(process.env.KILL_BEFORE_ACK)
Engine.prototype.ack = function (token) {
  if (!left--) process.kill(process.pid, 'SIGKILL')
  ack.call(this, token)
}`)
  const db = new DatabaseSync(join(home, 'openbubbles/store.sqlite'))
  t.after(() => db.close())
  const running = () => spawnSync('pgrep', ['-f', `DaemonKt .*${basename(home)}`]).status === 0
  const next = random(7)
  let ahead = 0
  for (let round = 0; ; round++) {
    const child = spawn('bin/freebubbles', ['--mode', 'live', 'wait', '--follow', '--json'], { stdio: 'ignore',
      env: { ...process.env, NODE_OPTIONS: `--import=${killer}`, KILL_BEFORE_ACK: round < 10 ? [0, 1, 2][round] ?? Math.floor(next() * 40) : -1 } })
    const ended = new Promise(resolve => child.on('exit', resolve))
    const done = () => existsSync(journal) && JSON.parse(readFileSync(journal, 'utf8')).pending.length === 0
    if (round >= 10) {
      await until(done)
      child.kill('SIGKILL')
    }
    await ended
    await until(() => !running())
    const { acked, delivered, pending } = JSON.parse(readFileSync(journal, 'utf8'))
    const store = new Set(stored(db))
    const known = frames.map((frame, i) => [frame.id, delivered[`script-${i}`], frame.event]).filter(([, , kind]) => kind === 'message')
    assert.deepEqual(known.filter(([id, ack]) => acked.includes(ack) && !store.has(id)), [], 'acknowledged, but not stored')
    ahead = Math.max(ahead, known.filter(([id, ack]) => !acked.includes(ack) && store.has(id)).length)
    if (round >= 10) {
      assert.equal(pending.length, 0)
      break
    }
  }
  assert.ok(ahead > 1 && ahead <= 32, `${ahead} stored, but not acknowledged`)
  assert.deepEqual(stored(db).filter(id => id !== 'first'), ids(events))
  assert.equal(db.prepare('SELECT count(*) n FROM messages WHERE read IS NOT NULL').get().n, 0)
})

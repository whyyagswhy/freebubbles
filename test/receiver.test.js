import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { lstatSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import { setImmediate as yieldTurn, setTimeout as sleep } from 'node:timers/promises'
import { Engine } from '../src/engine.js'
import { OpenBubbles } from '../src/provider.js'
import { liveFixture } from './support.js'

function live(t) {
  const provider = new OpenBubbles()
  t.after(() => { provider.engine.close(); provider.db.close() })
  return provider
}

function message(id, sender = 'peer') {
  const frame = { event: 'message', id, sender, members: ['peer'], time: new Date().toISOString(),
    service: 'imessage', parts: [{ type: 'text', idx: 0, text: '' }] }
  return JSON.stringify(frame) + '\n'
}

function emit(owner, id, sender) {
  owner.engine.child.stdout.push(Buffer.from(message(id, sender)))
}

test('a bad event and a duplicate do not disconnect or wake a follower', { timeout: 10000 }, async t => {
  liveFixture(t)
  const owner = live(t)
  await owner.connect()
  await owner.engine.share(owner.handles)
  const cursor = owner.status().cursor
  let changes = 0
  owner.engine.nextChange().then(() => changes++)
  emit(owner, 'invalid', '')
  emit(owner, 'first')
  await owner.engine.call('handles')
  await owner.engine.received
  assert.equal(changes, 0)
  emit(owner, 'next')
  await owner.engine.call('handles')
  await owner.engine.received
  assert.equal(changes, 1)
  assert.equal(owner.status().skipped_events, 1)
  const observer = live(t)
  await observer.connect()
  assert.equal(observer.status().skipped_events, 1)
  assert.deepEqual(owner.messages({ after: cursor, limit: 10 }).messages.map(m => m.id), ['next'])
})

test('a writer outlasting the busy timeout keeps ordered events and the shared receiver', { timeout: 20000 }, async t => {
  const home = liveFixture(t)
  const owner = live(t)
  await owner.connect()
  await owner.engine.share(owner.handles)
  const peer = live(t)
  await peer.connect()
  const cursor = owner.status().cursor
  const lock = new DatabaseSync(join(home, 'openbubbles/store.sqlite'))
  t.after(() => lock.close())
  lock.exec('BEGIN IMMEDIATE')
  let notified = false
  const changed = peer.engine.nextChange().then(() => { notified = true })
  emit(owner, 'a')
  const ready = Promise.all([peer.engine.call('status'), owner.engine.call('handles')])
  const responsive = await Promise.race([
    ready.then(([s, result]) => s.connected && result.handles.length > 0, () => false),
    sleep(2000, false, { ref: false })
  ])
  assert.equal(responsive, true)
  emit(owner, 'a')
  emit(owner, 'b')
  await sleep(5200)
  const early = notified
  lock.exec('COMMIT')
  assert.equal(early, false)
  await changed
  await owner.engine.received
  assert.deepEqual(peer.messages({ after: cursor, limit: 10 }).messages.map(m => m.id), ['a', 'b'])
  assert.equal(peer.status().connected, true)
})

test('history publication keeps the owner responsive and commits incoming messages once', { timeout: 12000 }, async t => {
  const home = liveFixture(t)
  const owner = live(t)
  await owner.connect()
  const lock = new DatabaseSync(join(home, 'openbubbles/store.sqlite'))
  t.after(() => lock.close())
  const call = owner.engine.call.bind(owner.engine)
  let release
  owner.engine.call = async (method, args) => {
    const page = await call(method, args)
    if (method === 'history-messages' && !page.next) {
      lock.exec('BEGIN IMMEDIATE')
      release = sleep(100).then(() => {
        lock.exec('COMMIT')
        emit(owner, 'concurrent')
      })
    }
    return page
  }
  try {
    assert.equal((await owner.syncHistory()).imported_messages, 2)
  } finally {
    await release
  }
  await owner.engine.call('handles')
  await owner.engine.received
  assert.equal(owner.status().messages, 4)
})

test('a long multibyte store path still shares one private engine', async t => {
  const home = liveFixture(t)
  process.env.FREEBUBBLES_HOME = join(home, 'ü'.repeat(90))
  const runtime = join(home, 'run')
  mkdirSync(runtime, { mode: 0o700 })
  const terminal = join(home, 'tty')
  mkdirSync(terminal, { mode: 0o700 })
  const previous = process.env.XDG_RUNTIME_DIR
  t.after(() => {
    if (previous === undefined) delete process.env.XDG_RUNTIME_DIR
    else process.env.XDG_RUNTIME_DIR = previous
  })
  process.env.XDG_RUNTIME_DIR = runtime
  const owner = live(t)
  await owner.connect()
  await owner.engine.share(owner.handles)
  process.env.XDG_RUNTIME_DIR = terminal
  const peer = live(t)
  await peer.connect()
  assert.equal(peer.engine.socket, owner.engine.socket)
  assert.ok(!peer.engine.child)
  assert.equal(peer.status().connected, true)
  assert.ok(Buffer.byteLength(owner.engine.socket) < 104)
  const dir = lstatSync(dirname(owner.engine.socket))
  assert.ok(dir.isDirectory())
  assert.equal(dir.uid, process.getuid())
  assert.equal(dir.mode & 0o077, 0)
})

test('control replies pass a full queue and sends wait only for preceding messages', async () => {
  const engine = new Engine()
  const input = new PassThrough()
  const output = new PassThrough()
  const held = Promise.withResolvers()
  const later = Promise.withResolvers()
  const ids = Array.from({ length: 320 }, (_, i) => String(i))
  const saved = []
  engine.attach(input, output, async frame => {
    await (frame.id === 'later' ? later.promise : held.promise)
    saved.push(frame.id)
  })
  const control = engine.call('handles')
  const { id } = JSON.parse(output.read())
  input.write(ids.map(id => message(id)).join('') + JSON.stringify({ id, result: true }) + '\n')
  const responsive = await Promise.race([control, sleep(1000, false, { ref: false })])
  if (!responsive) held.resolve()
  await control
  assert.equal(responsive, true)
  assert.deepEqual(saved, [])
  const send = engine.call('push')
  const reply = { id: JSON.parse(output.read()).id, result: true }
  input.write(JSON.stringify(reply) + '\n' + message('later'))
  await yieldTurn()
  held.resolve()
  await yieldTurn()
  const replaying = saved.length > 0 && saved.length < ids.length
  const sent = await Promise.race([send, sleep(1000, false, { ref: false })])
  const before = saved.slice()
  later.resolve()
  await engine.received
  input.end()
  assert.equal(sent, true)
  assert.ok(replaying)
  assert.deepEqual(before, ids)
  assert.deepEqual(saved, [...ids, 'later'])
  assert.equal(engine.skipped, 0)
})

test('startup messages stay pending until the store accepts the account', async t => {
  const home = liveFixture(t)
  const owner = live(t)
  const input = new PassThrough()
  const output = new PassThrough()
  owner.engine.start = async (_, receive) => { owner.engine.attach(input, output, receive) }
  const lock = new DatabaseSync(join(home, 'openbubbles/store.sqlite'))
  t.after(() => lock.close())
  lock.exec('BEGIN IMMEDIATE')
  const request = once(output, 'data')
  const connected = owner.connect()
  const { id } = JSON.parse((await request)[0])
  const ids = Array.from({ length: 260 }, (_, i) => String(i))
  const status = { id, result: { connected: true, handles: ['one'] } }
  input.write(ids.map(id => message(id)).join('') + JSON.stringify(status) + '\n')
  await yieldTurn()
  let drained = false
  owner.engine.received.then(() => { drained = true })
  await yieldTurn()
  const early = drained
  assert.equal(owner.status().messages, 0)
  lock.exec('COMMIT')
  await connected
  assert.equal(early, false)
  assert.equal(drained, true)
  assert.deepEqual(owner.messages({ after: 0, limit: ids.length }).messages.map(m => m.id), ids)
  input.end()
})

test('an unrelated account cannot publish its startup messages', async t => {
  liveFixture(t)
  const owner = live(t)
  owner.db.exec("CREATE TABLE session (id INTEGER PRIMARY KEY, account TEXT); INSERT INTO session VALUES (1, 'other')")
  await assert.rejects(owner.connect(), { code: 'session_changed' })
  await owner.engine.received
  assert.equal(owner.status().messages, 0)
})

test('closing the engine cancels busy account binding before the writer releases', async t => {
  const home = liveFixture(t)
  const owner = live(t)
  const lock = new DatabaseSync(join(home, 'openbubbles/store.sqlite'))
  t.after(() => lock.close())
  lock.exec('BEGIN IMMEDIATE')
  owner.engine.start = async () => {}
  owner.engine.call = async () => ({ connected: true, handles: ['one'] })
  const outcome = owner.connect().then(() => 'connected', e => e.code)
  await yieldTurn()
  owner.engine.close()
  const result = await Promise.race([outcome, sleep(1000, 'still waiting', { ref: false })])
  lock.exec('COMMIT')
  await outcome
  assert.equal(result, 'engine_closed')
  assert.equal(owner.account, undefined)
})

test('closing the engine cancels a blocked write without recording it later', async t => {
  const home = liveFixture(t)
  const owner = live(t)
  await owner.connect()
  const lock = new DatabaseSync(join(home, 'openbubbles/store.sqlite'))
  t.after(() => lock.close())
  lock.exec('BEGIN IMMEDIATE')
  emit(owner, 'blocked')
  await owner.engine.call('handles')
  owner.engine.close()
  const stopped = await Promise.race([owner.engine.received.then(() => true), sleep(1000, false, { ref: false })])
  lock.exec('COMMIT')
  await owner.engine.received
  assert.equal(stopped, true)
  assert.equal(owner.messages({ after: 0, limit: 10 }).messages.length, 1)
})

test('a send waiting on storage times out as uncertain without disconnecting the receiver', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const engine = new Engine()
  const input = new PassThrough()
  const output = new PassThrough()
  const saved = Promise.withResolvers()
  engine.attach(input, output, () => saved.promise)
  const send = engine.call('push')
  const { id } = JSON.parse(output.read())
  input.write('{"event":"message"}\n' + JSON.stringify({ id, result: { confirmed: true } }) + '\n')
  await yieldTurn()
  t.mock.timers.tick(60001)
  saved.resolve()
  await assert.rejects(send, { code: 'unconfirmed' })
  assert.equal(engine.failure, undefined)
  input.end()
})

test('overlapping aliases retain history but an unrelated session cannot enter the store', async t => {
  liveFixture(t)
  const legacy = live(t)
  legacy.db.exec('CREATE TABLE session (id INTEGER PRIMARY KEY, account TEXT)')
  const hash = createHash('sha256').update(JSON.stringify(['one'])).digest('hex')
  legacy.db.prepare('INSERT INTO session VALUES (1,?)').run(hash)
  async function connect(handles) {
    const p = live(t)
    p.engine.start = async () => {}
    p.engine.call = async () => ({ connected: true, handles })
    await p.connect()
    return p
  }
  await assert.rejects(connect(['other']), { code: 'session_changed' })
  const first = await connect(['one'])
  first.record({ id: 'initial', members: ['peer'], sender: 'peer', time: new Date().toISOString(), text: '' })
  assert.equal((await connect(['one', 'two'])).status().messages, 1)
  assert.equal((await connect(['two'])).status().messages, 1)
  await assert.rejects(connect(['one']), { code: 'session_changed' })
  await assert.rejects(connect(['other']), { code: 'session_changed' })
  assert.equal((await connect(['two'])).status().messages, 1)
})

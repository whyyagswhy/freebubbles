import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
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

function emit(owner, id, sender = 'peer') {
  const frame = { event: 'message', id, sender, members: ['peer'], time: new Date().toISOString(), text: '' }
  owner.engine.child.stdout.push(Buffer.from(JSON.stringify(frame) + '\n'))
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
  process.env.XDG_RUNTIME_DIR = runtime
  t.after(() => delete process.env.XDG_RUNTIME_DIR)
  const owner = live(t)
  await owner.connect()
  await owner.engine.share(owner.handles)
  const peer = live(t)
  await peer.connect()
  assert.equal(peer.engine.child, undefined)
  assert.equal(peer.status().connected, true)
  assert.ok(Buffer.byteLength(owner.engine.socket) < 104)
  assert.ok(owner.engine.socket.startsWith(runtime + '/'))
})

test('a send waiting on storage times out as uncertain without disconnecting the receiver', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const engine = new Engine()
  const input = new PassThrough()
  const output = new PassThrough()
  const saved = Promise.withResolvers()
  engine.attach(input, output, () => saved.promise)
  const send = engine.call('send')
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

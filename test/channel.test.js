import assert from 'node:assert/strict'
import { once } from 'node:events'
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createConnection } from 'node:net'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { Engine } from '../src/engine.js'
import { openProvider } from '../src/provider.js'
import { cli, liveFixture, stored } from './support.js'

const friend = 'mailto:friend@example.invalid'
const strayText = /(?:ab|c0|d1){20}|forged|half a line/

function open(t) {
  const provider = openProvider('live')
  t.after(() => { provider.engine.close(); provider.db.close() })
  return provider
}

function storeHasStray(home) {
  return readdirSync(join(home, 'openbubbles'), { recursive: true, withFileTypes: true }).filter(file => file.isFile())
    .some(file => strayText.test(readFileSync(join(file.parentPath, file.name), 'latin1')))
}

function setUp(t) {
  const home = liveFixture(t)
  process.env.FAKE_REQUESTS = join(home, 'requests.ndjson')
  assert.ok(cli('setup', '--no-contacts', '--no-history').connected)
  return home
}

const asked = method => existsSync(process.env.FAKE_REQUESTS)
  ? readFileSync(process.env.FAKE_REQUESTS, 'utf8').trim().split('\n').map(line => JSON.parse(line)).filter(request => request.method === method) : []

test('native output around and inside replies does not disturb a download, and is stored nowhere', { timeout: 30000 }, async t => {
  const home = setUp(t)
  process.env.FAKE_FULL = '1'
  process.env.FAKE_STRAY = 'status,history-messages,history-download'
  const provider = open(t)
  await provider.connect()
  const { pid } = provider.engine.child
  const imported = await provider.syncHistory({ attachments: true })
  assert.deepEqual([imported.downloaded_attachments, imported.failed_attachments], [2, 0])
  const saved = await provider.saveAttachment({ chat: 'group:team', target: 'photo', part: 0, out: 'photo.jpeg' })
  assert.equal(readFileSync(saved.path, 'utf8'), 'bytes')
  assert.equal(provider.engine.failure, undefined)
  assert.equal(provider.engine.child.pid, pid)
  assert.equal(storeHasStray(home), false)
})

test('native output during a send neither fails it, confirms it nor adds a message', { timeout: 30000 }, async t => {
  const home = setUp(t)
  process.env.FAKE_STRAY = 'push'
  const provider = open(t)
  await provider.connect()
  const send = request_id => provider.decide(provider.propose('send', { request_id, chat: friend, text: request_id }), true)
  const sent = await send('goes out')
  assert.equal(sent.state, 'accepted')
  assert.equal(stored(sent.result.message).text, 'goes out')
  process.env.FAKE_FAILURE = 'send_failed'
  provider.engine.close()
  await provider.online()
  await assert.rejects(send('is refused'), { code: 'send_failed' })
  assert.equal(provider.proposal('is refused').state, 'unknown')
  provider.engine.close()
  process.env.FAKE_FAILURE = 'dies_mid_send'
  await provider.online()
  await assert.rejects(send('breaks off'), { code: 'engine_closed' })
  assert.equal(provider.proposal('breaks off').state, 'unknown')
  assert.equal(asked('push').length, 3)
  assert.equal(storeHasStray(home), false)
})

test('a confirmed send counts as sent when the engine ends before the store has saved it', { timeout: 30000 }, async t => {
  const home = setUp(t)
  process.env.FAKE_FAILURE = 'dies_after_send'
  for (const helper of ['', '1']) {
    process.env.FAKE_HELPER = helper
    const provider = open(t)
    await provider.connect()
    await provider.engine.share(provider.handles)
    const peer = new Engine()
    t.after(() => peer.close())
    await peer.start(join(home, '.freebubbles/state'), () => {})
    const other = new DatabaseSync(provider.db.location())
    const { receive } = provider
    provider.receive = function (event, engine) {
      if (event.sender === 'me') {
        other.exec('BEGIN IMMEDIATE')
        setTimeout(() => other.close(), 1600)
      }
      return receive.call(this, event, engine)
    }
    const uuid = crypto.randomUUID()
    const sent = await peer.call('push', { kind: 'message', uuid, participants: [friend], parts: [{ type: 'text', idx: 0, text: 'hello' }] })
    assert.deepEqual(sent, { message: uuid, confirmed: true })
    assert.equal(stored(uuid).text, 'hello')
  }
  const provider = open(t)
  await provider.connect()
  const sent = await provider.decide(provider.propose('send', { request_id: 'last words', chat: friend, text: 'hello' }), true)
  assert.equal(sent.state, 'accepted')
})

test('a waiting download gets an answer when the engine dies, here, in another process and when a helper of the engine lives on', { timeout: 30000 }, async t => {
  const home = setUp(t)
  process.env.FAKE_DEADLY = 'record-1'
  for (const helper of ['', '1']) {
    process.env.FAKE_HELPER = helper
    for (const shared of [false, true]) {
      const owner = open(t)
      await owner.connect()
      await owner.engine.share(owner.handles)
      const raw = createConnection(owner.engine.socket)
      await once(raw, 'connect')
      const ended = once(raw.resume(), 'close')
      const peer = new Engine()
      t.after(() => peer.close())
      await peer.start(join(home, '.freebubbles/state'), () => {})
      const start = performance.now()
      const waiting = (shared ? peer : owner.engine).call('history-download', { files: { 'record-1': join(home, 'file') } })
      await assert.rejects(waiting, { code: 'engine_closed' })
      await ended
      await assert.rejects(peer.call('history-download', { files: { 'record-2': join(home, 'file') } }), { code: 'engine_closed' })
      assert.ok(performance.now() - start < 5000)
    }
  }
})

test('one file that fails or kills the engine does not keep the other files from an import', { timeout: 40000 }, async t => {
  const home = setUp(t)
  process.env.FAKE_FULL = '1'
  process.env.FAKE_DEADLY = 'record-1'
  const provider = open(t)
  await provider.connect()
  const first = await provider.syncHistory({ attachments: true })
  assert.deepEqual([first.downloaded_attachments, first.failed_attachments], [1, 1])
  assert.equal(readdirSync(join(home, 'openbubbles/attachments')).length, 1)
  assert.equal(provider.status().connected, true)
  provider.db.exec("UPDATE attachments SET state='remote', path=NULL")
  process.env.FAKE_REQUESTS = join(home, 'second.ndjson')
  provider.engine.close()
  await provider.online()
  provider.online = async () => { throw provider.engine.failure }
  await assert.rejects(provider.syncHistory({ attachments: true }), { code: 'engine_closed' })
  delete provider.online
  await provider.online()
  const again = await provider.syncHistory({ attachments: true })
  assert.equal(again.downloaded_attachments, 1)
  assert.deepEqual(asked('history-download').map(({ files }) => Object.keys(files)[0]), ['record-1', 'record-2', 'record-1'])
})

test('a file that several messages share is asked for once, and a helper of a dead engine does not keep the command open', { timeout: 40000 }, async t => {
  const home = setUp(t)
  process.env.FAKE_ICLOUD = join(home, 'cloud.json')
  process.env.FAKE_DEADLY = 'bad'
  process.env.FAKE_HELPER = '1'
  writeFileSync(process.env.FAKE_ICLOUD, JSON.stringify({
    chats: [{ id: friend, keys: ['direct'], members: [friend] }],
    messages: ['bad', 'bad', 'good', 'good'].map((file, i) => ({ id: `m${i}`, chat: 'direct', sender: friend, time: `2025-02-01T00:00:0${i}Z`, files: [file] })),
    files: ['bad', 'good'].map(id => ({ id, record: id }))
  }))
  const imported = cli('history', 'import', '--attachments')
  assert.deepEqual([imported.downloaded_attachments, imported.failed_attachments], [2, 2])
  assert.deepEqual(asked('history-download').map(({ files }) => Object.keys(files)[0]), ['bad', 'good'])

  const provider = open(t)
  await provider.connect()
  provider.db.exec("UPDATE attachments SET state='remote', path=NULL")
  provider.online = async () => { throw provider.engine.failure }
  await assert.rejects(provider.syncHistory({ attachments: true }), { code: 'engine_closed' })
  assert.deepEqual(provider.db.prepare("SELECT count(*) n FROM attachments WHERE state='failed'").get().n, 2)
})

test('an import in another process goes on after the receiver has replaced its engine', { timeout: 40000 }, async t => {
  setUp(t)
  process.env.FAKE_FULL = '1'
  process.env.FAKE_DEADLY = 'record-1'
  const receiver = open(t)
  t.after(() => { receiver.ended = true; receiver.lock?.close() })
  receiver.stayOnline({ owner: true })
  while (!receiver.engine.server?.listening) await sleep(25)
  const provider = open(t)
  await provider.connect()
  const imported = await provider.syncHistory({ attachments: true })
  assert.deepEqual([imported.downloaded_attachments, imported.failed_attachments], [1, 1])
  assert.equal(provider.engine.child, undefined)
})

test('an import stops when the engine dies on one file after the other', { timeout: 40000 }, async t => {
  setUp(t)
  process.env.FAKE_FULL = '1'
  const provider = open(t)
  await provider.connect()
  const { call } = Engine.prototype
  t.after(() => { Engine.prototype.call = call })
  let deaths = 0
  Engine.prototype.call = function (method, params) {
    if (method === 'history-download' && ++deaths) this.child.kill('SIGKILL')
    return call.call(this, method, params)
  }
  await assert.rejects(provider.syncHistory({ attachments: true }), { code: 'engine_closed' })
  assert.equal(deaths, 2)
})

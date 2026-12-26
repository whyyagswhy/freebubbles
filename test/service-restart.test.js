import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, lstatSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as sleep } from 'node:timers/promises'
import test from 'node:test'
import { Client } from '@modelcontextprotocol/client'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'
import { saveAccess } from '../src/access.js'
import { lockHeld, openDatabase } from '../src/data.js'
import { saveSession } from '../src/engine.js'
import { liveFixture } from './support.js'

const friend = 'mailto:friend@example.invalid'
const receiver = ['--mode', 'live', 'wait', '--follow', '--json']

function socketsOf(store) {
  const name = `fb-${createHash('sha256').update(realpathSync(store)).digest('base64url').slice(0, 24)}.sock`
  return [`/run/user/${process.getuid()}`, `/tmp/freebubbles-${process.getuid()}`].map(path => join(path, name))
}

async function until(read, label, timeout = 5000) {
  const deadline = performance.now() + timeout
  while (performance.now() < deadline) {
    const value = read()
    if (value) return value
    await sleep(25)
  }
  assert.fail(label)
}

function run(t, args, stdio = ['ignore', 'ignore', 'ignore']) {
  const child = spawn(process.execPath, ['bin/freebubbles', ...args], { stdio })
  const exited = once(child, 'exit')
  t.after(async () => {
    child.kill('SIGKILL')
    await exited
  })
  return { child, exited }
}

async function mcp(t, env = {}, nodeArgs = []) {
  const client = new Client({ name: 'restart-smoke', version: '1' })
  t.after(() => client.close())
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: [...nodeArgs, 'bin/freebubbles', 'mcp'],
    env: { ...process.env, ...env }, stderr: 'inherit'
  }))
  return async (name, args = {}) =>
    JSON.parse((await client.callTool({ name, arguments: args }, { timeout: 16000 })).content[0].text)
}

function fixture(t) {
  const home = liveFixture(t)
  const java = join(home, '.freebubbles/engine/OpenBubbles/lib/runtime/bin/java')
  const launchesPath = join(home, 'launches')
  const fake = `${java}.mjs`
  renameSync(java, fake)
  writeFileSync(java, `#!/bin/sh\nprintf '%s %s\\n' "$$" "$PPID" >> '${launchesPath}'\nexec node "$0.mjs" "$@"\n`, { mode: 0o700 })
  const launches = () => readFileSync(launchesPath, 'utf8').trim().split('\n').map(row => row.split(' ').map(Number))
  saveSession(join(home, '.freebubbles/state'))
  saveAccess('openbubbles', 'send')
  t.after(() => { delete process.env.FREEBUBBLES_QUIET_RECEIVER })
  process.env.FREEBUBBLES_QUIET_RECEIVER = '1'
  return { home, fake, launches }
}

test('installed Linux receiver restarts after SIGKILL and replays without another writer', {
  skip: process.platform !== 'linux', timeout: 25000
}, async t => {
  const { home, launches } = fixture(t)
  const store = join(home, 'openbubbles')
  const dbPath = join(store, 'store.sqlite')
  const journalPath = join(home, 'journal.json')
  const requestPath = join(home, 'requests.ndjson')
  const queued = { event: 'message', id: 'queued-at-crash', sender: friend, members: [friend], service: 'imessage',
    parts: [{ type: 'text', idx: 0, text: 'Queued at crash' }], time: '2026-01-01T00:00:01Z' }
  Object.assign(process.env, {
    FAKE_EVENTS: join(home, 'events.json'), FAKE_JOURNAL: journalPath, FAKE_REQUESTS: requestPath
  })
  writeFileSync(process.env.FAKE_EVENTS, JSON.stringify([queued]))
  const setup = openDatabase('openbubbles')
  setup.exec(`CREATE TRIGGER fail_one_write BEFORE INSERT ON messages WHEN NEW.id='queued-at-crash'
    BEGIN SELECT RAISE(ABORT, 'synthetic write failure'); END`)
  setup.close()

  const journal = () => JSON.parse(readFileSync(journalPath, 'utf8'))
  const first = run(t, receiver)
  const before = await until(() => existsSync(journalPath) && journal().acked.length === 1 && journal(), 'first ack')
  assert.deepEqual(before.pending.map(({ id }) => id), [queued.id])
  const [[enginePid]] = launches()
  assert.deepEqual(launches(), [[enginePid, first.child.pid]])

  const follower = run(t, [...receiver, '--after', '0'], ['ignore', 'pipe', 'inherit'])
  const lines = createInterface({ input: follower.child.stdout })
  const [line] = await once(lines, 'line', { signal: AbortSignal.timeout(5000) })
  assert.deepEqual(JSON.parse(line).messages.map(({ id }) => id), ['first'])
  follower.child.kill('SIGTERM')
  assert.deepEqual(await follower.exited, [0, null])
  assert.deepEqual(launches(), [[enginePid, first.child.pid]])

  first.child.kill('SIGKILL')
  assert.deepEqual(await first.exited, [null, 'SIGKILL'])
  await until(() => !existsSync(`/proc/${enginePid}`), 'orphaned fake engine exit')
  const socket = socketsOf(store).find(existsSync)
  assert.ok(socket && lstatSync(socket).isSocket())
  assert.ok(existsSync(join(store, 'receiver.lock')))
  const db = new DatabaseSync(dbPath)
  assert.deepEqual(db.prepare('SELECT id FROM messages ORDER BY seq').all().map(row => row.id), ['first'])
  db.exec('DROP TRIGGER fail_one_write')
  db.close()

  const [ack] = before.acked.splice(0)
  before.pending.unshift({ ...queued, id: 'first', ack, time: '2026-01-01T00:00:00Z',
    parts: [{ type: 'text', idx: 0, text: 'Test 100%' }], own: 'mailto:me@example.invalid', isGroup: false })
  writeFileSync(journalPath, JSON.stringify(before))
  t.diagnostic('SIGKILL left one unacked event, a stale socket and lock, and no running engine')

  const second = run(t, receiver)
  await until(() => journal().acked.length === 2, 'replay acks')
  assert.deepEqual(journal().pending, [])
  assert.deepEqual(journal().acked, Object.values(journal().delivered))
  const call = await mcp(t)
  const status = await call('get_status')
  assert.deepEqual([status.connected, status.access], [true, 'send'])
  const read = () => call('read_chat', { chat: friend, limit: 10 })
  assert.deepEqual((await read()).messages.map(({ id }) => id), ['first', queued.id])
  const after = await call('wait_for_messages', { chat: friend, after: 1, timeout: 0 })
  assert.deepEqual(after.messages.map(({ id }) => id), [queued.id])
  const sent = await call('send_message', { to: friend, text: 'After restart', request_id: 'restart-smoke' })
  assert.equal(sent.state, 'sent')
  assert.equal((await read()).messages.filter(({ id, text }) => id === sent.message && text === 'After restart').length, 1)
  const pushes = readFileSync(requestPath, 'utf8').trim().split('\n').map(JSON.parse).filter(r => r.method === 'push')
  assert.equal(pushes.length, 1)
  assert.equal(pushes[0].uuid, sent.message)
  const started = launches()
  assert.equal(started.length, 2)
  assert.equal(started[1][1], second.child.pid)
  second.child.kill('SIGTERM')
  assert.deepEqual(await second.exited, [0, null])
  t.diagnostic('Two receiver-owned engine launches, two inbound GUIDs and a single MCP push')
})

function lockedFixture(t) {
  const { home, fake, launches } = fixture(t)
  const journal = join(home, 'journal.json')
  const requests = join(home, 'requests.ndjson')
  const owners = join(home, 'writer-owners')
  const refused = join(home, 'writer-refused')
  Object.assign(process.env, {
    FAKE_JOURNAL: journal, FAKE_REQUESTS: requests, FAKE_OWNERS: owners, FAKE_REFUSED: refused
  })
  const source = readFileSync(fake, 'utf8').replace('function write(fd, data) {', `
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as handoffDelay } from 'node:timers/promises'
const lock = new DatabaseSync(process.argv.at(-2), { timeout: 0 })
try { lock.exec('BEGIN EXCLUSIVE') } catch (error) {
  if (error.errcode !== 5) throw error
  writeFileSync(process.env.FAKE_REFUSED, '')
  writeSync(Number(channel), '{"error":"engine_busy"}\\n')
  process.exit(0)
}
appendFileSync(process.env.FAKE_OWNERS, process.pid + ' ' + process.ppid + '\\n')
if (process.env.FAKE_RELEASE) setInterval(() => {
  const release = process.env.FAKE_RELEASE
  if (!existsSync(release)) return
  lock.close()
  writeFileSync(release + '.done', '')
  process.exit(0)
}, 25).unref()
function write(fd, data) {`).replace("  if (method === 'ack') {", `
  const hold = process.env.FAKE_HOLD_KEYCHAIN
  if (method === 'keychain-status' && hold && existsSync(hold)) {
    renameSync(hold, hold + '.started')
    await handoffDelay(Number(process.env.FAKE_HOLD_MS ?? 3500))
  }
  if (method === 'ack') {`)
  writeFileSync(fake, source + `
if (process.env.FAKE_DRAIN) {
  writeFileSync(process.env.FAKE_DRAIN, '')
  await handoffDelay(8000)
}
lock.close()
`)
  const writers = () => readFileSync(owners, 'utf8').trim().split('\n').map(row => row.split(' ').map(Number))
  return { home, launches, journal, requests, writers, refused }
}

test('concurrent receiver starts wait for a slow MCP fallback handoff', {
  skip: process.platform !== 'linux', timeout: 30000
}, async t => {
  const { home, launches, journal, requests } = lockedFixture(t)
  const marker = join(home, 'fallback-exiting')
  const hold = join(home, 'hold-keychain')
  const first = run(t, receiver)
  await until(() => existsSync(journal) && JSON.parse(readFileSync(journal)).acked.length === 1, 'first ack')
  const call = await mcp(t, { FAKE_DRAIN: marker, FAKE_HOLD_KEYCHAIN: hold })
  const read = () => call('read_chat', { chat: friend })
  assert.equal((await call('get_status')).connected, true)
  assert.deepEqual((await read()).messages.map(({ id }) => id), ['first'])
  const [[enginePid]] = launches()
  first.child.kill('SIGKILL')
  assert.deepEqual(await first.exited, [null, 'SIGKILL'])
  await until(() => !existsSync(`/proc/${enginePid}`), 'orphaned fake engine exit')
  await until(() => launches().length === 2, 'MCP starts a fallback before the supervisor restarts the receiver')
  assert.equal((await call('get_status')).connected, true)
  const [fallbackPid, fallbackOwnerPid] = launches()[1]
  assert.notEqual(fallbackOwnerPid, first.child.pid)

  writeFileSync(hold, '')
  const pending = call('get_status')
  await until(() => existsSync(`${hold}.started`), 'the fallback starts its keychain request')
  const start = performance.now()
  const second = run(t, receiver, ['ignore', 'ignore', 'pipe'])
  let diagnostics = ''
  second.child.stderr.on('data', data => { diagnostics += data })
  await until(() => existsSync(marker), 'the fallback starts draining')
  const competing = run(t, receiver)
  assert.ok(existsSync(`/proc/${fallbackPid}`))
  const status = await call('get_status')
  await pending
  t.diagnostic(`MCP status returned ${Math.round(performance.now() - start)}ms after takeover started; ${launches().length} total engine launches`)
  assert.deepEqual([status.connected, status.access, status.problem], [true, 'send', undefined], diagnostics)
  assert.equal(launches().length, 3)
  assert.equal(launches()[2][1], second.child.pid)
  assert.ok(!existsSync(`/proc/${fallbackPid}`))
  await until(() => {
    const dir = `/proc/${competing.child.pid}/fd`
    return existsSync(dir) && readdirSync(dir).some(fd => {
      try { return readlinkSync(join(dir, fd)).startsWith('socket:') } catch (error) {
        if (error.code !== 'ENOENT') throw error
        return false
      }
    })
  }, 'the concurrent receiver attaches without starting an engine')
  assert.equal(launches().length, 3)
  assert.deepEqual((await read()).messages.map(({ id }) => id), ['first'])
  const sent = await call('send_message', { to: friend, text: 'After takeover', request_id: 'restart-takeover' })
  assert.equal(sent.state, 'sent')
  const pushes = readFileSync(requests, 'utf8').trim().split('\n').map(JSON.parse).filter(r => r.method === 'push')
  assert.deepEqual(pushes.map(r => r.uuid), [sent.message])
  competing.child.kill('SIGTERM')
  assert.deepEqual(await competing.exited, [0, null])
  second.child.kill('SIGTERM')
  assert.deepEqual(await second.exited, [0, null])
})

test('receiver still takes over from an older peer that does not acknowledge yield', {
  skip: process.platform !== 'linux', timeout: 20000
}, async t => {
  const { home, writers } = lockedFixture(t)
  const legacy = join(home, 'legacy.mjs')
  writeFileSync(legacy, `
import { Socket } from 'node:net'
const write = Socket.prototype.write
Socket.prototype.write = function (data, ...args) {
  return data === '{"event":"yielding"}\\n' || write.call(this, data, ...args)
}
`)
  const call = await mcp(t, {}, ['--import', legacy])
  assert.equal((await call('get_status')).connected, true)
  const replacement = run(t, receiver)
  await until(() => writers().length === 2, 'a receiver opens the session after a legacy yield')
  assert.equal(writers()[1][1], replacement.child.pid)
  const { connected, access } = await call('get_status')
  assert.deepEqual([connected, access], [true, 'send'])
  replacement.child.kill('SIGTERM')
  assert.deepEqual(await replacement.exited, [0, null])
})

for (const mode of ['released lock', 'held lock', 'stop']) test(`receiver handles a frozen acknowledged peer: ${mode}`, {
  skip: process.platform !== 'linux', timeout: 45000
}, async t => {
  const { home, launches, requests, writers, refused } = lockedFixture(t)
  const hold = join(home, 'hold-keychain')
  const frozen = join(home, 'yield-flushed')
  const release = join(home, 'release-engine')
  const freeze = join(home, 'freeze.mjs')
  writeFileSync(freeze, `
import { writeFileSync } from 'node:fs'
import { Socket } from 'node:net'
const write = Socket.prototype.write
Socket.prototype.write = function (data, ...args) {
  if (data !== '{"event":"yielding"}\\n') return write.call(this, data, ...args)
  return write.call(this, data, () => {
    writeFileSync(${JSON.stringify(frozen)}, '')
    process.kill(process.pid, 'SIGSTOP')
  })
}
`)
  let oldPid
  t.after(() => {
    if (!oldPid) return
    writeFileSync(release, '')
    try { process.kill(oldPid, 'SIGCONT') } catch (error) {
      if (error.code !== 'ESRCH') throw error
    }
  })
  const old = await mcp(t, { FAKE_HOLD_KEYCHAIN: hold, FAKE_HOLD_MS: '60000', FAKE_RELEASE: release }, ['--import', freeze])
  assert.equal((await old('get_status')).connected, true)
  const [[oldEnginePid, fallbackPid]] = launches()
  oldPid = fallbackPid
  const socket = socketsOf(join(home, 'openbubbles')).find(existsSync)
  const oldSocket = lstatSync(socket, { bigint: true })
  writeFileSync(hold, '')
  const pending = old('get_status').catch(() => {})
  await until(() => existsSync(`${hold}.started`), 'the fallback starts its keychain request')

  const replacement = run(t, receiver)
  await until(() => existsSync(frozen) && /^State:\s+T/m.test(readFileSync(`/proc/${oldPid}/status`, 'utf8')), 'yield was acknowledged and the fallback stopped')
  assert.deepEqual(writers(), [[oldEnginePid, oldPid]])
  if (mode === 'stop') {
    const stopped = once(replacement.child, 'exit', { signal: AbortSignal.timeout(5000) })
    replacement.child.kill('SIGTERM')
    assert.deepEqual(await stopped, [0, null])
    assert.equal(lockHeld('receiver.lock'), false)
    assert.deepEqual(launches(), [[oldEnginePid, oldPid]])
    return
  }
  if (mode === 'held lock') {
    await until(() => existsSync(refused), 'native admission refuses a second writer while the lock is held', 16000)
    assert.deepEqual(writers(), [[oldEnginePid, oldPid]])
    assert.ok(!existsSync(`${release}.done`))
    t.diagnostic('A launch was attempted while the old engine held the lock; only the old fake was admitted')
  }

  writeFileSync(release, '')
  await until(() => existsSync(`${release}.done`), 'old fake releases the lock and exits on its own')
  await until(() => writers().length === 2, 'replacement opens the released session without a restart', 23000)
  await until(() => {
    const current = lstatSync(socket, { bigint: true, throwIfNoEntry: false })
    return current?.isSocket() && (current.ino !== oldSocket.ino || current.ctimeNs !== oldSocket.ctimeNs)
  }, 'the replacement listens on a fresh socket')
  assert.equal(writers()[1][1], replacement.child.pid)
  assert.match(readFileSync(`/proc/${oldPid}/status`, 'utf8'), /^State:\s+T/m)

  const call = await mcp(t)
  const { connected, access } = await call('get_status')
  assert.deepEqual([connected, access], [true, 'send'])
  const read = () => call('read_chat', { chat: friend })
  assert.deepEqual((await read()).messages.map(({ id }) => id), ['first'])
  const sent = await call('send_message', { to: friend, text: 'After frozen fallback', request_id: 'restart-frozen-fallback' })
  assert.equal(sent.state, 'sent')
  assert.equal((await read()).messages.filter(({ id }) => id === sent.message).length, 1)
  const pushes = readFileSync(requests, 'utf8').trim().split('\n').map(JSON.parse).filter(r => r.method === 'push')
  assert.deepEqual(pushes.map(r => r.uuid), [sent.message])
  replacement.child.kill('SIGTERM')
  assert.deepEqual(await replacement.exited, [0, null])
  process.kill(oldPid, 'SIGCONT')
  oldPid = undefined
  await pending
})

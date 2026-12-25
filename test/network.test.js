import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { createServer as createSecureServer } from 'node:tls'
import { problem } from '../src/engine.js'
import { icloud, Outage } from '../src/network.js'
import { followHistory, saveHistory } from '../src/setup.js'
import { liveFixture } from './support.js'

const folder = mkdtempSync(join(tmpdir(), 'bubbles-tls-'))
process.on('exit', () => rmSync(folder, { recursive: true, force: true }))

function certificate(name) {
  const [key, cert] = ['key', 'cert'].map(kind => join(folder, `${name}.${kind}`))
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', `/CN=${name}`, '-keyout', key, '-out', cert], { stdio: 'ignore' })
  return { key: readFileSync(key), cert: readFileSync(cert) }
}
const apple = certificate('gateway.icloud.com')
const other = certificate('login.example.invalid')
const until = async (t, ready) => { while (!ready()) await sleep(10, undefined, { signal: t.signal }) }

// A place on the network where iCloud, a sign-in page or nothing can answer.
async function network(t) {
  const probe = createServer().listen(0, '127.0.0.1')
  await once(probe, 'listening')
  const { port } = probe.address()
  let server = probe
  const sockets = new Set()
  const close = async () => {
    if (!server) return
    for (const socket of sockets) socket.destroy()
    server.close()
    await once(server, 'close')
    server = undefined
  }
  const open = async next => {
    await close()
    server = next.on('connection', socket => {
      sockets.add(socket.on('error', () => {}).on('close', () => sockets.delete(socket)))
      state.checks++
    }).on('tlsClientError', () => {}).listen(port, '127.0.0.1')
    await once(server, 'listening')
  }
  const state = { checks: 0, away: close, back: () => open(createSecureServer(apple)), portal: () => open(createSecureServer(other)),
    page: () => open(createServer(socket => socket.end('HTTP/1.1 302 Found\r\n\r\n'))), silent: () => open(createServer()) }
  await close()
  Object.assign(icloud, { host: '127.0.0.1', port, ca: [apple.cert, other.cert] })
  t.after(close)
  // Checks are shared, so one that the receiver of the test before has just started must end first.
  await sleep(500)
  return state
}

// A receiver whose catch-up fails until `works` is set.
function receiver(t, choice = 'imported') {
  liveFixture(t)
  saveHistory(choice)
  const state = { tries: [], works: false }
  const provider = {
    engine: { closed: Promise.withResolvers() }, online() {},
    async syncHistory({ extra }) {
      state.tries.push(performance.now())
      state.extra = extra
      if (!state.works) throw problem('history_failed')
    }
  }
  t.after(() => { provider.ended = true })
  followHistory(provider)
  return state
}

test('an owner who skipped old messages causes no checks', { timeout: 30000 }, async t => {
  const net = await network(t)
  await net.back()
  const state = receiver(t, 'skipped')
  await sleep(2000)
  assert.deepEqual([state.tries.length, net.checks], [0, 0])
})

test('missed messages are fetched as soon as the network is back, once', { timeout: 30000 }, async t => {
  const net = await network(t)
  const state = receiver(t)
  await sleep(2500)
  assert.deepEqual([state.tries.length, state.extra], [1, false])
  state.works = true
  const start = performance.now()
  await net.back()
  await until(t, () => state.tries.length === 2)
  assert.ok(state.tries[1] - start < 20000, `took ${Math.round(state.tries[1] - start)} ms`)
  await sleep(3000)
  assert.deepEqual([state.tries.length, state.extra], [2, true])
})

test('a full import that the owner asked for during an outage waits for its usual time', { timeout: 30000 }, async t => {
  const net = await network(t)
  const state = receiver(t)
  await until(t, () => state.tries.length === 1)
  await sleep(500)
  saveHistory('wanted')
  await net.back()
  await sleep(4000)
  assert.ok(net.checks)
  assert.equal(state.tries.length, 1)
})

test('a catch-up that fails although iCloud answers waits for its usual time', { timeout: 30000 }, async t => {
  const net = await network(t)
  await net.back()
  const state = receiver(t)
  await sleep(4000)
  assert.equal(state.tries.length, 1)
  assert.equal(net.checks, 1)
})

test('a network that comes and goes starts few catch-ups, ever further apart', { timeout: 60000 }, async t => {
  const net = await network(t)
  const state = receiver(t)
  for (let i = 0; i < 5; i++) {
    await sleep(2000)
    await net.back()
    await sleep(2000)
    await net.away()
  }
  const [, first, second = Infinity, ...more] = state.tries
  assert.ok(second - first > 9000)
  assert.deepEqual(more, [])
})

test('extra tries also stay apart when catch-ups work in between', { timeout: 60000 }, async t => {
  const net = await network(t)
  const outage = new Outage()
  const extra = []
  for (let i = 0; i < 2; i++) {
    const waiting = outage.extraWithin(50000)
    await sleep(500)
    await net.back()
    assert.equal(await waiting, true)
    extra.push(performance.now())
    outage.over()
    await net.away()
  }
  assert.ok(extra[1] - extra[0] > 9000)
})

test('the sign-in page of a public Wi-Fi does not pass as iCloud, and signing in there starts the catch-up', { timeout: 30000 }, async t => {
  const net = await network(t)
  const state = receiver(t)
  for (const answer of [net.portal, net.page]) {
    await answer()
    net.checks = 0
    await until(t, () => net.checks > 1)
    assert.equal(state.tries.length, 1)
  }
  await net.back()
  await until(t, () => state.tries.length === 2)
})

test('an extra try leaves the usual one at its time, also when the engine is gone after it', { timeout: 60000 }, async t => {
  const net = await network(t)
  await Promise.all(['extraWithin', 'usual'].map(async next => {
    const outage = new Outage()
    const start = performance.now()
    const first = outage.extraWithin(8000)
    await sleep(500)
    if (next === 'usual') await net.back()
    assert.equal(await first, true)
    assert.ok(!await outage[next](60000))
    const took = performance.now() - start
    assert.ok(took > 7900 && took < 30000, `${next} took ${Math.round(took)} ms`)
  }))
})

test('after an outage, a server that accepts and stays silent does not pass as iCloud', { timeout: 30000 }, async t => {
  const net = await network(t)
  const waiting = new Outage().extraWithin(5000)
  await sleep(500)
  await net.silent()
  assert.equal(await waiting, false)
  assert.ok(net.checks)
})

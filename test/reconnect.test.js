import assert from 'node:assert/strict'
import { once } from 'node:events'
import { syncBuiltinESMExports } from 'node:module'
import { createConnection, createServer } from 'node:net'
import test from 'node:test'
import timers from 'node:timers/promises'
import { liveFixture } from './support.js'

// Time in followHistory runs 100 times faster.
const { setTimeout: sleep } = timers
const clock = performance.now.bind(performance)
performance.now = () => clock() * 100
timers.setTimeout = (ms, ...rest) => sleep(ms / 100, ...rest)
syncBuiltinESMExports()
const { icloud } = await import('../src/network.js')
const { followHistory, saveHistory } = await import('../src/setup.js')
const minutes = n => sleep(n * 600)

// A receiver whose catch-ups all work. This process stands in for the engine and holds its connection to Apple.
async function receiver(t, port) {
  liveFixture(t)
  saveHistory('imported')
  const apple = createServer(socket => socket.on('error', () => {}).resume()).listen(port, '127.0.0.1')
  await once(apple, 'listening')
  let link
  const state = { tries: 0, works: true, at: [], drop: () => link.destroy(), join: () => once(link = createConnection(apple.address().port, '127.0.0.1'), 'connect') }
  await state.join()
  const provider = { engine: { child: { pid: process.pid }, closed: Promise.withResolvers() }, online() {}, async syncHistory({ extra }) {
    state.tries++
    state.extra = extra
    state.at.push(performance.now())
    if (!state.works) throw new Error('history_failed')
  } }
  t.after(() => { provider.ended = true; link.destroy(); apple.close() })
  followHistory(provider)
  while (state.tries < 4) await sleep(5, undefined, { signal: t.signal })
  return state
}

const linux = { skip: process.platform !== 'linux' && 'Only Linux lists sockets in /proc.', timeout: 60000 }

// The usual catch-ups come after 0, 1, 3, 7 and 15 minutes.
test('a new connection of the engine to Apple starts one catch-up, and an unchanged one starts none', linux, async t => {
  const state = await receiver(t, 5223)
  await minutes(2)
  assert.equal(state.tries, 4)
  state.drop()
  await minutes(1)
  assert.equal(state.tries, 4)
  assert.equal(state.extra, false)
  await state.join()
  await minutes(2)
  assert.deepEqual([state.tries, state.extra], [5, true])
  await minutes(3)
  assert.equal(state.tries, 5)
})

test('if the catch-up after a new connection fails, the usual ones go on after 1, 2 and 4 minutes', linux, async t => {
  Object.assign(icloud, { host: '127.0.0.1', port: 1 })
  const state = await receiver(t, 5223)
  state.works = false
  state.drop()
  await state.join()
  while (state.tries < 9) await sleep(5, undefined, { signal: t.signal })
  assert.equal(state.extra, false)
  const gaps = state.at.slice(5).map((at, i) => (at - state.at[i + 4]) / 60000)
  assert.ok(gaps[3] > 3.9 && gaps[3] < 6, `minutes between tries: ${gaps}`)
})

test('a link that keeps breaking starts few catch-ups', linux, async t => {
  const state = await receiver(t, 5223)
  for (let i = 0; i < 40; i++) {
    state.drop()
    await state.join()
    await minutes(0.5)
  }
  assert.ok(state.tries > 5 && state.tries < 16, `${state.tries} catch-ups`)
})

test('if Apple uses another port, only the usual times count', { timeout: 60000 }, async t => {
  const state = await receiver(t, 0)
  state.drop()
  await state.join()
  await minutes(3)
  assert.equal(state.tries, 4)
})

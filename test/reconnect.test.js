import assert from 'node:assert/strict'
import { once } from 'node:events'
import { syncBuiltinESMExports } from 'node:module'
import { createConnection, createServer } from 'node:net'
import test from 'node:test'
import timers from 'node:timers/promises'
import { liveFixture } from './support.js'

// Every wait in followHistory runs 100 times faster.
const { setTimeout: sleep } = timers
timers.setTimeout = (ms, ...rest) => sleep(ms / 100, ...rest)
syncBuiltinESMExports()
const { followHistory, saveHistory } = await import('../src/setup.js')
const { pushConnection } = await import('../src/network.js')
const minutes = n => sleep(n * 600)

// A receiver whose catch-ups all work. This process stands in for the engine and holds its connection to Apple.
async function receiver(t, port) {
  liveFixture(t)
  saveHistory('imported')
  const apple = createServer(socket => socket.on('error', () => {}).resume()).listen(port, '127.0.0.1')
  await once(apple, 'listening')
  let link
  const state = { tries: 0, drop: () => link.destroy(), join: () => once(link = createConnection(apple.address().port, '127.0.0.1'), 'connect') }
  await state.join()
  const provider = { engine: { child: { pid: process.pid }, closed: Promise.withResolvers() }, online() {}, async syncHistory() { state.tries++ } }
  t.after(() => { provider.ended = true; link.destroy(); apple.close() })
  followHistory(provider)
  while (state.tries < 4) await sleep(5, undefined, { signal: t.signal })
  return state
}

const linux = { skip: process.platform !== 'linux' && 'Only Linux lists sockets in /proc.', timeout: 60000 }

test('a new connection of the engine to Apple starts one catch-up, and an unchanged one starts none', linux, async t => {
  const state = await receiver(t, 5223)
  await minutes(3)
  assert.equal(state.tries, 4)
  state.drop()
  await minutes(1)
  assert.equal(state.tries, 4)
  await state.join()
  while (state.tries < 5) await sleep(5, undefined, { signal: t.signal })
  await minutes(4)
  assert.equal(state.tries, 5)
})

test('a link that keeps breaking starts few catch-ups', linux, async t => {
  const state = await receiver(t, 5223)
  for (let i = 0; i < 40; i++) {
    state.drop()
    await state.join()
    await minutes(0.5)
  }
  assert.ok(state.tries >= 6 && state.tries <= 9, `${state.tries} catch-ups`)
})

test('without a known connection to Apple only the usual times count', { timeout: 60000 }, async t => {
  const state = await receiver(t, 0)
  assert.equal(pushConnection({ pid: process.pid }), undefined)
  assert.equal(pushConnection(), undefined)
  state.drop()
  await state.join()
  await minutes(3)
  assert.equal(state.tries, 4)
})

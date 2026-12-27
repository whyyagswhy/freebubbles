import assert from 'node:assert/strict'
import { getEventListeners } from 'node:events'
import { syncBuiltinESMExports } from 'node:module'
import test from 'node:test'
import timers, { setImmediate as turn } from 'node:timers/promises'
import { Engine } from '../src/engine.js'
import { OpenBubbles } from '../src/provider.js'
import { followHistory, saveHistory } from '../src/setup.js'
import { isolate } from './support.js'

function holdSleep(t, interval, ticks = 0) {
  const sleep = timers.setTimeout
  const sleeping = Promise.withResolvers()
  const cleanup = new AbortController()
  let pending = false
  let listeners = 0
  t.mock.method(timers, 'setTimeout', (ms, value, options) => {
    if (ms !== interval) return sleep(ms, value, options)
    if (ticks-- > 0) return Promise.resolve(value)
    pending = true
    const signal = options?.signal
    const held = sleep(ms, value, { ref: true, signal: signal ?? cleanup.signal })
    listeners = signal ? getEventListeners(signal, 'abort').length : 0
    sleeping.resolve()
    return held.finally(() => { pending = false })
  })
  syncBuiltinESMExports()
  t.after(() => {
    cleanup.abort()
    t.mock.restoreAll()
    syncBuiltinESMExports()
  })
  return { sleeping: sleeping.promise, pending: () => pending, listeners: () => listeners }
}

for (const owner of [true, false]) {
  test(`health checks release their wait when a ${owner ? 'receiver' : 'peer'} disconnects`, { timeout: 5000 }, async t => {
    const ticks = 32
    const sleep = holdSleep(t, 15000, ticks)
    const engine = new Engine()
    t.after(() => engine.close())
    const close = t.mock.method(engine.closed.promise, 'then')
    const share = t.mock.method(engine, 'share', async () => {})
    const call = t.mock.method(engine, 'call', async method => assert.equal(method, 'status'))
    if (owner) engine.child = { exitCode: 0, kill() {} }
    const watching = OpenBubbles.prototype.watch.call({ observe() {}, reportUnread() {} }, engine)
    await sleep.sleeping
    await turn()
    const callbacks = close.mock.callCount() + sleep.listeners()
    engine.close()
    await turn()
    assert.equal(call.mock.callCount(), owner ? ticks : 0)
    assert.equal(share.mock.callCount(), owner ? ticks : 0)
    assert.equal(callbacks, 1, 'only the current sleep needs cancellation')
    assert.equal(sleep.pending(), false, 'closing should cancel the pending timer')
    await watching
  })
}

test('shutdown cancels the wait before reconnect', { timeout: 5000 }, async t => {
  isolate()
  const sleep = holdSleep(t, 500)
  const provider = new OpenBubbles()
  t.after(() => provider.db.close())
  const online = t.mock.method(provider, 'online', async () => {})
  const running = provider.stayOnline()
  provider.engine.close()
  await sleep.sleeping
  await provider.end()
  await turn()
  const pending = sleep.pending()
  await running
  assert.equal(pending, false, 'shutdown should cancel the reconnect timer')
  assert.equal(online.mock.callCount(), 1, 'shutdown should not reconnect')
})

test('shutdown does not replace an engine whose exit the reconnect is waiting for', { timeout: 5000 }, async t => {
  isolate()
  const provider = new OpenBubbles()
  t.after(() => { provider.engine.close(); provider.db.close() })
  const engine = provider.engine
  const exit = Promise.withResolvers()
  const ready = Promise.withResolvers()
  t.mock.method(engine, 'exited', () => {
    ready.resolve()
    return exit.promise
  })
  const connect = t.mock.method(provider, 'connect', async () => provider.engine.close())
  engine.close()
  const running = provider.stayOnline()
  await ready.promise
  const ending = provider.end()
  exit.resolve()
  await ending
  await running
  assert.equal(connect.mock.callCount(), 0)
  assert.equal(provider.engine, engine)
})

test('successful catch-ups leave no close callbacks behind and retry after reconnect', { timeout: 5000 }, async t => {
  isolate()
  saveHistory('imported')
  const engine = new Engine()
  t.after(() => engine.close())
  const close = t.mock.method(engine.closed.promise, 'then')
  const interval = holdSleep(t, 240000)
  const attempts = []
  const provider = {
    engine,
    online() {},
    async syncHistory(options) {
      attempts.push(options)
      if (attempts.length === 4) this.ended = true
    }
  }
  const sleep = timers.setTimeout
  t.mock.method(timers, 'setTimeout', (ms, ...args) => ms < 240000 ? Promise.resolve() : sleep(ms, ...args))
  syncBuiltinESMExports()
  const following = followHistory(provider)
  await interval.sleeping
  assert.equal(attempts.length, 3)
  const retained = close.mock.callCount()
  engine.close()
  await following
  assert.equal(attempts.length, 4)
  assert.ok(attempts.every(({ changes, patience }) => changes && patience === 0))
  assert.equal(retained, 0)
  assert.equal(interval.pending(), false)
})

import { lookup } from 'node:dns/promises'
import { once } from 'node:events'
import { setTimeout as sleep } from 'node:timers/promises'
import { connect } from 'node:tls'

// The address that the engine reads Messages in iCloud from.
export const icloud = { host: 'gateway.icloud.com', port: 443, servername: 'gateway.icloud.com' }

// Opens a TLS connection and closes it. The sign-in page of a public Wi-Fi does not pass, because it cannot prove that name.
async function connects() {
  let socket
  try {
    const addresses = await lookup(icloud.host, { all: true })
    socket = connect({ ...icloud, autoSelectFamily: true, lookup: (host, options, done) => done(null, addresses) }).on('error', () => {}).unref()
    await once(socket, 'secureConnect', { signal: AbortSignal.timeout(10000) })
    return true
  } catch {
    return false
  } finally {
    socket?.destroy()
  }
}

// A lookup cannot be stopped and holds a thread, so there is never a second check beside one that hangs.
let checking
const reachable = () => checking ??= connects().finally(() => { checking = undefined })

// Waits between catch-ups that fail. The usual tries keep their times. If iCloud was out of reach, extra ones come between them:
// one when it is back, and while that fails, more after 10, 20, 40... seconds.
export class Outage {
  seen = false
  pause = 1000
  gap = 10000
  earliest = 0

  // Waits for the next usual try, `ms` after the last one.
  async usual(ms, signal) {
    this.due ??= performance.now() + ms
    await sleep(Math.max(0, this.due - performance.now()), undefined, { ref: false, signal })
    this.due = undefined
  }

  // The same, but true when an extra try comes first.
  async extraWithin(ms) {
    const stop = new AbortController()
    await Promise.race([this.usual(ms, stop.signal), this.extra(stop.signal)])
    stop.abort()
    return this.due !== undefined
  }

  async extra(signal) {
    const never = new Promise(() => {})
    if (this.earliest > this.due) return never
    await sleep(Math.max(0, this.earliest - performance.now()), undefined, { ref: false, signal })
    while (!await reachable()) {
      this.seen = true
      await sleep(this.pause, undefined, { ref: false, signal })
      this.pause = Math.min(this.pause * 1.05, 30000)
    }
    signal.throwIfAborted()
    if (!this.seen) return never
    this.pause = 1000
    this.earliest = performance.now() + this.gap
    this.gap *= 2
  }
}

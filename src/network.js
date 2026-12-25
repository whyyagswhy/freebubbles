import { lookup } from 'node:dns/promises'
import { once } from 'node:events'
import { readdirSync, readFileSync, readlinkSync } from 'node:fs'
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

const quietly = read => { try { return read() } catch { return undefined } }

// Names the engine's connection to Apple's push servers by its socket, from the lists that Linux keeps in /proc.
// Without a connection or such a list, or if Apple leaves port 5223 (1467 in hex), the last known one counts.
function pushConnection({ pid } = {}, known) {
  const open = ['tcp', 'tcp6'].flatMap(file => quietly(() => readFileSync(`/proc/${pid}/net/${file}`, 'latin1').match(/^.*:1467 01 .*$/gm)) ?? [])
    .map(line => `socket:[${line.trim().split(/\s+/)[9]}]`)
  if (!open.length || open.includes(known)) return known
  for (const fd of quietly(() => readdirSync(`/proc/${pid}/fd`)) ?? []) {
    const link = quietly(() => readlinkSync(`/proc/${pid}/fd/${fd}`))
    if (open.includes(link)) return link
  }
  return known
}

// Waits between catch-ups that fail. The usual tries keep their times. If iCloud was out of reach, extra ones come between them:
// one when it is back, and while that fails, more after 10, 20, 40... seconds. That distance also grows when catch-ups work
// in between, so a network that comes and goes does not cause many. It starts again after an hour in which one could have come and did not.
export class Outage {
  seen = false
  pause = 1000
  earliest = -Infinity

  // After a catch-up that worked.
  over() {
    this.seen = false
    this.pause = 1000
    this.due = undefined
  }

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
    const wait = ms => sleep(ms, undefined, { ref: false, signal })
    for (;;) {
      const back = await reachable()
      signal.throwIfAborted()
      if (!back) {
        this.seen = true
        await wait(this.pause)
        this.pause = Math.min(this.pause * 1.05, 30000)
        continue
      }
      if (!this.seen || this.earliest > this.due) return new Promise(() => {})
      const now = performance.now()
      if (this.earliest <= now) {
        this.spend(now)
        this.pause = 1000
        return
      }
      await wait(this.earliest - now)
    }
  }

  spend(now) {
    this.gap = now - this.earliest > 3600000 ? 10000 : this.gap * 2
    this.earliest = now + this.gap
    return true
  }

  // Before a catch-up. What comes over a later connection of the engine can miss messages that this catch-up does not bring.
  begin(child) {
    this.connection = pushConnection(child, this.connection)
  }

  // After a catch-up that worked: true once the engine has another push connection to Apple than before it.
  async reconnected(child, signal) {
    for (;;) {
      await sleep(15000, undefined, { ref: false, signal })
      const found = pushConnection(child, this.connection)
      this.connection ??= found
      const now = performance.now()
      if (found !== this.connection && this.earliest <= now) {
        this.seen = true
        return this.spend(now)
      }
    }
  }
}

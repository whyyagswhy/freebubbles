import { readdirSync, readFileSync, readlinkSync } from 'node:fs'

const quietly = read => { try { return read() } catch { return undefined } }

// The engine says that it is connected for as long as it has a session, also without a network. What brings messages is its one
// connection to Apple's push service, on port 5223 (1467 in hex), so this looks for that in the lists of sockets that Linux keeps.
// If there are no such lists, or the engine only ever had other connections, it cannot tell and reports nothing missing.
export class Link {
  constructor(pid, proc = '/proc') {
    this.path = `${proc}/${pid}`
  }

  look(now = Date.now()) {
    const [v4, v6 = ''] = ['tcp', 'tcp6'].map(file => quietly(() => readFileSync(`${this.path}/net/${file}`, 'latin1')))
    const files = quietly(() => readdirSync(`${this.path}/fd`))
    if (v4 === undefined || !files) return this.missing = undefined
    const open = (v4 + v6).split('\n').map(line => line.trim().split(/\s+/)).filter(([, , , state]) => state === '01')
      .map(([, , remote, , , , , , , inode]) => ({ socket: `socket:[${inode}]`, push: remote.endsWith(':1467') }))
    if (open.some(({ socket }) => socket === this.socket)) return this.missing = undefined
    const own = new Set(files.map(file => quietly(() => readlinkSync(`${this.path}/fd/${file}`))))
    const mine = open.filter(({ socket }) => own.has(socket))
    const push = mine.find(connection => connection.push)
    if (push) this.socket = push.socket
    const lost = !push && (this.socket || !mine.length)
    this.missing = lost ? this.missing ?? now : undefined
  }
}

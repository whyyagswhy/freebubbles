import { closeSync, fstatSync, openSync, readSync, statSync } from 'node:fs'
import { join } from 'node:path'

const longestStart = 100

// The engine confirms a message that it cannot read to Apple, so Apple never sends it again, and it does not tell us.
// Only its log names the ID. Nothing else in the log is used, because it also has the text of messages.
export class ConfirmedLog {
  rest = ''

  constructor(state) {
    this.path = join(state, 'logs/java_rCURRENT.log')
    this.open()
    if (this.fd !== undefined) this.at = fstatSync(this.fd).size
  }

  open() {
    this.at = 0
    this.rest = ''
    try { this.fd = openSync(this.path, 'r') } catch { this.fd = undefined }
  }

  // The IDs of the messages that were confirmed since the last call.
  read() {
    const ids = new Set()
    if (this.fd === undefined) this.open()
    if (this.fd === undefined) return ids
    this.scan(ids)
    const file = statSync(this.path, { throwIfNoEntry: false })
    if (file && file.ino !== fstatSync(this.fd).ino) {
      this.scan(ids)
      this.close()
      this.open()
      if (this.fd !== undefined) this.scan(ids)
    }
    return ids
  }

  scan(ids) {
    const chunk = Buffer.alloc(65536)
    for (let size; (size = readSync(this.fd, chunk, 0, chunk.length, this.at)) > 0; this.at += size) {
      const text = this.rest + chunk.toString('latin1', 0, size)
      let done = 0
      for (const { 0: found, 1: id, index } of text.matchAll(/Certifying delivery for message ([0-9a-f-]{36}) /gi)) {
        ids.add(id.toUpperCase())
        done = index + found.length
      }
      this.rest = text.slice(Math.max(done, text.length - longestStart))
    }
  }

  close() {
    if (this.fd !== undefined) closeSync(this.fd)
    this.fd = undefined
  }
}

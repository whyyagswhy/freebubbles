import { execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { Problem } from './data.js'

const run = promisify(execFile)
const worker = fileURLToPath(new URL('photo-worker.js', import.meta.url))
let turn = Promise.resolve()

export async function shrink(path) {
  const mine = turn.then(() => run(process.execPath, [worker, path], { encoding: 'buffer', maxBuffer: 2 ** 20, timeout: 30000, env: {} }))
  turn = mine.catch(() => {})
  try {
    return { data: (await mine).stdout.toString('base64'), mimeType: 'image/jpeg' }
  } catch {
    throw new Problem('photo_unreadable', 'This photo could not be opened. It may be damaged or in a format that is not supported.')
  }
}

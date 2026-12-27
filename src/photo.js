import { execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { Problem } from './data.js'

const run = promisify(execFile)
const worker = fileURLToPath(new URL('photo-worker.js', import.meta.url))
let turn = Promise.resolve()

function convert(...paths) {
  // By default vips starts a thread for every processor of the host. Starting them takes longer than one photo gains.
  const mine = turn.then(() => run(process.execPath, [worker, ...paths],
    { encoding: 'buffer', maxBuffer: 2 ** 20, timeout: 30000, env: { VIPS_CONCURRENCY: '1' } }))
  turn = mine.catch(() => {})
  return mine
}

export const heicToJpeg = (source, target) => convert(source, target).then(() => true, () => false)

export async function shrink(path) {
  try {
    return { data: (await convert(path)).stdout.toString('base64'), mimeType: 'image/jpeg' }
  } catch {
    throw new Problem('photo_unreadable', 'This photo could not be opened. It may be damaged or in a format that is not supported.')
  }
}

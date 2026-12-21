import { chmodSync, constants, copyFileSync, existsSync, lstatSync, mkdirSync, realpathSync, statSync } from 'node:fs'
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from 'node:path'
import { check, directory } from './data.js'

export const sendLimit = 25 * 1024 ** 2
export const saveLimit = 100 * 1024 ** 2

const types = new Map(Object.entries({
  png: ['image/png', 'public.png'], jpg: ['image/jpeg', 'public.jpeg'], jpeg: ['image/jpeg', 'public.jpeg'],
  gif: ['image/gif', 'com.compuserve.gif'], heic: ['image/heic', 'public.heic'], webp: ['image/webp', 'org.webmproject.webp'],
  pdf: ['application/pdf', 'com.adobe.pdf'], txt: ['text/plain', 'public.plain-text'], csv: ['text/csv', 'public.comma-separated-values-text'],
  json: ['application/json', 'public.json'], zip: ['application/zip', 'public.zip-archive'],
  mp4: ['video/mp4', 'public.mpeg-4'], mov: ['video/quicktime', 'com.apple.quicktime-movie'],
  m4a: ['audio/mp4', 'public.mpeg-4-audio'], mp3: ['audio/mpeg', 'public.mp3']
}))

export function typeOf(name) {
  const [mime, uti] = types.get(extname(name).slice(1).toLowerCase()) ?? ['application/octet-stream', 'public.data']
  return { mime, uti }
}

function inside(root, path) {
  const from = relative(root, path)
  return from !== '' && from !== '..' && !from.startsWith('../') && !isAbsolute(from)
}

export function destination(out, local) {
  check(typeof out === 'string' && out.length > 0 && out.length <= 1024 && !out.includes('\0') && !out.includes('\\'),
    'invalid_path', 'Use a file path up to 1024 characters.')
  check(!out.split('/').includes('..'), 'unsafe_path', 'Paths cannot contain "..".')
  check(!out.endsWith('/') && !['.', '..'].includes(basename(out)), 'invalid_path', 'Name the file to create.')
  check(local || !isAbsolute(out), 'unsafe_path', 'Use a path relative to the downloads folder.')
  const root = local ? null : realpathSync(directory('downloads'))
  const path = local ? resolve(out) : join(root, out)
  const parent = dirname(path)
  if (!local) {
    let existing = parent
    while (!lstatSync(existing, { throwIfNoEntry: false })) existing = dirname(existing)
    const real = existsSync(existing) && realpathSync(existing)
    check(real === root || (real && inside(root, real)), 'unsafe_path', 'The destination must stay inside the downloads folder.')
    mkdirSync(parent, { recursive: true, mode: 0o700 })
  }
  let folder
  try {
    folder = realpathSync(parent)
  } catch {
    check(false, 'invalid_path', 'The destination folder must exist.')
  }
  check(statSync(folder).isDirectory() && (local || folder === root || inside(root, folder)),
    'unsafe_path', 'The destination must stay inside the downloads folder.')
  const target = join(folder, basename(path))
  check(!lstatSync(target, { throwIfNoEntry: false }), 'file_exists', 'That file already exists. Choose a new name.')
  return { target, shown: local ? target : relative(root, target) }
}

export function place(temp, target) {
  try {
    copyFileSync(temp, target, constants.COPYFILE_EXCL)
  } catch (error) {
    check(error.code !== 'EEXIST', 'file_exists', 'That file already exists. Choose a new name.')
    throw error
  }
  chmodSync(target, 0o600)
}

import { createHash, randomUUID } from 'node:crypto'
import {
  chmodSync, closeSync, constants, copyFileSync, existsSync, fstatSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, realpathSync, rmSync,
  statSync, writeFileSync
} from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, extname, isAbsolute, join, parse, relative } from 'node:path'
import { check, dataPath, directory, Problem } from './data.js'
import { sessionPath } from './engine.js'
import { heicToJpeg } from './photo.js'

export const sendLimit = 25 * 1024 ** 2
export const saveLimit = 100 * 1024 ** 2
// What a card sends or gets in one call. As text, with the rest of the call around it, it stays below what the server takes in a request
// (128 KiB) and below what Claude takes in an answer (about 150,000 characters).
export const partSize = 90 * 1024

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

// iCloud can list a file before its details, and an old export can lack its name. Then nobody knows what it is.
export function kindOf({ name, mime }) {
  const type = mime || (name && name !== '[attachment]' ? typeOf(name).mime : null)
  return type && (type.toLowerCase().startsWith('image/') ? 'photo' : 'file')
}

function inside(root, path) {
  const from = relative(root, path)
  return from !== '' && from !== '..' && !from.startsWith('../') && !isAbsolute(from)
}

const real = path => existsSync(path) ? realpathSync(path) : path

export function guardPrivate(path) {
  const target = real(path)
  const roots = [...['offline', 'demo', 'openbubbles', 'cloudflare'].map(dataPath), join(homedir(), '.freebubbles'), sessionPath()].map(real)
  check(inside(real(dataPath('openbubbles/attachments')), target) || !roots.some(root => root === target || inside(root, target)),
    'private_file', 'That path belongs to freebubbles itself. Choose another file.')
  const folder = dirname(target)
  check(!target.split('/').includes('.freebubbles') && !['store.sqlite', 'account.plist'].some(name => existsSync(join(folder, name))),
    'private_file', 'That folder belongs to another freebubbles account. Choose another file.')
}

export function loadFile(path, limit) {
  guardPrivate(path)
  const mebibytes = limit / 1024 ** 2
  const file = statSync(path, { throwIfNoEntry: false })
  check(file?.isFile() && file.size <= limit, 'invalid_file', `Use an existing regular file up to ${mebibytes} MiB.`)
  const bytes = readFileSync(path)
  check(bytes.length <= limit, 'invalid_file', `Use a file up to ${mebibytes} MiB.`)
  return { name: basename(path), digest: createHash('sha256').update(bytes).digest('hex'), bytes }
}

const entry = path => lstatSync(path, { throwIfNoEntry: false })

// iCloud can list a file without a name.
export function nameOf({ name, mime, uti }) {
  if (name?.trim()) return name
  const known = [...types]
  const [ext] = known.find(([, [type]]) => type === mime?.toLowerCase()) ?? known.find(([, [, type]]) => type === uti) ?? []
  return ext ? `file.${ext}` : 'file'
}

// Disks take 255 UTF-16 units in a name on macOS, and 255 bytes on Linux.
const nameSize = name => process.platform === 'darwin' ? name.length : Buffer.byteLength(name)

function fit(stem, number, ext, most = 255, size = nameSize) {
  if (size(stem + number + ext) <= most) return stem + number + ext
  // What follows the last dot of a long sentence is not a file type.
  if (size(ext) > 32) return fit(stem + ext, number, '', most, size)
  const room = most - size(number + ext)
  let short = ''
  for (const { segment } of new Intl.Segmenter().segment(stem)) {
    if (size(short + segment) > room) break
    short += segment
  }
  return (short || 'file') + number + ext
}

function* numbered(stem, number, ext) {
  yield fit(stem, number, ext)
  for (let n = 2; ; n++) yield fit(stem, `${number}-${n}`, ext)
}

function split(name) {
  const clean = basename(name.replaceAll('\\', '/').replaceAll('\0', '')) || 'file'
  return parse(['.', '..'].includes(clean) ? 'file' : clean)
}

function names(name) {
  const { name: stem, ext } = split(name)
  return numbered(stem, '', ext)
}

// For a disk that is not known here. A browser needs room for what it adds during a download: Chromium stops above 244.
export function portableName(name) {
  const { name: stem, ext } = split(name)
  return fit(stem, '', ext, 230, Buffer.byteLength)
}

// The number of a photo stays in the names beside it, also when they are cut. Otherwise two photos could get the same ones.
function namesBeside(path, extension) {
  const [, stem, number = ''] = parse(path).name.match(/^(.*?)(-\d{1,9})?$/s)
  return numbered(stem, number, extension)
}

const firstFree = (candidates, folder) => candidates.find(name => !entry(join(folder, name)))

export const freeName = (name, root = directory('downloads')) => firstFree(names(name), root)

export const stagedPath = (mode, id) => join(directory(join(mode, 'transfers')), id)

const isFolder = path => {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}

export function destination(out, name, canResume = () => false) {
  check(typeof out === 'string' && out.length > 0 && out.length <= 1024 && !out.includes('\0') && !out.includes('\\'),
    'invalid_path', 'Use a file path up to 1024 characters.')
  check(!out.split('/').includes('..'), 'unsafe_path', 'Paths cannot contain "..".')
  const absolute = isAbsolute(out)
  const root = realpathSync(directory('downloads'))
  const path = absolute ? out : join(root, out)
  if (isFolder(path)) return name && destination(`${out.replace(/\/+$/, '')}/${freeName(name, path)}`)
  check(!out.endsWith('/') && !['.', '..'].includes(basename(out)), 'invalid_path', 'Name the file to create.')
  const parent = dirname(path)
  if (!absolute) {
    let existing = parent
    while (!lstatSync(existing, { throwIfNoEntry: false })) existing = dirname(existing)
    const found = existsSync(existing) && realpathSync(existing)
    check(found === root || (found && inside(root, found)), 'unsafe_path', 'The destination must stay inside the downloads folder.')
    mkdirSync(parent, { recursive: true, mode: 0o700 })
  }
  let folder
  try {
    folder = realpathSync(parent)
  } catch {
    check(false, 'invalid_path', 'The destination folder must exist.')
  }
  check(statSync(folder).isDirectory() && (absolute || folder === root || inside(root, folder)),
    'unsafe_path', 'The destination must stay inside the downloads folder.')
  const target = join(folder, basename(path))
  guardPrivate(target)
  check(!absolute || inside(root, target) || !target.split('/').some(name => name.startsWith('.')), 'unsafe_path',
    'Files from messages cannot be saved to hidden files or folders. Leave out empty to use the downloads folder.')
  check(!entry(target) || canResume(target), 'file_exists', 'That file already exists. Choose a new name.')
  return target
}

export function placeBeside(temp, path, extension, resumed) {
  const folder = dirname(path)
  const there = join(folder, namesBeside(path, extension).next().value)
  if (resumed && sameBytes(there, temp)) return there
  const target = join(folder, firstFree(namesBeside(path, extension), folder))
  place(temp, target)
  return target
}

const isHeic = ({ name, mime }) => ['image/heic', 'image/heif'].includes(mime?.toLowerCase()) || /\.hei[cf]$/i.test(name ?? '')

export const makeJpeg = async (file, source, temp) => isHeic(file) && heicToJpeg(source, temp)

export function lacksJpeg(file, path) {
  const jpeg = namesBeside(path, '.jpg').find(name => name !== basename(path))
  return isHeic(file) && Boolean(entry(path)?.isFile()) && !entry(join(dirname(path), jpeg))
}

function sameBytes(path, temp) {
  if (!entry(path)?.isFile()) return false
  const files = []
  try {
    for (const name of [path, temp]) files.push(openSync(name, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK))
    const [there, wanted] = files.map(file => fstatSync(file))
    if (!there.isFile() || there.size !== wanted.size) return false
    const [found, expected] = [Buffer.alloc(2 ** 20), Buffer.alloc(2 ** 20)]
    for (;;) {
      const size = readSync(files[0], found)
      if (readSync(files[1], expected) !== size || !found.subarray(0, size).equals(expected.subarray(0, size))) return false
      if (!size) return true
    }
  } catch {
    return false
  } finally {
    files.forEach(file => closeSync(file))
  }
}

// A save that was killed can leave a HEIC photo without its JPEG. A name or a size can match by chance, so only the same bytes count.
// The folder of target is already checked. With a name, this also looks at the names that were taken before target.
export function unfinishedPhoto(file, temp, target, name) {
  for (const candidate of name ? names(name) : [basename(target)]) {
    const path = join(dirname(target), candidate)
    if (!entry(path)) return
    if (lacksJpeg(file, path) && sameBytes(path, temp)) return path
  }
}

function linked(ready, target) {
  try {
    linkSync(ready, target)
    return true
  } catch (error) {
    if (['ENOTSUP', 'EOPNOTSUPP', 'EPERM', 'ENOSYS'].includes(error.code)) return false
    throw error
  }
}

// For disks without hard links, such as exFAT. A rename could replace a file that another program just put there, and a removal
// after a failure could delete it. Writing to the file opened here does neither, but a save that ends halfway leaves an incomplete file.
function writeInPlace(temp, target) {
  const to = openSync(target, 'wx', 0o600)
  try {
    const from = openSync(temp)
    try {
      const bytes = Buffer.alloc(2 ** 20)
      for (let size; (size = readSync(from, bytes));) writeFileSync(to, bytes.subarray(0, size))
    } finally {
      closeSync(from)
      closeSync(to)
    }
  } catch {
    throw new Problem('save_incomplete', 'The disk stopped the save, so the new file can be incomplete. Check the folder before you save again.')
  }
}

// The copy can end halfway, so the file only gets its name once it is complete.
export function place(temp, target) {
  const ready = join(dirname(target), `.freebubbles-${randomUUID()}.part`)
  chmodSync(temp, 0o600)
  try {
    copyFileSync(temp, ready, constants.COPYFILE_EXCL)
    if (linked(ready, target)) return
    rmSync(ready)
    writeInPlace(temp, target)
  } catch (error) {
    check(error.code !== 'EEXIST', 'file_exists', 'That file already exists. Choose a new name.')
    throw error
  } finally {
    rmSync(ready, { force: true })
  }
}

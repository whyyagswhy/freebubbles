import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { copyFileSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { crc32, deflateSync } from 'node:zlib'
import { cli, connect, isolate, owner, service } from './support.js'

function noisePng(width, height, pixels = randomBytes) {
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type), data])
    const size = Buffer.alloc(4)
    size.writeUInt32BE(data.length)
    const sum = Buffer.alloc(4)
    sum.writeUInt32BE(crc32(body))
    return Buffer.concat([size, body, sum])
  }
  const header = Buffer.from([0, 0, 0, 0, 0, 0, 0, 0, 8, 2, 0, 0, 0])
  header.writeUInt32BE(width)
  header.writeUInt32BE(height, 4)
  const rows = Buffer.concat(Array.from({ length: height }, () => Buffer.concat([Buffer.from([0]), pixels(width * 3)])))
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', header), chunk('IDAT', deflateSync(rows, { level: 1 })), chunk('IEND', Buffer.alloc(0))])
}

function jpegSize(bytes) {
  assert.equal(bytes.readUInt16BE(0), 0xffd8)
  for (let at = 2; ; at += 2 + bytes.readUInt16BE(at + 2)) {
    if ([0xc0, 0xc2].includes(bytes[at + 1])) return [bytes.readUInt16BE(at + 7), bytes.readUInt16BE(at + 5)]
  }
}

test('a remote client sees a photo as a small image and nothing else as one', { timeout: 60000 }, async t => {
  const home = isolate(t)
  const { resource } = await service(t)
  const { call } = await connect(t, resource, readFileSync(join(home, 'demo/read.token'), 'utf8'))
  const demo = (...args) => cli('--mode', 'demo', ...args)
  function sent(name, write) {
    const path = join(home, name)
    write(path)
    const { request_id } = demo('send', 'picnic', '--file', path)
    owner('approve', request_id)
    return demo('request', request_id).message
  }
  const heic = sent('IMG_1.HEIC', path => copyFileSync('test/photo.heic', path))
  const seen = await call('view_photo', { message: heic })
  assert.equal(seen.result.name, 'IMG_1.HEIC')
  assert.equal(seen.result.image, undefined)
  assert.deepEqual([seen.content[1].type, seen.content[1].mimeType], ['image', 'image/jpeg'])
  assert.deepEqual(jpegSize(Buffer.from(seen.content[1].data, 'base64')), [64, 48])

  const large = await call('view_photo', { message: sent('noise.png', path => writeFileSync(path, noisePng(1500, 900))) })
  assert.ok(JSON.stringify(large.content).length < 150000)
  const [width, height] = jpegSize(Buffer.from(large.content[1].data, 'base64'))
  assert.ok(width <= 1500 && Math.abs(width / height - 5 / 3) < 0.02)

  const error = async (name, bytes, part) => (await call('view_photo', { message: sent(name, path => writeFileSync(path, bytes)), part })).result.error.code
  assert.equal(await error('notes.txt', 'hi'), 'not_a_photo')
  assert.equal(await error('broken.jpg', 'not a photo'), 'photo_unreadable')
  assert.equal(await error('one.png', noisePng(2, 2), 3), 'unknown_attachment')
})

test('when memory is low a large photo fits the one-thread memory budget', { timeout: 60000 }, t => {
  const path = join(isolate(t), 'large.png')
  writeFileSync(path, noisePng(4000, 3000, Buffer.alloc))
  const measure = (env, ...args) => {
    const { status, stdout, stderr } = spawnSync('python3', ['-c', `import resource, subprocess, sys
photo = subprocess.run(sys.argv[1:], capture_output=True, check=True).stdout
print(resource.getrusage(resource.RUSAGE_CHILDREN).ru_maxrss, photo.hex())`, process.execPath, ...args], { encoding: 'utf8', env: { ...process.env, ...env } })
    assert.equal(status, 0, stderr)
    const [peak, photo] = stdout.trim().split(' ')
    return { peak: Number(peak), photo }
  }
  const view = `import { shrink } from './src/photo.js'
process.availableMemory = () => Number(process.argv[2])
process.stdout.write(Buffer.from((await shrink(process.argv[1])).data, 'base64'))`
  const [seen, roomy] = [512 * 1024 ** 2, 8 * 1024 ** 3].map(memory => measure({}, '--input-type=module', '-e', view, path, String(memory)))
  const single = measure({ VIPS_CONCURRENCY: '1' }, 'src/photo-worker.js', path)
  assert.deepEqual(jpegSize(Buffer.from(seen.photo, 'hex')), [1568, 1176])
  assert.equal(seen.photo, single.photo)
  assert.ok(seen.peak < single.peak * 1.12, `${seen.peak} against ${single.peak} with one thread`)
  assert.equal(roomy.photo, single.photo)
  assert.ok(roomy.peak < single.peak * 1.12, `${roomy.peak} against ${single.peak} with one thread and more memory`)
})

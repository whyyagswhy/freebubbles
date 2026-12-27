import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync, truncateSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { Client } from '@modelcontextprotocol/client'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'
import Vips from 'wasm-vips'
import { saveAccess } from '../src/access.js'
import { cli, liveFixture } from './support.js'

test('local MCP sends a phone-sized JPEG unchanged and rejects invalid files before upload', { timeout: 20000 }, async t => {
  for (const key of Object.keys(process.env)) {
    if (key.startsWith('FAKE_')) delete process.env[key]
  }
  const home = liveFixture(t)
  process.env.FREEBUBBLES_ENGINE = join(home, '.freebubbles/engine')
  const log = process.env.FAKE_REQUESTS = join(home, 'requests.ndjson')
  assert.equal(cli('setup', '--no-contacts', '--no-history').connected, true)
  saveAccess('openbubbles', 'send')

  const width = 4032
  const height = 3024
  const raw = Buffer.alloc(width * height * 3)
  let noise = 20261225
  for (let y = 0, i = 0; y < height; y++) {
    for (let x = 0; x < width; x++, i += 3) {
      noise = (Math.imul(noise, 1664525) + 1013904223) >>> 0
      const grain = noise >>> 26
      raw[i] = 32 + ((x >> 4) & 127) + grain
      raw[i + 1] = 64 + ((y >> 4) & 127) + (grain >> 1)
      raw[i + 2] = 96 + (((x + y) >> 5) & 63) + (grain >> 2)
    }
  }
  const photo = join(home, 'IMG_1200.jpg')
  const vips = await Vips({ dynamicLibraries: [] })
  const image = vips.Image.newFromMemory(raw, width, height, 3, 'uchar').copy({ interpretation: 'srgb' })
  const bytes = image.jpegsaveBuffer({ Q: 92, keep: 'none' })
  writeFileSync(photo, bytes)
  const size = bytes.length
  assert.ok(size > 1024 ** 2 && size < 25 * 1024 ** 2, `${size} bytes`)
  const original = createHash('sha256').update(readFileSync(photo)).digest('hex')

  const client = new Client({ name: 'local-photo-fixture', version: '1' }, { versionNegotiation: { mode: 'legacy' } })
  t.after(() => client.close())
  await client.connect(new StdioClientTransport({
    command: 'bin/freebubbles', args: ['mcp', '--mode', 'live'], env: { ...process.env }, stderr: 'inherit'
  }))
  const send = async path => {
    const reply = await client.callTool({ name: 'send_message',
      arguments: { to: 'friend@example.invalid', files: [path] } })
    return [Boolean(reply.isError), JSON.parse(reply.content[0].text)]
  }
  const requests = () => readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line))
  const effects = () => requests().filter(row => ['upload', 'upload-bytes', 'push'].includes(row.method))
  const [failed, sent] = await send(photo)
  assert.equal(failed, false, JSON.stringify(sent))
  assert.equal(sent.state, 'sent')
  const recorded = effects()
  assert.equal(recorded.length, 3)
  const [upload, observed, push] = recorded
  assert.deepEqual([upload.method, upload.name, upload.mime, upload.uti], ['upload', 'IMG_1200.jpg', 'image/jpeg', 'public.jpeg'])
  assert.deepEqual(observed, { method: 'upload-bytes', sha256: original, mode: 0o600 })
  assert.deepEqual([push.method, push.uuid, push.participants, push.parts.map(part => part.type)],
    ['push', sent.message, ['mailto:friend@example.invalid'], ['attachment']])

  const big = join(home, 'oversize.jpg')
  writeFileSync(big, '')
  truncateSync(big, 25 * 1024 ** 2 + 1)
  for (const path of [join(home, 'missing.jpg'), big, 'https://example.invalid/photo.jpg']) {
    const [isError, result] = await send(path)
    assert.deepEqual([isError, result.error?.code], [true, 'invalid_file'])
  }
  assert.deepEqual(effects(), recorded)
  t.diagnostic(`${width}x${height} JPEG, ${size} bytes, input and fake engine SHA-256 ${original}; one push; three rejected inputs`)
})

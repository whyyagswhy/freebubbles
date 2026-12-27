import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { spawnSync } from 'node:child_process'
import { createServer } from 'node:http'
import { once } from 'node:events'
import assert from 'node:assert/strict'
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { localApplication } from '../src/server.js'
import { openDatabase } from '../src/data.js'
import { openProvider } from '../src/provider.js'

const homes = []
process.on('exit', () => {
  for (const home of homes) rmSync(home, { recursive: true, force: true, maxRetries: 5 })
})

export function isolate() {
  const home = mkdtempSync(join(tmpdir(), 'bubbles-'))
  homes.push(home)
  delete process.env.DISPLAY
  delete process.env.WAYLAND_DISPLAY
  process.env.HOME = home
  process.env.FREEBUBBLES_HOME = home
  return home
}

export function liveFixture(t) {
  const home = isolate(t)
  const { PATH } = process.env
  writeFileSync(join(home, 'systemctl'), '#!/bin/sh\nexit 1\n', { mode: 0o700 })
  process.env.PATH = `${home}:${PATH}`
  const root = join(home, '.freebubbles')
  const bin = join(root, 'engine/OpenBubbles/lib/runtime/bin')
  mkdirSync(bin, { recursive: true })
  mkdirSync(join(root, 'state'), { mode: 0o700 })
  writeFileSync(join(root, 'state/account.plist'), '', { mode: 0o600 })
  mkdirSync(join(root, 'engine/OpenBubbles/lib/app'))
  writeFileSync(join(root, 'engine/OpenBubbles/lib/app/backend-jvm.jar'), '')
  copyFileSync('engine/daemon.jar', join(root, 'engine/daemon.jar'))
  copyFileSync('test/fake-engine.mjs', join(bin, 'java'))
  chmodSync(join(bin, 'java'), 0o700)
  t.after(() => {
    process.env.PATH = PATH
    for (const name of Object.keys(process.env)) if (name.startsWith('FAKE_')) delete process.env[name]
  })
  return home
}

// For NODE_OPTIONS: a user ID without an entry in the user database, as in a container that runs with an arbitrary one.
export const withoutAccount = `--import data:text/javascript,${encodeURIComponent(`
  import os from 'node:os'
  import { syncBuiltinESMExports } from 'node:module'
  os.userInfo = () => {
    throw Object.assign(new Error('A system error occurred: uv_os_get_passwd returned ENOENT (no such file or directory)'),
      { code: 'ERR_SYSTEM_ERROR', info: { errno: -2, code: 'ENOENT', message: 'no such file or directory', syscall: 'uv_os_get_passwd' } })
  }
  syncBuiltinESMExports()
`)}`

export function cli(...args) {
  const child = spawnSync('bin/freebubbles', ['--json', ...args], { encoding: 'utf8', timeout: 10000 })
  const result = JSON.parse(child.stdout)
  assert.equal(child.status, result.error ? 1 : 0)
  return result
}

export function stored(id, mode = 'live') {
  const provider = openProvider(mode)
  try {
    return provider.message(provider.locate(id))
  } finally {
    provider.db.close()
  }
}

export function storedEvents(kind) {
  const db = openDatabase('openbubbles')
  try {
    return db.prepare('SELECT * FROM events WHERE kind=? OR ? IS NULL ORDER BY seq').all(kind ?? null, kind ?? null)
      .map(event => ({ ...event, data: JSON.parse(event.data) }))
  } finally {
    db.close()
  }
}

export function owner(command, id, answer = command === 'deny' ? 'n' : 'y') {
  const child = spawnSync('python3', ['test/terminal.py', command, id, answer], {
    timeout: 10000, encoding: 'utf8'
  })
  assert.equal(child.status, ['y', 'n'].includes(answer) ? 0 : 1, child.stdout + child.stderr)
  return child.stdout
}

export async function service(t, { mode = 'demo', write = true, shared } = {}) {
  const provider = shared ?? openProvider(mode)
  const listener = createServer()
  listener.keepAliveTimeout = 120000
  listener.listen(0, '127.0.0.1')
  await once(listener, 'listening')
  const port = listener.address().port
  const origin = `http://127.0.0.1:${port}`
  t.after(() => {
    listener.close()
    if (!shared) provider.db.close()
  })
  listener.on('request', localApplication(provider, origin, write))
  return { port, origin, resource: origin + '/mcp' }
}

export async function connect(t, url, token, mode = 'legacy', request = fetch) {
  const client = new Client({ name: 'headless-client', version: '1' }, { versionNegotiation: { mode } })
  const transport = new StreamableHTTPClientTransport(new URL(url), {
    fetch: request,
    requestInit: { headers: { Authorization: `Bearer ${token}` } }
  })
  t.after(() => client.close())
  await client.connect(transport)
  const call = async (name, args = {}) => {
    const response = await client.callTool({ name, arguments: args })
    return { ...response, result: JSON.parse(response.content[0].text) }
  }
  return { client, call }
}

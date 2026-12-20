import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { cli, isolate } from './support.js'

test('rejects unsupported Node before loading the CLI', t => {
  const home = isolate(t)
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
    Object.defineProperty(process.versions, 'node', { value: '24.12.0' })
    process.argv = ['node', 'bin/freebubbles', '--json', 'doctor']
    await import('./bin/freebubbles')
  `], { encoding: 'utf8' })
  assert.equal(JSON.parse(child.stdout).error?.code, 'node_too_old')
  assert.equal(child.status, 1)
  assert.equal(existsSync(join(home, 'offline')), false)
})

test('old Node accepts --help before or after a command without opening a store', t => {
  const home = isolate(t)
  const run = (...args) => spawnSync(process.execPath, ['--input-type=module', '-e', `
    Object.defineProperty(process.versions, 'node', { value: '22.0.0' })
    process.argv.splice(1, 0, 'bin/freebubbles')
    await import('./bin/freebubbles')
  `, '--', ...args], { encoding: 'utf8' })
  for (const args of [['--help', 'demo'], ['demo', '--help'], ['--json', '--help']]) {
    const child = run(...args)
    assert.equal(child.status, 0, child.stdout)
    assert.match(child.stdout, /^freebubbles .*COMMAND/)
  }
  const positional = run('--json', 'doctor', '--', '--help')
  assert.equal(positional.status, 1)
  assert.equal(JSON.parse(positional.stdout).error.code, 'node_too_old')
  assert.equal(existsSync(join(home, 'offline')), false)
  assert.equal(existsSync(join(home, 'demo')), false)
})

test('doctor initializes offline storage and reports display environment', t => {
  const home = isolate(t)
  const status = cli('doctor')
  assert.equal(status.headless, true)
  assert.equal(status.database, 'ok')
  assert.equal(status.live, false)
  assert.equal(existsSync(join(home, 'offline/store.sqlite')), true)
  for (const key of ['DISPLAY', 'WAYLAND_DISPLAY']) {
    process.env[key] = 'test-display'
    assert.equal(cli('doctor').headless, false)
    delete process.env[key]
  }
  const db = new DatabaseSync(join(home, 'offline/store.sqlite'))
  db.exec('CREATE TABLE broken(n CHECK(n > 0)); PRAGMA ignore_check_constraints=ON; INSERT INTO broken VALUES(-1)')
  db.close()
  assert.equal(cli('doctor').error.code, 'database_check_failed')
})

test('probe requires an existing token for the selected mode and scope', t => {
  const home = isolate(t)
  for (const [mode, scope] of [['offline', 'read'], ['demo', 'write']]) {
    const result = cli('--mode', mode, 'probe', ...(scope === 'write' ? ['--allow-write'] : []))
    assert.equal(result.error.code, 'no_token')
    assert.equal(existsSync(join(home, mode, scope + '.token')), false)
  }
})

test('snapshot errors identify the source without disclosing its contents', t => {
  const home = isolate(t)
  const path = join(home, 'private-example.db')
  const missing = cli('import-db', path).error
  assert.equal(missing.code, 'invalid_snapshot')
  assert.equal(existsSync(path), false)
  writeFileSync(path, 'private-example text not SQLite')
  const invalid = cli('import-db', path).error
  assert.equal(invalid.code, 'invalid_snapshot')
  assert.doesNotMatch(invalid.message, /private-example|port\b/)
  assert.equal(readFileSync(path, 'utf8'), 'private-example text not SQLite')
  const other = join(home, 'other.db')
  const db = new DatabaseSync(other)
  db.exec('CREATE TABLE message(id)')
  db.close()
  assert.equal(cli('import-db', other).error.code, 'invalid_snapshot')
})

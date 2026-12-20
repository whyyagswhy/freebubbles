import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { isolate, liveFixture } from './support.js'

function setup(platform, args, init = '', env = {}) {
  return spawnSync(process.execPath, ['--input-type=module', '-e', `
    Object.defineProperty(process, 'platform', { value: '${platform}' })
    ${init}
    await import('./bin/freebubbles')
  `, 'bin/freebubbles', 'setup', ...args], { env: { ...process.env, ...env }, encoding: 'utf8', timeout: 8000 })
}

const stubReader = `
  import cp from 'node:child_process'
  import { syncBuiltinESMExports } from 'node:module'
  cp.execFileSync = (_, args) => {
    process.stderr.write(args.includes('-I') ? 'isolated' : 'normal')
    throw Error('test reader')
  }
  syncBuiltinESMExports()
`

test('Mac setup requires explicit hardware export and never offers a local sign-in', t => {
  const home = isolate(t)
  const child = setup('darwin', ['--json'], stubReader)
  assert.equal(child.status, 0)
  assert.match(JSON.parse(child.stdout).next, /freebubbles setup --hardware-only/)
  assert.doesNotMatch(child.stderr, /isolated|normal/)
  assert.equal(existsSync(join(home, '.freebubbles')), false)
  assert.equal(JSON.parse(setup('darwin', ['--json', '--hardware-only', '--contacts'], stubReader).stdout).error.code, 'usage')
})

test('Mac export isolates the Python interpreter', t => {
  isolate(t)
  const child = setup('darwin', ['--hardware-only', '--json'], stubReader)
  assert.equal(JSON.parse(child.stdout).error.code, 'hardware_failed')
  assert.match(child.stderr, /isolated/)
})

function enroll(t, state) {
  const home = liveFixture(t)
  rmSync(join(home, '.freebubbles/state/account.plist'))
  const init = `
    import { PassThrough } from 'node:stream'
    const input = new PassThrough()
    input.isTTY = true
    Object.defineProperty(process, 'stdin', { value: input })
    const write = process.stdout.write.bind(process.stdout)
    process.stdout.write = (data, ...args) => {
      if (String(data).endsWith(': ')) setImmediate(() => input.write('x\\n'))
      return write(data, ...args)
    }
  `
  return setup('linux', ['--no-history', '--no-contacts'], init, { FAKE_ENROLL: state })
}

test('Linux setup points to the installed Mac command and retains the first events', t => {
  const child = enroll(t, 'done')
  assert.equal(child.status, 0)
  assert.match(child.stdout, /"messages": 2/)
  assert.match(child.stdout, /freebubbles setup --hardware-only/)
  assert.doesNotMatch(child.stdout, /npx/)
})

test('a switch to SMS during setup explains the next step', t => {
  const child = enroll(t, 'needs_2fa')
  assert.equal(child.status, 1)
  assert.match(child.stdout, /SMS/)
})

test('setup refreshes a missing runtime even when the adapter matches', t => {
  const home = liveFixture(t)
  const java = join(home, '.freebubbles/engine/OpenBubbles/lib/runtime/bin/java')
  chmodSync(java, 0o600)
  writeFileSync(join(home, 'bash'), `#!/bin/sh
echo "$2" > "$HOME/action"
exit 1
`, { mode: 0o700 })
  const result = setup('linux', ['--json'], '', { PATH: home + ':' + process.env.PATH })
  const error = JSON.parse(result.stdout).error
  assert.equal(error.code, 'build_failed')
  assert.match(error.message, /network/)
  assert.equal(readFileSync(join(home, 'action'), 'utf8').trim(), '--refresh')
})

test('a missing saved session points at the actual setup command', t => {
  const home = liveFixture(t)
  const result = setup('linux', ['--json', '--no-contacts'], '', { FAKE_FAILURE: 'not_signed_in' })
  const error = JSON.parse(result.stdout).error
  assert.equal(error.code, 'not_signed_in')
  assert.match(error.message, /freebubbles setup/)
  assert.doesNotMatch(error.message, /Sign in with OpenBubbles/)
})

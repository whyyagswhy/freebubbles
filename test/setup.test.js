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

function enroll(t, state, args = ['--no-history', '--no-contacts'], env = {}) {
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
  return setup('linux', args, init, { FAKE_ENROLL: state, ...env })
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

test('sign-in joins iCloud Keychain and says where the private passcode lives', t => {
  const child = enroll(t, 'done', ['--no-history', '--no-contacts'], { FAKE_KEYCHAIN: 'joined' })
  assert.equal(child.status, 0)
  assert.match(child.stdout, /joins this box to iCloud Keychain/)
  assert.match(child.stdout, /joined iCloud Keychain\. Its new device passcode is in .*keychain-passcode \(owner-only\)/)
  assert.match(child.stdout, /"keychain": "joined"/)
})

test('a sign-in that cannot join iCloud Keychain skips the history import and points to unlock', t => {
  const child = enroll(t, 'done', ['--history', '--no-contacts'], { FAKE_KEYCHAIN: 'needs_unlock', FAKE_FULL: '1' })
  assert.equal(child.status, 0)
  assert.match(child.stdout, /could not join iCloud Keychain by itself/)
  assert.match(child.stdout, /"keychain": "needs_unlock"/)
  assert.doesNotMatch(child.stdout, /imported_messages/)
  assert.match(child.stdout, /freebubbles history unlock/)
})

test('a failed automatic join reports a safe reason once and the owner-only next step', t => {
  const child = enroll(t, 'done', ['--history', '--no-contacts'], { FAKE_KEYCHAIN: 'needs_unlock', FAKE_KEYCHAIN_REASON: 'circle_over' })
  assert.equal(child.status, 0)
  assert.match(child.stdout, /could not join iCloud Keychain by itself \(reason: circle_over\)\. .*an agent cannot type the device passcode/)
  const result = JSON.parse(child.stdout.slice(child.stdout.indexOf('\n{') + 1))
  assert.equal(result.keychain, 'needs_unlock')
  assert.equal(result.keychain_reason, 'circle_over')
  assert.equal(result.keychain_via, 'circle')
  assert.equal(result.history, 'locked')
  assert.match(result.history_next, /freebubbles history unlock in a private terminal, then freebubbles history import/)

  const unsafe = enroll(t, 'done', ['--no-history', '--no-contacts'], { FAKE_KEYCHAIN: 'needs_unlock', FAKE_KEYCHAIN_REASON: 'sent to +15551234567' })
  assert.equal(unsafe.status, 0)
  assert.doesNotMatch(unsafe.stdout, /15551234567|reason/)
})

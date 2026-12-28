import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { isolate, liveFixture, stored } from './support.js'

const setup = (platform, args, ...rest) => run(platform, ['setup', ...args], ...rest)

const entry = (platform, init = '') => ['--input-type=module', '-e', `
  Object.defineProperty(process, 'platform', { value: '${platform}' })
  ${init}
  await import('./bin/freebubbles')
`, 'bin/freebubbles']

function run(platform, args, init = '', env = {}) {
  return spawnSync(process.execPath, [...entry(platform, init), ...args],
    { env: { ...process.env, ...env }, encoding: 'utf8', timeout: 8000 })
}

const accessPrompt = 'Type send, ask or read. Enter means ask: '

const ownerSetup = (...answers) => terminalSetup(answers.map(answer => [accessPrompt, answer]))

function terminalSetup(steps) {
  const child = spawnSync('python3', ['test/drive.py', JSON.stringify(steps), process.execPath, ...entry('linux'),
    'setup', '--no-history', '--no-contacts'], { encoding: 'utf8', timeout: 8000 })
  if (child.error) throw child.error
  return child
}

test('the code from the Mac never shows in the terminal, however it is pasted', t => {
  const code = 'T0FCc3ludGhldGlj'
  const prompt = 'Paste the activation code from your Mac: '
  const rest = [['Apple ID email: ', 'me@example.invalid'], ['Apple ID password (hidden): ', 'synthetic-password']]
  const secrets = /T0FC[^.]|c3lud|half-code|synthetic-password/
  for (const pasted of [code, `\x1b[200~${code}\x1b[201~`, `x\x1b[D\x1b[3~ ${code} `, `${code}\n${code}`]) {
    const home = liveFixture(t)
    rmSync(join(home, '.freebubbles/state/account.plist'))
    process.env.FAKE_ENROLL = 'done'
    const child = terminalSetup([[accessPrompt, ''], [prompt, 'half-code'], [prompt, pasted], ...rest])
    assert.equal(child.status, 0, child.stdout)
    assert.doesNotMatch(child.stdout, secrets)
    assert.match(child.stdout, /not the whole code[^]*Code received\./)
    assert.equal(readFileSync(join(home, '.freebubbles/state/activation-code'), 'utf8'), code + '\n')
  }
  for (const stop of ['half-code\x03', null, '']) {
    const home = liveFixture(t)
    rmSync(join(home, '.freebubbles/state/account.plist'))
    const child = terminalSetup([[accessPrompt, ''], [prompt, stop]])
    assert.equal(child.status, 1, child.stdout)
    assert.match(child.stdout, /^cancelled: (Stopped|Nothing changed)\./m)
    assert.doesNotMatch(child.stdout, secrets)
    assert.equal(existsSync(join(home, '.freebubbles/state/activation-code')), false)
  }
})

test('setup puts send first and lets the owner correct an unknown access choice', t => {
  const home = liveFixture(t)
  const child = ownerSetup('typo', ' SeNd ')
  assert.equal(child.status, 0, child.stdout)
  assert.match(child.stdout, /send\s+Read and send without asking[^]*ask\s+Read and ask[^]*read\s+Read only/)
  assert.match(child.stdout, /reactions, typing, and marking chats as read/)
  assert.equal(readFileSync(join(home, 'openbubbles/access'), 'utf8'), 'send\n')

  const again = ownerSetup()
  assert.equal(again.status, 0, again.stdout)
  assert.ok(!again.stdout.includes(accessPrompt))
  assert.equal(readFileSync(join(home, 'openbubbles/access'), 'utf8'), 'send\n')
})

for (const [input, saved] of [['', 'ask'], ['ask', 'ask'], ['read', 'read']]) {
  test(`setup saves ${saved} when the owner chooses ${input || 'Enter'}`, t => {
    const home = liveFixture(t)
    const child = ownerSetup(input)
    assert.equal(child.status, 0, child.stdout)
    assert.equal(readFileSync(join(home, 'openbubbles/access'), 'utf8'), saved + '\n')
  })
}

for (const answers of [[null], ['typo', null]]) {
  test(`EOF ${answers.length === 1 ? 'at the choice' : 'after a typo'} stops setup without saving access`, t => {
    const home = liveFixture(t)
    const child = ownerSetup(...answers)
    assert.equal(child.status, 1, child.stdout)
    assert.match(child.stdout, /cancelled: Stopped\./)
    assert.equal(existsSync(join(home, 'openbubbles/access')), false)
  })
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

test('Mac setup points to mac-code and never offers a local sign-in', t => {
  const home = isolate(t)
  const child = setup('darwin', ['--json'], stubReader)
  assert.equal(child.status, 0)
  assert.match(JSON.parse(child.stdout).next, /install\.sh \| bash -s -- mac-code/)
  assert.doesNotMatch(child.stderr, /isolated|normal/)
  assert.equal(existsSync(join(home, '.freebubbles')), false)
})

test('Mac export isolates the Python interpreter', t => {
  isolate(t)
  for (const args of [['mac-code', '--json'], ['setup', '--hardware-only', '--json']]) {
    const child = run('darwin', args, stubReader)
    assert.equal(JSON.parse(child.stdout).error.code, 'hardware_failed')
    assert.match(child.stderr, /isolated/)
  }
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
      const answers = { Type: '', Paste: 'T0FCx', Passcode: '246810', Device: '1' }
      if (String(data).endsWith(': ')) setImmediate(() => input.write((answers[/[A-Z]\\w+/.exec(data)?.[0]] ?? 'x') + '\\n'))
      return write(data, ...args)
    }
  `
  return setup('linux', args, init, { FAKE_ENROLL: state, ...env })
}

test('Linux setup shows the one Mac command and retains the first events', t => {
  const child = enroll(t, 'done')
  assert.equal(child.status, 0, child.stdout)
  assert.match(child.stdout, /install\.sh \| bash -s -- mac-code/)
  assert.deepEqual([stored('first').id, stored('during-setup').id], ['first', 'during-setup'])
})

test('status without a user service gives a foreground command when setsid is unavailable', t => {
  const home = liveFixture(t)
  symlinkSync(process.execPath, join(home, 'node'))
  const next = (command = 'status') => {
    const child = run('linux', [command, '--json'], '', { PATH: home })
    assert.equal(child.status, 0, child.stdout + child.stderr)
    const result = JSON.parse(child.stdout)
    assert.equal(result.connected, true)
    return result.next
  }
  const foreground = next('setup')
  assert.equal(next(), foreground)
  assert.match(foreground, /freebubbles wait --follow .*\/dev\/null$/)
  assert.match(foreground, /keep .*terminal open/i)
  assert.match(foreground, /messages stop when the command exits/i)
  assert.doesNotMatch(foreground, /setsid |2>&1| &$/)

  const setsid = join(home, 'setsid')
  writeFileSync(setsid, '#!/bin/sh\nexit 1\n', { mode: 0o600 })
  assert.equal(next(), foreground)
  chmodSync(setsid, 0o700)
  assert.match(next(), /setsid freebubbles wait --follow .* &$/)
})

test('interactive onboarding says when iCloud returns no names', t => {
  const child = enroll(t, 'done', [], { FAKE_EMPTY: '1' })
  assert.equal(child.status, 0, child.stdout)
  assert.match(child.stdout, /^Contact import: iCloud returned no contact names\./m)
  assert.match(child.stdout, /Use an exact chat ID from freebubbles chats/)
  assert.match(child.stdout, /Check iCloud Contacts for the same Apple Account before refreshing/)
  assert.match(child.stdout, /refresh replaces local contacts/)
  assert.doesNotMatch(child.stdout, /freebubbles setup --contacts/)
})

test('setup distinguishes skipping names from an empty or successful import', t => {
  const home = liveFixture(t)
  const log = join(home, 'requests')
  const get = (...args) => {
    const child = setup('linux', ['--json', ...args], '', { FAKE_LOG: log, FAKE_EMPTY: '1' })
    assert.equal(child.status, 0, child.stdout)
    return JSON.parse(child.stdout)
  }
  const skipped = get()
  assert.equal(skipped.connected, true)
  assert.equal(skipped.imported_contacts, 0)
  assert.equal(skipped.contact_import.status, 'skipped')
  assert.match(skipped.contact_import.message, /not attempted/)
  assert.doesNotMatch(readFileSync(log, 'utf8'), /contacts-sync/)

  const normal = setup('linux', [], '', { FAKE_LOG: log, FAKE_EMPTY: '1' })
  assert.equal(normal.status, 0, normal.stdout)
  assert.match(normal.stdout, /^Contact import: not attempted\./m)
  assert.doesNotMatch(normal.stdout, /iCloud returned no contact names/)
  assert.doesNotMatch(readFileSync(log, 'utf8'), /contacts-sync/)

  const empty = get('--contacts')
  assert.equal(empty.connected, true)
  assert.equal(empty.imported_contacts, 0)
  assert.equal(empty.contact_import.status, 'empty')
  assert.match(empty.contact_import.message, /iCloud returned no contact names/)
  assert.match(empty.contact_import.message, /exact chat ID/)
  assert.match(empty.contact_import.message, /check iCloud Contacts|Check iCloud Contacts/)
  assert.equal(readFileSync(log, 'utf8').match(/contacts-sync/g).length, 1)

  const filled = setup('linux', ['--json', '--contacts'])
  assert.equal(filled.status, 0, filled.stdout)
  assert.equal(JSON.parse(filled.stdout).imported_contacts, 2)
  assert.equal(JSON.parse(filled.stdout).contact_import.status, 'imported')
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

test('a sign-in that joins iCloud Keychain asks for no passcode and imports old messages later', t => {
  const child = enroll(t, 'done', ['--no-contacts'], { FAKE_KEYCHAIN: 'joined' })
  assert.equal(child.status, 0, child.stdout)
  assert.doesNotMatch(child.stdout, /Passcode/)
  assert.match(child.stdout, /^Old messages: waiting$/m)
})

test('setup opens locked old messages itself, or says why it could not', t => {
  const opened = enroll(t, 'done', ['--no-contacts'], { FAKE_KEYCHAIN: 'needs_unlock' })
  assert.equal(opened.status, 0, opened.stdout)
  assert.match(opened.stdout, /Passcode for Test/)
  assert.doesNotMatch(opened.stdout, /246810/)
  assert.match(opened.stdout, /^Old messages: waiting$/m)

  const failed = enroll(t, 'done', ['--no-contacts'], { FAKE_KEYCHAIN: 'needs_unlock', FAKE_KEYCHAIN_REASON: 'circle_over', FAKE_EMPTY: '1' })
  assert.equal(failed.status, 0, failed.stdout)
  assert.match(failed.stdout, /^Old messages: locked \(iCloud Keychain needs_unlock, reason: circle_over\)$/m)
  assert.match(failed.stdout, /tell_owner:[^]*freebubbles setup$/m)

  const unsafe = enroll(t, 'done', ['--no-history', '--no-contacts'], { FAKE_KEYCHAIN: 'needs_unlock', FAKE_KEYCHAIN_REASON: 'sent to +15551234567' })
  assert.equal(unsafe.status, 0)
  assert.doesNotMatch(unsafe.stdout, /15551234567|reason|Passcode/)
})

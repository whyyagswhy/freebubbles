import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import test from 'node:test'
import { cli, isolate, liveFixture, withoutAccount } from './support.js'

const linux = { skip: process.platform !== 'linux' }
const code = 'T0FCc3ludGhldGlj'
const paste = ['Paste the activation code from your Mac: ', code]
const login = [['Apple ID email: ', 'me@example.invalid'], ['Apple ID password (hidden): ', 'synthetic-password']]
const digits = ['6-digit code from your Apple devices (hidden): ', '000000']
const passcode = [['Device number, Enter means 1: ', ''], ['iPhone (hidden): ', '246810']]
const ask = answer => ['Type send, ask or read. Enter means ask: ', answer]

function fresh(t, steps) {
  const home = liveFixture(t)
  rmSync(join(home, '.freebubbles/state/account.plist'))
  writeFileSync(join(home, 'steps'), JSON.stringify(steps))
  process.env.FAKE_KEYCHAIN = 'joined'
  return home
}

function loseAccount(t) {
  process.env.NODE_OPTIONS = withoutAccount
  t.after(() => { delete process.env.NODE_OPTIONS })
}

function drive(home, answers, ...args) {
  const child = spawnSync('python3', ['test/drive.py', JSON.stringify(answers), 'bin/freebubbles', ...args], {
    env: { ...process.env, PATH: `${home}:${process.env.PATH}`, FAKE_ENROLL_STEPS: join(home, 'steps') }, encoding: 'utf8', timeout: 20000
  })
  assert.doesNotMatch(child.stdout, /T0FC[^.]|synthetic-password|000000|246810/)
  return child
}

function serviceManager(t, home, linger = 'yes') {
  writeFileSync(join(home, 'loginctl'), `#!/bin/sh\necho ${linger}\n`, { mode: 0o700 })
  writeFileSync(join(home, 'sudo'), '#!/bin/sh\necho "$*" >> "$HOME/sudo.calls"\n', { mode: 0o700 })
  writeFileSync(join(home, 'systemctl'), `#!/bin/sh
case "$*" in
  *"enable --now"*) [ ! -e "$HOME/broken" ] && touch "$HOME/started" ;;
  *restart*) echo restart >> "$HOME/restarts"; touch "$HOME/started" ;;
  *stop*) rm "$HOME/started" ;;
  *ActiveState*) [ -e "$HOME/started" ] && echo active || echo inactive ;;
esac
`, { mode: 0o700 })
  process.env.XDG_CONFIG_HOME = join(home, 'config')
  t.after(() => { delete process.env.XDG_CONFIG_HOME })
}

test('one setup run recovers from a bad password and a bad six-digit code without starting over', linux, t => {
  const home = fresh(t, ['auth_error', 'needs_code', 'bad_code', 'needs_code', 'done'])
  serviceManager(t, home)
  const child = drive(home, [ask('send'), paste, ...login, ...login, digits, digits], 'setup')
  assert.equal(child.status, 0, child.stdout)
  assert.equal(child.stdout.match(/Paste the activation code/g).length, 1)
  assert.match(child.stdout, /Connected to iMessage as .*\.\r\nSend access: send\. /)
  assert.match(child.stdout.trim().split('\n').at(-1), /^Next: Tell your agent that setup is done\./)
  assert.equal(readFileSync(join(home, 'openbubbles/access'), 'utf8'), 'send\n')

  const again = drive(home, [], 'setup')
  assert.equal(again.status, 0, again.stdout)
  assert.doesNotMatch(again.stdout, /Paste|Apple ID email|Enter means|Passcode/)
})

test('a setup that stops anywhere continues with the answers it has', linux, t => {
  const home = fresh(t, ['needs_extra', 'invalid_code', 'done'])
  const saved = join(home, '.freebubbles/state/activation-code')
  const nothing = drive(home, [ask('read'), ['Mac: ', '']], 'setup')
  assert.equal(nothing.status, 1)
  const typo = ['Paste the activation code from your Mac: ', 'the code']
  const stopped = drive(home, [typo, paste, ...login], 'setup')
  assert.equal(stopped.status, 1)
  assert.match(stopped.stdout, /not the whole code[^]*account\.apple\.com.*freebubbles setup again\. It continues from here/)
  assert.equal(statSync(saved).mode & 0o777, 0o600)
  assert.match(cli('status').tell_owner, /one step is left/)
  assert.doesNotMatch(cli('status').tell_owner, /mac-code|from the Mac/)

  const resumed = drive(home, [...login, paste], 'setup')
  assert.equal(resumed.status, 0, resumed.stdout)
  assert.match(resumed.stdout, /Using the activation code you pasted earlier/)
  assert.match(resumed.stdout, /Send access: read\./)
})

test('a sign-in that Apple ended needs no second visit to the Mac', linux, t => {
  const home = fresh(t, ['done', 'done'])
  assert.equal(drive(home, [ask(''), paste, ...login], 'setup').status, 0)
  process.env.FAKE_FAILURE = 'not_signed_in'
  const status = cli('status')
  assert.equal(status.error.code, 'not_signed_in')
  assert.match(status.next, /online/)
  assert.doesNotMatch(status.tell_owner, /mac-code/)
  delete process.env.FAKE_FAILURE
  rmSync(join(home, '.freebubbles/state/account.plist'))
  const again = drive(home, login, 'setup')
  assert.equal(again.status, 0, again.stdout)
})

test('setup --access answers the access question and only an interactive owner can use it', linux, t => {
  const home = fresh(t, ['done'])
  assert.equal(cli('setup', '--access', 'send').error.code, 'owner_required')
  assert.equal(existsSync(join(home, 'openbubbles/access')), false)
  const child = drive(home, [paste, ...login], 'setup', '--access', 'read')
  assert.equal(child.status, 0, child.stdout)
  assert.match(child.stdout, /Send access: read\./)
  assert.doesNotMatch(child.stdout, /Enter means ask/)
})

test('setup without a terminal prepares the box and gives one message for the owner', linux, t => {
  const home = fresh(t, [])
  mkdirSync(join(home, '.codex'))
  const result = cli('setup')
  assert.equal(result.connected, false)
  assert.match(result.tools, /^Added to codex\./)
  assert.match(readFileSync(join(home, '.codex/config.toml'), 'utf8'), /mcp_servers\.freebubbles/)
  assert.match(result.tell_owner, /1\. On a Mac[^]*bash -s -- mac-code\n[^]*2\. On [^]*freebubbles setup\n/)
  assert.match(result.next, /tell_owner message, word for word.*freebubbles status/)
  assert.match(result.tell_owner, /never put a code, password or passcode in a chat/)
  assert.match(result.tell_owner, /send \(read, and send without asking you\), ask \(read, and send after you approve each text.*\) or read \(only read\)/)
  assert.match(result.tell_owner, /move the code.*ssh.*password manager/)
  assert.match(result.tell_owner, /passcode of one of your Apple devices.*Enter to go without/)
  const { tell_owner, next } = cli('status')
  assert.deepEqual([tell_owner, next], [result.tell_owner, result.next])
})

test('setup asks for the history passcode once, and Enter goes without old messages', linux, t => {
  const home = fresh(t, ['done', 'done'])
  process.env.FAKE_KEYCHAIN = 'needs_unlock'
  const [device, unlock] = passcode
  const skipped = drive(home, [ask(''), paste, ...login, device, [unlock[0], '']], 'setup')
  assert.equal(skipped.status, 0, skipped.stdout)
  const status = cli('status')
  assert.equal(status.history, 'skipped')
  assert.equal(status.tell_owner, undefined)

  rmSync(join(home, 'openbubbles/history'))
  const opened = drive(home, [device, [unlock[0], '111111'], ...passcode], 'setup')
  assert.equal(opened.status, 0, opened.stdout)
  assert.match(opened.stdout, /Old messages: waiting/)
})

test('the receiver imports old messages by itself, once', { timeout: 20000 }, async t => {
  const home = liveFixture(t)
  process.env.FAKE_KEYCHAIN = 'joined'
  cli('setup', '--no-contacts')
  assert.equal(cli('status').history, 'unlocked')
  writeFileSync(join(home, 'openbubbles/history'), 'wanted\n')
  const child = spawn('bin/freebubbles', ['--mode', 'live', 'wait', '--follow', '--json'], { stdio: 'ignore' })
  t.after(() => child.kill())
  while (readFileSync(join(home, 'openbubbles/history'), 'utf8') !== 'imported\n') await sleep(50)
  const status = cli('status')
  assert.deepEqual([status.history, status.messages], ['imported', 3])
})

test('mac-code prints only the code on stdout, on an old Node, and removes its npx copy', t => {
  const cache = join(realpathSync(mkdtempSync(join(tmpdir(), 'bubbles-npx-'))), '_npx')
  t.after(() => rmSync(join(cache, '..'), { recursive: true, force: true }))
  const home = isolate(t)
  const copy = join(cache, 'abc/node_modules/freebubbles')
  mkdirSync(copy, { recursive: true })
  for (const path of ['bin', 'src', 'package.json']) cpSync(path, join(copy, path), { recursive: true })
  writeFileSync(join(cache, 'abc/package.json'), '{"dependencies":{"freebubbles":"^1.0.0"}}')
  const data = text => ({ data: Buffer.from(text).toString('hex') })
  const raw = JSON.stringify({
    root: { serial: { string: 'FAKE' }, uuid: { string: 'FAKE-UUID' }, model: data('Fake1,1'), mlb: data('FAKEMLB') },
    chosen: { bootUuid: data('FAKE-BOOT'), boardId: data('x'), uniqueChipId: data('y') },
    power: Object.fromEntries(['serialEnc', 'uuidEnc', 'rootDiskEnc', 'romEnc', 'mlbEnc'].map(key => [key, data(key)])),
    mac: data('abcdef'), osProductVersion: '1', osVersion: 'A'
  })
  const run = (terminal = false) => spawnSync(process.execPath, ['--input-type=module', '-e', `
    import cp from 'node:child_process'
    Object.defineProperty(process.stdout, 'isTTY', { value: ${terminal} })
    import { syncBuiltinESMExports } from 'node:module'
    Object.defineProperty(process, 'platform', { value: 'darwin' })
    Object.defineProperty(process.versions, 'node', { value: '18.0.0' })
    cp.execFileSync = () => ${JSON.stringify(raw)}
    syncBuiltinESMExports()
    await import(${JSON.stringify(join(copy, 'bin/freebubbles'))})
  `, 'freebubbles', 'mac-code'], { encoding: 'utf8', env: { ...process.env, PATH: `${home}:${process.env.PATH}` } })
  writeFileSync(join(home, 'pbcopy'), `#!/bin/sh\ncat > '${home}/clipboard'\n`, { mode: 0o700 })
  cpSync(join(cache, 'abc'), join(cache, 'def'), { recursive: true })
  const child = run()
  assert.equal(child.status, 0, child.stderr)
  assert.match(child.stderr, /Copy this activation code/)
  assert.match(child.stdout, /^T0FC[A-Za-z0-9+/=]+\n$/)
  assert.equal(child.stderr.includes(child.stdout.trim()), false)
  assert.equal(existsSync(join(cache, 'abc')), false)
  assert.equal(existsSync(join(home, 'clipboard')), false)
  cpSync(join(cache, 'def'), join(cache, 'abc'), { recursive: true })
  const shown = run(true)
  assert.match(shown.stderr, /^Copied\./)
  assert.equal(readFileSync(join(home, 'clipboard'), 'utf8'), shown.stdout.trim())
})

test('the launcher prefers the private Node', t => {
  const home = isolate(t)
  const bin = join(home, '.freebubbles/node/bin')
  mkdirSync(bin, { recursive: true })
  writeFileSync(join(home, 'node'), '#!/bin/sh\necho old\n', { mode: 0o700 })
  const run = () => spawnSync('bin/freebubbles', ['--version'], { env: { ...process.env, PATH: `${home}:/usr/bin:/bin` }, encoding: 'utf8' }).stdout
  assert.equal(run(), 'old\n')
  symlinkSync(process.execPath, join(bin, 'node'))
  assert.match(run(), /^freebubbles /)
})

test('setup without a service manager says that nothing arrives yet, and its command keeps receiving', { ...linux, timeout: 30000 }, async t => {
  const home = fresh(t, ['done'])
  const child = drive(home, [ask(''), paste, ...login], 'setup')
  assert.equal(child.status, 0, child.stdout)
  assert.match(child.stdout, /^Next: No new messages arrive yet\./m)
  assert.doesNotMatch(child.stdout, /imports old messages by itself|Next: Tell your agent/)
  const command = /^ {2}(setsid freebubbles wait .*) &\r$/m.exec(child.stdout)[1]
  for (const result of [cli('setup', '--no-contacts'), cli('status')]) {
    assert.match(result.next, /no messages arrive in the background/)
    assert.ok(result.next.endsWith(`${command} &`))
  }

  symlinkSync(join(process.cwd(), 'bin/freebubbles'), join(home, 'freebubbles'))
  const receiver = spawn('sh', ['-c', `exec ${command}`], { stdio: 'ignore' })
  t.after(async () => {
    receiver.kill()
    if (receiver.exitCode === null) await once(receiver, 'exit')
  })
  while (!cli('status').next.startsWith('Ready.')) await sleep(100)
  const again = drive(home, [], 'setup', '--no-contacts')
  assert.match(again.stdout.trim().split('\n').at(-1), /^Next: Tell your agent that setup is done\./)
})

test('setup does not call itself done when the background service fails to start', linux, t => {
  const home = fresh(t, ['done'])
  serviceManager(t, home)
  writeFileSync(join(home, 'broken'), '')
  const child = drive(home, [ask(''), paste, ...login], 'setup')
  assert.equal(child.status, 0, child.stdout)
  assert.match(child.stdout, /The background service did not start\.[^]*^Next: No new messages arrive yet\. .*freebubbles setup again/m)
  rmSync(join(home, 'broken'))
  const again = drive(home, [], 'setup')
  assert.match(again.stdout.trim().split('\n').at(-1), /^Next: Tell your agent that setup is done\./)
})

test('Ctrl+C at a hidden question of a new sign-in leaves the background service running', linux, t => {
  const home = fresh(t, ['done'])
  serviceManager(t, home)
  assert.equal(drive(home, [ask(''), paste, ...login], 'setup').status, 0)
  const [email, password] = login
  const [device, unlock] = passcode
  const interrupt = ([question]) => [question, 'T0FC1\x03']
  for (const [steps, answers] of [
    [['invalid_code'], [...login, interrupt(paste)]],
    [['auth_error'], [paste, ...login, email, interrupt(password)]],
    [['needs_code'], [...login, interrupt(digits)]],
    [['done'], [...login, device, interrupt(unlock)]]
  ]) {
    rmSync(join(home, '.freebubbles/state/account.plist'), { force: true })
    writeFileSync(join(home, 'steps'), JSON.stringify(steps))
    process.env.FAKE_KEYCHAIN = 'needs_unlock'
    const child = drive(home, answers, 'setup')
    assert.equal(child.status, 1, child.stdout)
    assert.match(child.stdout, /cancelled: Stopped\./)
    assert.equal(existsSync(join(home, 'started')), true, steps[0])
  }
  assert.equal(readFileSync(join(home, 'openbubbles/history'), 'utf8'), 'wanted\n', 'Ctrl+C is not a choice to go without old messages')
})

test('without an account name, status tells the owner the user ID and makes up no name', t => {
  fresh(t, [])
  assert.match(cli('status').tell_owner, /^2\. On \S+, as the user \S+, run:$/m)
  loseAccount(t)
  assert.match(cli('status').tell_owner, new RegExp(`^2\\. On \\S+, as the user with ID ${process.getuid()}, which has no account name there, run:$`, 'm'))
})

test('without an account name, setup finishes and does not ask for a sudo password that cannot help', linux, t => {
  const home = fresh(t, ['done'])
  serviceManager(t, home, 'no')
  loseAccount(t)
  const child = drive(home, [ask(''), paste, ...login], 'setup')
  assert.equal(child.status, 0, child.stdout)
  assert.match(child.stdout.trim().split('\n').at(-1), /^Next: Tell your agent that setup is done\./)
  assert.equal(existsSync(join(home, 'sudo.calls')), false)
  assert.equal(cli('status').connected, true)
})

test('setup starts the background service, restarts it on a second run, stops it for a new sign-in and turns on linger', linux, t => {
  const home = fresh(t, ['done', 'done'])
  serviceManager(t, home, 'no')
  const child = drive(home, [ask(''), paste, ...login], 'setup')
  assert.equal(child.status, 0, child.stdout)
  assert.equal(existsSync(join(home, 'started')), true)
  assert.match(readFileSync(join(home, 'sudo.calls'), 'utf8'), /^loginctl enable-linger \S+\n$/)
  assert.match(cli('status').tell_owner, /sudo loginctl enable-linger/)
  assert.equal(existsSync(join(home, 'restarts')), false)
  assert.equal(cli('setup').connected, true)
  assert.equal(readFileSync(join(home, 'restarts'), 'utf8'), 'restart\n')
  assert.equal(readFileSync(join(home, 'sudo.calls'), 'utf8').split('\n').length, 2)
  rmSync(join(home, '.freebubbles/state/account.plist'))
  const again = drive(home, login, 'setup')
  assert.equal(again.status, 0, again.stdout)
  assert.equal(readFileSync(join(home, 'restarts'), 'utf8'), 'restart\n', 'the service was off during the sign-in and started after it')
  assert.equal(existsSync(join(home, 'started')), true)
  rmSync(join(home, '.freebubbles/state/account.plist'))
  rmSync(join(home, '.freebubbles/state/activation-code'), { force: true })
  assert.notEqual(drive(home, [[paste[0], '']], 'setup').status, 0)
  assert.equal(existsSync(join(home, 'started')), true, 'an owner who gives up leaves the service as it was')

  const unit = join(home, 'config/systemd/user/freebubbles.service')
  const calls = () => [readFileSync(unit, 'utf8'), readFileSync(join(home, 'restarts'), 'utf8')]
  const before = calls()
  process.env.FREEBUBBLES_HOME = join(home, 'second')
  writeFileSync(join(home, 'steps'), JSON.stringify(['done']))
  const second = drive(home, [ask(''), paste, ...login], 'setup')
  assert.equal(second.status, 0, second.stdout)
  assert.match(second.stdout, /receives for another store, so it was left alone/)
  assert.deepEqual(calls(), before)
})

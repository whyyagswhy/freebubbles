import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { cli, isolate, liveFixture } from './support.js'

const linux = { skip: process.platform !== 'linux' }
const code = 'synthetic-activation-code'
const paste = ['Paste the activation code from your Mac: ', code]
const login = [['Apple ID email: ', 'me@example.invalid'], ['Apple ID password (hidden): ', 'synthetic-password']]
const digits = ['6-digit code from your Apple devices (hidden): ', '000000']
const ask = answer => ['Type send, ask or read. Enter means ask: ', answer]

function fresh(t, steps) {
  const home = liveFixture(t)
  rmSync(join(home, '.freebubbles/state/account.plist'))
  writeFileSync(join(home, 'steps'), JSON.stringify(steps))
  writeFileSync(join(home, 'systemctl'), '#!/bin/sh\nexit 1\n', { mode: 0o700 })
  return home
}

function drive(home, answers, ...args) {
  const child = spawnSync('python3', ['test/drive.py', JSON.stringify(answers), 'bin/freebubbles', ...args], {
    env: { ...process.env, PATH: `${home}:${process.env.PATH}`, FAKE_ENROLL_STEPS: join(home, 'steps') }, encoding: 'utf8', timeout: 20000
  })
  assert.doesNotMatch(child.stdout, /synthetic-password|000000/)
  return child
}

test('one setup run recovers from a bad password and a bad six-digit code without starting over', linux, t => {
  const home = fresh(t, ['auth_error', 'needs_code', 'bad_code', 'needs_code', 'done'])
  const child = drive(home, [paste, ...login, ...login, digits, digits, ask('send')], 'setup')
  assert.equal(child.status, 0, child.stdout)
  assert.equal(child.stdout.match(/Paste the activation code/g).length, 1)
  assert.match(child.stdout, /Connected to iMessage as Linux user \S+\.\r\nSend access: send\. Change it with: \S*freebubbles access send\|ask\|read/)
  assert.match(child.stdout.trim().split('\n').at(-1), /^Next: /)
  assert.equal(existsSync(join(home, '.freebubbles/state/activation-code')), false)
  assert.equal(readFileSync(join(home, 'openbubbles/access'), 'utf8'), 'send\n')

  const again = drive(home, [], 'setup')
  assert.equal(again.status, 0, again.stdout)
  assert.doesNotMatch(again.stdout, /Paste|Apple ID email|Enter means/)
})

test('a later setup run continues with the saved activation code and forgets a rejected one', linux, t => {
  const home = fresh(t, ['needs_extra', 'invalid_code', 'done'])
  const saved = join(home, '.freebubbles/state/activation-code')
  const stopped = drive(home, [paste, ...login], 'setup')
  assert.equal(stopped.status, 1)
  assert.match(stopped.stdout, /account\.apple\.com.*freebubbles setup again\. It continues from here/)
  assert.equal(statSync(saved).mode & 0o777, 0o600)
  const status = cli('status')
  assert.deepEqual(status.owner_todo.map(step => step.run), ['freebubbles setup --access CHOICE'])

  const resumed = drive(home, [...login, paste, ask('')], 'setup')
  assert.equal(resumed.status, 0, resumed.stdout)
  assert.match(resumed.stdout, /Using the activation code you pasted earlier/)
  assert.equal(existsSync(saved), false)
  assert.equal(readFileSync(join(home, 'openbubbles/access'), 'utf8'), 'ask\n')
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

test('setup without a terminal prepares the box and says what only the owner can do', linux, t => {
  fresh(t, [])
  for (const result of [cli('setup'), cli('status')]) {
    assert.equal(result.connected, false)
    assert.equal(result.needs.length, 4)
    assert.match(result.ask_owner.question, /without asking you each time/)
    assert.deepEqual(result.ask_owner.answers, { 'Send freely': 'send', 'Ask each time': 'ask', 'Read only': 'read' })
    assert.deepEqual(result.owner_todo.map(step => step.run), ['curl -fsSL https://raw.githubusercontent.com/whyyagswhy/freebubbles/main/install.sh | bash -s -- mac-code', 'freebubbles setup --access CHOICE'])
    assert.equal(result.owner_todo[0].or, 'npx -y freebubbles mac-code')
    assert.match(result.next, /owner_todo in order/)
  }
})

test('an access choice survives a stopped setup and stays in the next command', linux, t => {
  const home = fresh(t, ['needs_extra'])
  assert.equal(drive(home, [], 'setup', '--access', 'CHOICE').status, 1)
  const child = drive(home, [paste, ...login], 'setup', '--access', 'send')
  assert.equal(child.status, 1)
  assert.match(child.stdout, /Setting up iMessage as user \S+/)
  const status = cli('status')
  assert.equal(status.ask_owner, undefined)
  assert.deepEqual(status.owner_todo.map(step => step.run), ['freebubbles setup --access send'])
})

test('a box that does not want old messages is not asked to unlock them again', t => {
  liveFixture(t)
  process.env.FAKE_KEYCHAIN = 'needs_unlock'
  cli('setup')
  assert.match(cli('status').owner_todo[0].why, /freebubbles history skip/)
  assert.equal(cli('history', 'skip').history, 'skipped')
  const status = cli('status')
  assert.equal(status.history, 'skipped')
  assert.doesNotMatch(JSON.stringify(status), /history (unlock|import)/)
  cli('setup', '--history')
  assert.match(cli('status').owner_todo[0].run, /history unlock$/)
})

test('connected status names the owner-only history step and then the agent step', t => {
  liveFixture(t)
  process.env.FAKE_KEYCHAIN = 'needs_unlock'
  cli('setup')
  assert.match(cli('status').owner_todo[0].run, /freebubbles history unlock$/)
  process.env.FAKE_KEYCHAIN = 'joined'
  const unlocked = cli('status')
  assert.equal(unlocked.owner_todo.some(step => /unlock/.test(step.run)), false)
})

test('mac-code prints only the code on stdout, on an old Node, and removes its npx copy', t => {
  const cache = join(realpathSync(mkdtempSync(join(tmpdir(), 'bubbles-npx-'))), '_npx')
  t.after(() => rmSync(join(cache, '..'), { recursive: true, force: true }))
  isolate(t)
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
  const run = () => spawnSync(process.execPath, ['--input-type=module', '-e', `
    import cp from 'node:child_process'
    import { syncBuiltinESMExports } from 'node:module'
    Object.defineProperty(process, 'platform', { value: 'darwin' })
    Object.defineProperty(process.versions, 'node', { value: '18.0.0' })
    cp.execFileSync = () => ${JSON.stringify(raw)}
    syncBuiltinESMExports()
    await import(${JSON.stringify(join(copy, 'bin/freebubbles'))})
  `, 'freebubbles', 'mac-code'], { encoding: 'utf8' })
  const child = run()
  assert.equal(child.status, 0, child.stderr)
  assert.match(child.stdout, /^T0FC[A-Za-z0-9+/=]+\n$/)
  assert.equal(child.stderr.includes(child.stdout.trim()), false)
  assert.equal(existsSync(join(cache, 'abc')), false)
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

test('setup offers the background service last and starts it on Enter', linux, t => {
  const home = fresh(t, ['done'])
  writeFileSync(join(home, 'loginctl'), '#!/bin/sh\necho "$*" >> "$HOME/loginctl.calls"\necho no\n', { mode: 0o700 })
  writeFileSync(join(home, 'systemctl'), `#!/bin/sh
case "$*" in
  *"enable --now"*) touch "$HOME/started" ;;
  *ActiveState*) [ -e "$HOME/started" ] && echo active || echo inactive ;;
esac
`, { mode: 0o700 })
  process.env.XDG_CONFIG_HOME = join(home, 'config')
  t.after(() => { delete process.env.XDG_CONFIG_HOME })
  const child = drive(home, [paste, ...login, ask(''), ['after a restart? [Y/n]: ', '']], 'setup')
  assert.equal(child.status, 0, child.stdout)
  assert.equal(existsSync(join(home, 'started')), true)
  assert.match(readFileSync(join(home, 'loginctl.calls'), 'utf8'), /enable-linger/)
  assert.match(child.stdout, /sudo loginctl enable-linger/)
})

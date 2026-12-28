import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { isolate } from './support.js'

function fixture(t, kernel) {
  const home = isolate(t)
  const units = join(home, 'unit files/systemd/user')
  const calls = join(home, 'systemctl.calls')
  writeFileSync(join(home, 'systemctl'), `#!/bin/sh
echo "$*" >> "$HOME/systemctl.calls"
if [ -e "$HOME/no-manager" ]; then exit 1; fi
echo active
`, { mode: 0o700 })
  const cli = (...args) => {
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', `
      import os from 'node:os'
      import { syncBuiltinESMExports } from 'node:module'
      Object.defineProperty(process, 'platform', { value: 'linux' })
      if (process.env.TEST_KERNEL) os.release = () => process.env.TEST_KERNEL
      syncBuiltinESMExports()
      await import('./bin/freebubbles')
    `, 'bin/freebubbles', '--json', ...args], {
      env: { HOME: home, PATH: home + ':' + process.env.PATH, XDG_CONFIG_HOME: join(home, 'unit files'),
        FREEBUBBLES_HOME: home, WSL_DISTRO_NAME: 'Ubuntu', TEST_KERNEL: kernel },
      encoding: 'utf8', timeout: 10000
    })
    const value = JSON.parse(result.stdout)
    assert.equal(result.status, value.error ? 1 : 0)
    return value
  }
  return { home, units, cli, calls }
}

test('doctor distinguishes WSL1 from WSL2 even when both set WSL_DISTRO_NAME', t => {
  assert.equal(fixture(t, '4.4.0-19041-Microsoft').cli('doctor').wsl2, false)
  assert.equal(fixture(t, '5.15.153.1-microsoft-standard-WSL2').cli('doctor').wsl2, true)
})

test('systemd restarts the receiver however often it fails, and lets it finish a send first', t => {
  const { home, units, cli } = fixture(t)
  mkdirSync(join(home, 'openbubbles'))
  writeFileSync(join(home, 'openbubbles/session.json'), '{}')
  assert.equal(cli('service', 'install').enabled, true)
  const unit = readFileSync(join(units, 'freebubbles.service'), 'utf8')
  assert.match(unit, /StartLimitIntervalSec=0/)
  assert.match(unit, /KillMode=mixed/)
})

test('update replaces a stale receiver executable without switching the stored account', t => {
  const { home, units, cli } = fixture(t)
  mkdirSync(units, { recursive: true })
  writeFileSync(join(home, 'bash'), '#!/bin/sh\nexit 0\n', { mode: 0o700 })
  const file = join(units, 'freebubbles.service')
  const saved = `Environment="FREEBUBBLES_HOME=${home}/original"`
  writeFileSync(file, `[Unit]\nX-Freebubbles-Managed=yes\n[Service]\n${saved}\nExecStart=/removed/bin/node\n`)
  assert.equal(cli('update').updated, true)
  const unit = readFileSync(file, 'utf8')
  assert.doesNotMatch(unit, /removed\/bin/)
  assert.ok(unit.includes(saved))
  assert.match(unit, /--mode live wait --follow --json/)
  assert.match(unit, /^Environment="FREEBUBBLES_QUIET_RECEIVER=1"$/m)
})

test('service preserves the install symlink, stable node path and absolute data directories', t => {
  const { home } = fixture(t)
  const work = join(home, 'work')
  const bin = join(home, 'prefix/bin')
  mkdirSync(bin, { recursive: true })
  mkdirSync(join(work, 'data/openbubbles'), { recursive: true })
  writeFileSync(join(work, 'data/openbubbles/session.json'), '{}')
  const entry = join(bin, 'freebubbles')
  symlinkSync(resolve('bin/freebubbles'), entry)
  symlinkSync(process.execPath, join(bin, 'node'))
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
    Object.defineProperty(process, 'platform', { value: 'linux' })
    await import(process.argv[1])
  `, entry, '--json', 'service', 'install'], {
    cwd: work, encoding: 'utf8', env: { HOME: home, PATH: `${bin}:${home}:${process.env.PATH}`,
      FREEBUBBLES_HOME: 'data', FREEBUBBLES_ENGINE: 'runtime' }
  })
  assert.equal(child.status, 0)
  const unit = readFileSync(join(home, '.config/systemd/user/freebubbles.service'), 'utf8')
  assert.ok(unit.includes(`"${entry}"`))
  assert.ok(unit.includes(join(bin, 'node')))
  assert.ok(unit.includes(`FREEBUBBLES_HOME=${realpathSync(work)}/data`))
  assert.ok(unit.includes(`FREEBUBBLES_ENGINE=${realpathSync(work)}/runtime`))
})

function nvmReceiver(t, version) {
  const { home } = fixture(t)
  const nvm = join(home, '.nvm')
  const bin = join(nvm, 'versions/node/v24.13.0/bin')
  mkdirSync(bin, { recursive: true })
  mkdirSync(join(home, 'openbubbles'))
  writeFileSync(join(home, 'openbubbles/session.json'), '{}')
  writeFileSync(join(nvm, 'default.mjs'), `Object.defineProperty(process.versions, 'node', { value: '${version}' })`)
  writeFileSync(join(nvm, 'nvm-exec'), `#!/bin/sh
[ "$NODE_VERSION" = default ] && [ "$1" = node ] || exit 127
shift
exec "${process.execPath}" --import "$NVM_DIR/default.mjs" "$@"
`, { mode: 0o700 })
  symlinkSync(process.execPath, join(bin, 'node'))
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
    Object.defineProperty(process.versions, 'node', { value: '24.13.0' })
    Object.defineProperty(process, 'platform', { value: 'linux' })
    await import('./bin/freebubbles')
  `, 'bin/freebubbles', '--json', 'service', 'install'], {
    encoding: 'utf8', timeout: 10000, env: { HOME: home, PATH: `${bin}:${home}:${process.env.PATH}`, NVM_DIR: nvm, FREEBUBBLES_HOME: home }
  })
  return { nvm, child, file: join(home, '.config/systemd/user/freebubbles.service') }
}

test('an nvm receiver follows the default node instead of the current version directory', t => {
  const { nvm, child, file } = nvmReceiver(t, '24.14.0')
  assert.equal(child.status, 0)
  const unit = readFileSync(file, 'utf8')
  assert.ok(unit.includes(join(nvm, 'nvm-exec')))
  assert.match(unit, /NODE_VERSION=default/)
  assert.doesNotMatch(unit, /versions\/node\/v24/)
})

test('service install catches an old nvm default even when the shell runs supported Node', t => {
  const { child, file } = nvmReceiver(t, '22.0.0')
  assert.equal(child.status, 1, child.stdout)
  const { error } = JSON.parse(child.stdout)
  assert.equal(error.code, 'nvm_default')
  assert.match(error.message, /nvm default/)
  assert.match(error.message, /24\.13/)
  assert.equal(existsSync(file), false)
})

test('service install uses a private user unit and never sends message text to the journal', t => {
  const { home, units, cli, calls } = fixture(t)
  assert.equal(cli('doctor').wsl2, true)
  assert.equal(cli('service', 'invalid').error.code, 'usage')
  assert.equal(cli('service', 'install').error.code, 'no_live_provider')
  mkdirSync(join(home, 'openbubbles'))
  writeFileSync(join(home, 'openbubbles/session.json'), '{}')
  assert.equal(cli('service', 'install').enabled, true)
  const file = join(units, 'freebubbles.service')
  const body = readFileSync(file, 'utf8')
  assert.match(body, /--mode live wait --follow/)
  assert.match(body, /^Environment="FREEBUBBLES_QUIET_RECEIVER=1"$/m)
  assert.match(body, /StandardOutput=null/)
  assert.match(body, /Restart=always/)
  assert.match(readFileSync(calls, 'utf8'), /--user enable --now freebubbles.service/)
  assert.equal(cli('service', 'status').active, true)
  assert.equal(cli('service', 'uninstall').enabled, false)
  assert.equal(existsSync(file), false)
  writeFileSync(file, 'unmanaged')
  assert.equal(cli('service', 'install').error.code, 'unit_conflict')
  assert.equal(cli('service', 'uninstall').error.code, 'unit_conflict')
  assert.equal(readFileSync(file, 'utf8'), 'unmanaged')
  writeFileSync(join(home, 'no-manager'), '')
  assert.equal(cli('service', 'status').error.code, 'systemd_unavailable')
})

test('daily checks are opt-in, installer-only and removable independently', t => {
  const { home, units, cli } = fixture(t)
  assert.equal(cli('update', '--auto', '--no-auto').error.code, 'usage')
  assert.equal(cli('update', '--auto').error.code, 'installer_required')
  assert.equal(existsSync(units), false)
  mkdirSync(join(home, '.freebubbles/cli'), { recursive: true })
  symlinkSync(process.cwd(), join(home, '.freebubbles/cli/current'))
  assert.equal(cli('update', '--auto').enabled, true)
  const timer = join(units, 'freebubbles-update.timer')
  const worker = join(units, 'freebubbles-update.service')
  assert.match(readFileSync(timer, 'utf8'), /OnCalendar=daily/)
  assert.match(readFileSync(worker, 'utf8'), /current\/bin\/freebubbles" update --scheduled/)
  assert.equal(cli('service', 'status').auto_update, true)
  assert.equal(cli('update', '--no-auto').enabled, false)
  assert.equal(existsSync(timer), false)
  assert.equal(existsSync(worker), false)
  assert.equal(cli('update', '--scheduled').error.code, 'auto_disabled')
})

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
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
  assert.match(body, /--mode live watch --follow/)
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

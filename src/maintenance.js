import { spawnSync } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, release } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { check } from './data.js'
import { configured } from './engine.js'

const kernel = release()
const wsl1 = /^4\.4\.0-\d+-microsoft$/i.test(kernel)
export const wsl2 = process.platform === 'linux' && !wsl1 &&
  Boolean(process.env.WSL_DISTRO_NAME || /microsoft/i.test(kernel))

const home = homedir()
const current = join(home, '.freebubbles/cli/current')
const root = fileURLToPath(new URL('..', import.meta.url))
const managed = existsSync(current) && realpathSync(current) === realpathSync(root)
const units = join(process.env.XDG_CONFIG_HOME || join(home, '.config'), 'systemd/user')
const service = 'freebubbles.service'
const timer = 'freebubbles-update.timer'
const updater = 'freebubbles-update.service'
const unavailable = 'A running Linux systemd user manager is required. On Windows use Ubuntu on WSL2 with systemd. Otherwise run freebubbles watch --follow and update manually.'
const marker = '[Unit]\nX-Freebubbles-Managed=yes\n'

function systemctl(...args) {
  const result = spawnSync('systemctl', ['--user', ...args], { encoding: 'utf8', timeout: 30000 })
  check(!result.error && result.status === 0, 'systemd_unavailable', unavailable)
  return result.stdout.trim()
}

function owned(name) {
  const path = join(units, name)
  const info = lstatSync(path, { throwIfNoEntry: false })
  if (!info) return false
  check(info.isFile() && readFileSync(path, 'utf8').startsWith(marker),
    'unit_conflict', `Refusing to replace an unmanaged ${name}.`)
  return true
}

function writeUnit(name, body) {
  mkdirSync(units, { recursive: true, mode: 0o700 })
  const path = join(units, name)
  const tmp = `${path}.${process.pid}`
  writeFileSync(tmp, marker + body, { flag: 'wx', mode: 0o600 })
  renameSync(tmp, path)
}

function quote(value) {
  check(!/[\r\n]/.test(value), 'invalid_path', 'Choose paths without line breaks.')
  return JSON.stringify(value.replaceAll('%', '%%'))
}

function command(args) {
  const environment = { PATH: `${dirname(process.execPath)}:${home}/.local/bin:/usr/local/bin:/usr/bin:/bin` }
  for (const key of ['FREEBUBBLES_HOME', 'FREEBUBBLES_ENGINE', 'XDG_CONFIG_HOME']) {
    if (process.env[key]) environment[key] = process.env[key]
  }
  const cli = join(managed ? current : root, 'bin/freebubbles')
  return `[Service]
${Object.entries(environment).map(([k, v]) => `Environment=${quote(`${k}=${v}`)}`).join('\n')}
ExecStart=:${quote(process.execPath)} ${quote(cli)} ${args}
UMask=0077
StandardOutput=null
StandardError=null`
}

function unitsFor(name, enable) {
  systemctl('show', '--property=Version')
  const present = owned(name)
  const automatic = name === timer
  if (automatic) owned(updater)
  if (enable && automatic) {
    check(managed, 'installer_required', 'Automatic CLI updates require the shell installer. For npm, update the CLI with npm.')
    writeUnit(updater, `Description=Update freebubbles
${command('update --scheduled')}
Type=oneshot
TimeoutStartSec=15min
`)
    writeUnit(timer, `Description=Check for freebubbles updates daily
[Timer]
OnCalendar=daily
RandomizedDelaySec=1h
Persistent=true
[Install]
WantedBy=timers.target
`)
  } else if (enable) {
    check(configured(), 'no_live_provider', 'Run freebubbles setup first.')
    writeUnit(service, `Description=Receive live messages with freebubbles
${command('--mode live watch --follow --json')}
Restart=always
RestartSec=10
[Install]
WantedBy=default.target
`)
  } else {
    if (present) systemctl('disable', '--now', name)
    rmSync(join(units, name), { force: true })
    if (automatic) rmSync(join(units, updater), { force: true })
  }
  systemctl('daemon-reload')
  if (enable) systemctl('enable', '--now', name)
  return { unit: name, enabled: enable }
}

export function manageService(action) {
  check(process.platform === 'linux', 'systemd_unavailable', unavailable)
  if (action !== 'status') return unitsFor(service, action === 'install')
  systemctl('show', '--property=Version')
  const installed = owned(service)
  return {
    installed,
    active: installed && systemctl('show', service, '--property=ActiveState', '--value') === 'active',
    auto_update: owned(timer) && systemctl('show', timer, '--property=ActiveState', '--value') === 'active'
  }
}

export function update(options) {
  if (options.auto || options['no-auto']) {
    check(process.platform === 'linux', 'systemd_unavailable', unavailable)
    return unitsFor(timer, Boolean(options.auto))
  }
  const linux = process.platform === 'linux'
  const scheduled = options.scheduled
  check(!scheduled || (managed && owned(timer)), 'auto_disabled', 'Enable automatic updates first.')
  check(managed || linux, 'unsupported_platform', 'Update the CLI with your package manager. The engine runs on Linux.')
  const restart = linux && owned(service)
  const args = managed
    ? [join(root, 'install.sh'), scheduled ? '--check-update' : '--update']
    : [join(root, 'engine/build.sh'), '--refresh', process.env.FREEBUBBLES_ENGINE || join(home, '.freebubbles/engine')]
  const child = spawnSync('bash', args, { stdio: ['ignore', 2, 2] })
  if (scheduled && child.status === 10) return { updated: false }
  check(child.status === 0, 'update_failed', 'Update failed. Check network access and the installation directory.')
  if (restart) systemctl('try-restart', service)
  return {
    updated: true, cli: managed, engine: linux,
    next: managed ? 'Restart any foreground watch or serve commands.' : 'Use your package manager to update the CLI.'
  }
}

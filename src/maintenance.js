import { spawnSync } from 'node:child_process'
import { accessSync, constants, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir, release } from 'node:os'
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { accountName, check, dataPath } from './data.js'
import { configured } from './engine.js'

const kernel = release()
const wsl1 = /^4\.4\.0-\d+-microsoft$/i.test(kernel)
export const wsl2 = process.platform === 'linux' && !wsl1 &&
  Boolean(process.env.WSL_DISTRO_NAME || /microsoft/i.test(kernel))

const home = homedir()
const current = join(home, '.freebubbles/cli/current')
const root = fileURLToPath(new URL('..', import.meta.url))
const managed = existsSync(current) && realpathSync(current) === realpathSync(root)
const units = resolve(process.env.XDG_CONFIG_HOME || join(home, '.config'), 'systemd/user')
const service = 'freebubbles.service'
const timer = 'freebubbles-update.timer'
const updater = 'freebubbles-update.service'
const unavailable = 'A running Linux systemd user manager is required. On Windows use Ubuntu on WSL2 with systemd. Otherwise run freebubbles wait --follow and update manually.'
const marker = '[Unit]\nX-Freebubbles-Managed=yes\n'

export function hasSetsid() {
  return process.env.PATH?.split(delimiter).some(dir => {
    if (!dir) return false
    const path = join(dir, 'setsid')
    try {
      accessSync(path, constants.X_OK)
      return statSync(path).isFile()
    } catch { return false }
  })
}

function systemctl(...args) {
  const result = spawnSync('systemctl', ['--user', ...args], { encoding: 'utf8', timeout: 120000, env: { ...process.env, TZ: 'UTC' } })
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
  writeFileSync(tmp, marker + body, { flag: 'wx', mode: 0o600, flush: true })
  renameSync(tmp, path)
}

function quote(value) {
  check(!/[\r\n]/.test(value), 'invalid_path', 'Choose paths without line breaks.')
  return JSON.stringify(value.replaceAll('%', '%%'))
}

export function executablePaths() {
  const target = join(root, 'bin/freebubbles')
  const entry = resolve(process.argv[1])
  const cli = managed ? join(current, 'bin/freebubbles') :
    realpathSync(entry) === realpathSync(target) ? entry : target
  const bin = process.env.PATH?.split(delimiter).find(dir => {
    if (!isAbsolute(dir)) return false
    try { return realpathSync(join(dir, 'node')) === process.execPath } catch { return false }
  }) ?? dirname(process.execPath)
  const nvm = process.env.NVM_DIR && resolve(process.env.NVM_DIR)
  const path = `${home}/.local/bin:/usr/local/bin:/usr/bin:/bin`
  if (nvm && bin.startsWith(join(nvm, 'versions/node') + '/') && existsSync(join(nvm, 'nvm-exec'))) {
    const executable = dirname(cli) === bin ? ['freebubbles'] : ['node', cli]
    return { environment: { PATH: path, NVM_DIR: nvm, NODE_VERSION: 'default' },
      argv: [join(nvm, 'nvm-exec'), ...executable] }
  }
  return { environment: { PATH: `${bin}:${path}` }, argv: [join(bin, 'node'), cli] }
}

function command(args, previous) {
  const { environment, argv } = executablePaths()
  if (environment.NVM_DIR) {
    const [launcher, ...prefix] = argv
    const probe = spawnSync(launcher, [...prefix, '--version'], {
      cwd: home, env: { HOME: home, ...environment }, stdio: 'ignore', timeout: 10000
    })
    check(probe.status === 0, 'nvm_default',
      'The service cannot start freebubbles with the nvm default. Run "nvm exec default node --version". The default needs Node.js 24.13 or newer and, for npm installs, freebubbles installed under it.')
  }
  const lines = Object.entries(environment).map(([k, v]) => `Environment=${quote(`${k}=${v}`)}`)
  if (previous) {
    lines.push(...previous.split('\n').filter(line => /^Environment="(FREEBUBBLES_HOME|FREEBUBBLES_ENGINE|XDG_CONFIG_HOME)=/.test(line)))
  } else {
    for (const key of ['FREEBUBBLES_HOME', 'FREEBUBBLES_ENGINE', 'XDG_CONFIG_HOME']) {
      if (process.env[key]) lines.push(`Environment=${quote(`${key}=${resolve(process.env[key])}`)}`)
    }
  }
  return `[Service]
${lines.join('\n')}
ExecStart=:${argv.map(quote).join(' ')} ${args}
UMask=0077
StandardOutput=null
StandardError=null`
}

function receiver(previous) {
  return `Description=Receive live messages with freebubbles
StartLimitIntervalSec=0
${command('--mode live wait --follow --json', previous)}
Environment="FREEBUBBLES_QUIET_RECEIVER=1"
Restart=always
RestartSec=10
KillMode=mixed
TimeoutStopSec=90
[Install]
WantedBy=default.target
`
}

function receiverActive() {
  return systemctl('show', service, '--property=ActiveState', '--value') === 'active'
}

function receiverInvocation() {
  return systemctl('show', service, '--property=InvocationID', '--value')
}

// An update that stopped halfway leaves the receiver on the release from before it.
function receiverOutdated() {
  if (!receiverActive()) return false
  const started = Date.parse(systemctl('show', service, '--property=ExecMainStartTimestamp', '--value').replace(/^\S+ /, ''))
  const published = lstatSync(current).mtimeMs
  return started + 1000 <= published && published <= Date.now()
}

const environmentOf = (unit, name) => {
  const setting = unit.match(new RegExp(`^Environment=("${name}=.*")$`, 'm'))?.[1]
  return setting && JSON.parse(setting).slice(name.length + 1).replaceAll('%%', '%')
}

const receiverStore = () => environmentOf(readFileSync(join(units, service), 'utf8'), 'FREEBUBBLES_HOME') ??
  join(home, '.local/share/freebubbles')

function installReceiver(present) {
  check(configured(), 'no_live_provider', 'Run freebubbles setup first.')
  const previous = present ? readFileSync(join(units, service), 'utf8') : null
  const body = receiver()
  const changed = previous !== marker + body
  const restart = changed && present && receiverActive()
  const invocation = restart && receiverInvocation()
  if (changed) writeUnit(service, body)
  try {
    if (changed) systemctl('daemon-reload')
    if (restart) {
      systemctl('enable', service)
      systemctl('restart', service)
      const next = receiverInvocation()
      check(next && next !== invocation, 'service_not_restarted', 'The receiver did not restart. Check the user service and retry.')
    } else {
      systemctl('enable', '--now', service)
    }
    check(receiverActive(), 'service_inactive', 'The receiver is not active. Check the user service and retry.')
  } catch (error) {
    if (changed && present) {
      writeUnit(service, previous.slice(marker.length))
      systemctl('daemon-reload')
      if (restart && (!receiverActive() || receiverInvocation() !== invocation)) systemctl('restart', service)
    }
    throw error
  }
  return { unit: service, enabled: true, ...(restart && { next: 'Reconnect any dependent wait, mcp or serve commands.' }) }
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
    return installReceiver(present)
  } else {
    if (present) systemctl('disable', '--now', name)
    rmSync(join(units, name), { force: true })
    if (automatic) rmSync(join(units, updater), { force: true })
  }
  systemctl('daemon-reload')
  if (enable) systemctl('enable', '--now', name)
  return { unit: name, enabled: enable }
}

// Linux keeps this setting for accounts only. Without one, loginctl can neither show it nor turn it on.
export function lingers() {
  const name = accountName()
  if (!name) return
  const { status, stdout, stderr } = spawnSync('loginctl', ['show-user', name, '--property=Linger', '--value'], { encoding: 'utf8', timeout: 10000 })
  if (status === 0) return stdout.trim() === 'yes'
  return /not logged in or lingering/.test(stderr) ? false : undefined
}

export function keepRunning(owner = false) {
  if (lingers() === false) spawnSync('loginctl', ['--no-ask-password', 'enable-linger'], { stdio: 'ignore', timeout: 10000 })
  if (!owner || lingers() !== false) return
  console.log('To keep messages coming after you log out, Linux may ask for the password of this machine.')
  spawnSync('sudo', ['loginctl', 'enable-linger', accountName()], { stdio: 'inherit' })
}

export function stopService() {
  systemctl('stop', service)
}

export function restartService() {
  systemctl('restart', service)
}

export function manageService(action) {
  check(process.platform === 'linux', 'systemd_unavailable', unavailable)
  if (action !== 'status') return unitsFor(service, action === 'install')
  systemctl('show', '--property=Version')
  const installed = owned(service)
  return {
    installed,
    ...(installed && receiverStore() !== resolve(dataPath('.')) && { other_store: true }),
    active: installed && receiverActive(),
    linger: lingers(),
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
  const unit = restart ? readFileSync(join(units, service), 'utf8') : undefined
  const custom = (unit && environmentOf(unit, 'FREEBUBBLES_ENGINE')) || process.env.FREEBUBBLES_ENGINE
  const dest = resolve(custom || join(home, '.freebubbles/engine'))
  const engine = linux && Boolean(statSync(join(dest, 'OpenBubbles/.archive-sha256'), { throwIfNoEntry: false })?.isFile())
  const args = managed
    ? [join(root, 'install.sh'), scheduled ? '--check-update' : '--update']
    : [join(root, 'engine/build.sh'), dest]
  if (managed || engine) {
    const child = spawnSync('bash', args, { stdio: ['ignore', 2, 2], env: { ...process.env, FREEBUBBLES_ENGINE: dest } })
    const unchanged = scheduled && child.status === 10
    if (unchanged && !(restart && receiverOutdated())) return { updated: false }
    check(unchanged || child.status === 0, 'update_failed', 'Update failed. Check network access and the installation directory.')
  }
  if (restart && owned(service)) {
    const previous = readFileSync(join(units, service), 'utf8')
    const body = receiver(previous)
    if (previous !== marker + body) writeUnit(service, body)
    systemctl('daemon-reload')
    systemctl('try-restart', service)
  }
  return {
    updated: Boolean(managed || engine || restart), cli: managed, engine,
    next: managed ? 'Restart any foreground wait, mcp or serve commands.' : 'Use your package manager to update the CLI.'
  }
}

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, cpSync, existsSync, lutimesSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'

const sha256 = path => createHash('sha256').update(readFileSync(path)).digest('hex')

function sandbox(t) {
  const home = mkdtempSync(join(tmpdir(), 'bubbles-update-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const bin = join(home, 'bin')
  mkdirSync(bin)
  const env = { HOME: home, PATH: `${bin}:/usr/bin:/bin:/sbin` }
  symlinkSync(process.execPath, join(bin, 'node'))
  const fake = (name, body) => {
    const path = join(bin, name)
    rmSync(path, { force: true })
    writeFileSync(path, body, { mode: 0o700 })
  }
  const run = (command, args, extra = {}) => {
    const result = spawnSync(command, args, { env: { ...env, ...extra }, encoding: 'utf8', timeout: 10000 })
    assert.ifError(result.error)
    return result
  }
  return { home, bin, env, fake, run }
}

function cliFixture(t) {
  const f = sandbox(t)
  f.fake('systemctl', `#!/bin/sh
unit="$HOME/.config/systemd/user/freebubbles.service"
log="$HOME/restarts"
case "$2:$4" in
  show:--property=ActiveState)
    if [ -f "$HOME/running" ]; then echo active; else echo inactive; fi ;;
  show:--property=InvocationID)
    if [ -f "$HOME/running" ]; then
      printf '%032d\\n' "$(wc -l < "$log")"
    fi ;;
  show:--property=ExecMainStartTimestamp)
    [ "$TZ" != UTC ] || node -p '"Sun " + fs.statSync(process.env.HOME + "/running").mtime.toISOString().replace("T", " ").replace(/\\..*/, " UTC")' ;;
  enable:*)
    if [ "$3" = "--now" ] && [ ! -f "$HOME/running" ]; then
      cp "$HOME/loaded" "$HOME/running"
    fi ;;
  restart:*|try-restart:*)
    if [ -e "$HOME/fail-once" ]; then
      rm "$HOME/fail-once" "$HOME/running"
      exit 1
    fi
    if [ ! -e "$HOME/stuck" ]; then
      echo restart >> "$log"
      cp "$HOME/loaded" "$HOME/running"
    fi ;;
  daemon-reload:*)
    cp "$unit" "$HOME/loaded" ;;
esac
`)
  f.fake('bash', '#!/bin/sh\nprintf "%s\\n" "$2" "$3" > "$HOME/build"\n')
  const log = join(f.home, 'restarts')
  const running = join(f.home, 'running')
  writeFileSync(log, '')
  const data = name => join(f.home, name)
  for (const name of ['first', 'second']) {
    mkdirSync(join(data(name), 'openbubbles'), { recursive: true })
    writeFileSync(join(data(name), 'openbubbles/session.json'), '{}')
  }
  function cli(args, extra = {}) {
    const child = f.run(process.execPath, ['--input-type=module', '-e', `
      Object.defineProperty(process, 'platform', { value: 'linux' })
      await import('./bin/freebubbles')
    `, 'bin/freebubbles', '--json', ...args], extra)
    const value = JSON.parse(child.stdout)
    assert.equal(child.status, value.error ? 1 : 0)
    return value
  }
  return { ...f, cli, data, running, log }
}

test('reinstall applies changed receiver settings once and leaves unchanged settings running', t => {
  const f = cliFixture(t)
  const install = name => f.cli(['service', 'install'], { FREEBUBBLES_HOME: f.data(name) })
  assert.equal(install('first').enabled, true)
  assert.ok(readFileSync(f.running, 'utf8').includes(`FREEBUBBLES_HOME=${f.data('first')}"`))
  assert.equal(install('second').enabled, true)
  assert.ok(readFileSync(f.running, 'utf8').includes(`FREEBUBBLES_HOME=${f.data('second')}"`))
  assert.equal(readFileSync(f.log, 'utf8'), 'restart\n')
  assert.equal(install('second').enabled, true)
  assert.equal(readFileSync(f.log, 'utf8'), 'restart\n')
})

test('reinstall does not report success when the receiver kept its prior invocation', t => {
  const f = cliFixture(t)
  const install = name => f.cli(['service', 'install'], { FREEBUBBLES_HOME: f.data(name) })
  assert.equal(install('first').enabled, true)
  writeFileSync(join(f.home, 'stuck'), '')
  assert.equal(install('second').error?.code, 'service_not_restarted')
  rmSync(join(f.home, 'stuck'))
  assert.equal(install('second').enabled, true)
  assert.ok(readFileSync(f.running, 'utf8').includes(`FREEBUBBLES_HOME=${f.data('second')}"`))
  assert.equal(readFileSync(f.log, 'utf8'), 'restart\n')
})

test('a failed restart brings the previous active receiver back', t => {
  const f = cliFixture(t)
  const install = name => f.cli(['service', 'install'], { FREEBUBBLES_HOME: f.data(name) })
  assert.equal(install('first').enabled, true)
  const previous = readFileSync(f.running, 'utf8')
  writeFileSync(join(f.home, 'fail-once'), '')
  assert.ok(install('second').error)
  assert.equal(readFileSync(f.running, 'utf8'), previous)
  assert.equal(install('second').enabled, true)
  assert.notEqual(readFileSync(f.running, 'utf8'), previous)
})

function dailyFixture(t) {
  const f = cliFixture(t)
  const current = join(f.home, '.freebubbles/cli/current')
  mkdirSync(dirname(current), { recursive: true })
  symlinkSync(process.cwd(), current)
  assert.equal(f.cli(['service', 'install'], { FREEBUBBLES_HOME: f.data('first') }).enabled, true)
  assert.equal(f.cli(['update', '--auto']).enabled, true)
  const minutes = count => Date.now() / 1000 + count * 60
  const started = when => utimesSync(f.running, minutes(when), minutes(when))
  const published = when => lutimesSync(current, minutes(when), minutes(when))
  const installer = body => f.fake('bash', `#!/bin/sh\n${body}\n`)
  installer('exit 10')
  return { ...f, started, published, installer, daily: () => f.cli(['update', '--scheduled']), restarts: () => readFileSync(f.log, 'utf8') }
}

test('the daily check after an interrupted update restarts the receiver once', t => {
  const f = dailyFixture(t)
  f.started(-60)
  f.installer('cd "$HOME/.freebubbles/cli" && ln -s "$(readlink current)" next && rm current && mv next current\nexit 143')
  assert.equal(f.daily().error.code, 'update_failed')
  assert.equal(f.restarts(), '')

  writeFileSync(join(f.home, 'loaded'), 'settings from before the update')
  f.installer('exit 10')
  assert.equal(f.daily().updated, true)
  assert.equal(f.restarts(), 'restart\n')
  assert.equal(readFileSync(f.running, 'utf8'), readFileSync(join(f.home, '.config/systemd/user/freebubbles.service'), 'utf8'))
  assert.equal(f.daily().updated, false)
  assert.equal(f.daily().updated, false)
  assert.equal(f.restarts(), 'restart\n')
})

test('a daily check without a new release leaves a current or stopped receiver alone', t => {
  const f = dailyFixture(t)
  f.published(-60)
  f.started(-30)
  assert.equal(f.daily().updated, false)
  f.published(60)
  assert.equal(f.daily().updated, false)
  f.published(-10)
  rmSync(f.running)
  assert.equal(f.daily().updated, false)
  assert.equal(existsSync(f.running), false)
  f.cli(['service', 'uninstall'])
  assert.equal(f.daily().updated, false)
  assert.equal(existsSync(f.running), false)
  assert.equal(f.restarts(), '')
})

test('package update skips the engine for an archive-only install', t => {
  const f = cliFixture(t)
  const result = f.cli(['update'], { FREEBUBBLES_ENGINE: join(f.home, 'missing') })
  assert.equal(existsSync(join(f.home, 'build')), false)
  assert.equal(result.engine, false)
})

test('package update uses the installed receiver engine without forcing a runtime download', t => {
  const f = cliFixture(t)
  const engine = join(f.home, 'receiver engine')
  mkdirSync(join(engine, 'OpenBubbles'), { recursive: true })
  writeFileSync(join(engine, 'OpenBubbles/.archive-sha256'), 'a'.repeat(64))
  assert.equal(f.cli(['service', 'install'], { FREEBUBBLES_HOME: f.data('first'), FREEBUBBLES_ENGINE: engine }).enabled, true)
  const result = f.cli(['update'])
  assert.equal(result.engine, true)
  assert.equal(readFileSync(join(f.home, 'build'), 'utf8'), `${engine}\n\n`)
})

function engineFixture(t) {
  const f = sandbox(t)
  const dest = join(f.home, 'installed')
  const src = join(f.home, 'engine')
  const archive = join(f.home, 'runtime.tar.gz')
  const ob = join(dest, 'OpenBubbles')
  const previous = 'c'.repeat(64)
  const backend = 'lib/app/backend-jvm.jar'
  const adapter = join(dest, 'daemon.jar')
  const downloads = join(f.home, 'downloads')
  function runtime(dir, content) {
    mkdirSync(join(dir, 'lib/app'), { recursive: true })
    mkdirSync(join(dir, 'lib/runtime/bin'), { recursive: true })
    writeFileSync(join(dir, backend), content)
    writeFileSync(join(dir, 'lib/runtime/bin/java'), '#!/bin/sh\nexit 1\n', { mode: 0o700 })
  }
  runtime(ob, 'old runtime')
  runtime(join(f.home, 'OpenBubbles'), 'new runtime')
  assert.equal(f.run('tar', ['-czf', archive, '-C', f.home, 'OpenBubbles']).status, 0)
  const pin = sha256(archive)
  writeFileSync(join(ob, '.archive-sha256'), pin)
  writeFileSync(adapter, 'old adapter')
  mkdirSync(src)
  copyFileSync('engine/daemon.jar', join(src, 'daemon.jar'))
  writeFileSync(join(src, 'build.sh'), readFileSync('engine/build.sh', 'utf8')
    .replace(/(arch=x64\s+ob_sha=)[a-f0-9]{64}/, (_, prefix) => prefix + pin))
  f.fake('node', `#!/bin/sh
case "$1" in
  -p) echo linux-x64 ;;
  --input-type=module)
    [ -z "$OFFLINE" ] || exit 1
    printf 'runtime\\n' >> "$HOME/downloads"
    cp "$HOME/runtime.tar.gz" "$4" ;;
  *) exit 1 ;;
esac
`)
  f.fake('flock', '#!/bin/sh\nexit 0\n')
  f.fake('timeout', '#!/bin/sh\nshift\nexec "$@"\n')
  f.fake('sha256sum', `#!${process.execPath}
const { createHash } = require('node:crypto')
const { readFileSync } = require('node:fs')
console.log(createHash('sha256').update(readFileSync(0)).digest('hex') + '  -')
`)
  f.fake('mv', `#!${process.execPath}
const fs = require('node:fs')
const [src, dest] = process.argv.slice(-2)
if (process.env.FAIL_ADAPTER && dest.endsWith('/daemon.jar')) process.exit(1)
fs.renameSync(src, dest)
`)
  const build = (args = [], extra) => f.run('bash', [join(src, 'build.sh'), ...args, dest], extra)
  return { ...f, src, dest, ob, backend, adapter, downloads, previous, pin, build }
}

test('adapter update reuses a complete pinned runtime without a download', t => {
  const f = engineFixture(t)
  assert.equal(f.build().status, 0)
  assert.equal(existsSync(f.downloads), false)
  assert.equal(readFileSync(join(f.ob, f.backend), 'utf8'), 'old runtime')
  assert.equal(sha256(f.adapter), sha256('engine/daemon.jar'))
})

test('building without a destination uses the configured engine folder', t => {
  const f = engineFixture(t)
  const result = f.run('bash', [join(f.src, 'build.sh')], { FREEBUBBLES_ENGINE: dirname(f.adapter) })
  assert.equal(result.stdout.trim(), realpathSync(f.adapter))
  assert.equal(result.status, 0)
})

test('a corrupt bundled adapter cannot replace the installed adapter', t => {
  const f = engineFixture(t)
  writeFileSync(join(f.src, 'daemon.jar'), 'corrupt adapter')
  const result = f.build()
  assert.equal(result.status, 1)
  assert.match(result.stderr, /SHA-256 mismatch.*daemon.jar/)
  assert.equal(existsSync(f.downloads), false)
  assert.equal(readFileSync(f.adapter, 'utf8'), 'old adapter')
})

test('an adapter publish failure rolls a newly staged runtime back', t => {
  const f = engineFixture(t)
  writeFileSync(join(f.ob, '.archive-sha256'), f.previous)
  const result = f.build([], { FAIL_ADAPTER: '1' })
  assert.equal(result.status, 1)
  assert.equal(readFileSync(f.downloads, 'utf8'), 'runtime\n')
  assert.equal(readFileSync(join(f.ob, f.backend), 'utf8'), 'old runtime')
  assert.equal(readFileSync(join(f.ob, '.archive-sha256'), 'utf8'), f.previous)
  assert.equal(readFileSync(f.adapter, 'utf8'), 'old adapter')
})

test('an incomplete managed runtime with a matching pin is repaired', t => {
  const f = engineFixture(t)
  rmSync(join(f.ob, f.backend))
  const result = f.build()
  assert.equal(result.status, 0, result.stderr)
  assert.equal(readFileSync(f.downloads, 'utf8'), 'runtime\n')
  assert.equal(readFileSync(join(f.ob, f.backend), 'utf8'), 'new runtime')
  assert.equal(sha256(f.adapter), sha256('engine/daemon.jar'))
})

function engineSwitch(t, installed = true) {
  const f = engineFixture(t)
  const app = join(f.home, 'app')
  mkdirSync(app)
  for (const name of ['bin', 'src']) cpSync(name, join(app, name), { recursive: true })
  copyFileSync('package.json', join(app, 'package.json'))
  symlinkSync(realpathSync('node_modules'), join(app, 'node_modules'))
  symlinkSync(f.src, join(app, 'engine'))
  if (installed) writeFileSync(join(f.ob, '.archive-sha256'), f.previous)
  else rmSync(f.dest, { recursive: true })

  const saved = join(f.home, 'saved')
  const old = ['old runtime', f.previous, sha256Of(f.adapter)].join()
  if (installed) cpSync(f.dest, saved, { recursive: true })
  const reset = () => {
    rmSync(f.dest, { recursive: true, force: true })
    if (installed) cpSync(saved, f.dest, { recursive: true })
  }
  const read = path => existsSync(path) ? readFileSync(path, 'utf8').trim() : 'none'
  const engine = () => {
    const parts = [read(join(f.ob, f.backend)), read(join(f.ob, '.archive-sha256')), sha256Of(f.adapter)]
    if (!existsSync(join(f.ob, 'lib/runtime/bin/java')) || parts[0] === 'none') return 'none'
    if (parts.join() === old) return 'old'
    return parts.join() === ['new runtime', f.pin, sha256('engine/daemon.jar')].join() ? 'new' : 'mixed'
  }
  const leftovers = () => [f.dest, f.ob].flatMap(dir => existsSync(dir) ? readdirSync(dir) : [])
    .filter(name => !['OpenBubbles', 'daemon.jar', 'lib', '.archive-sha256'].includes(name))
  const update = extra => {
    const child = f.run(process.execPath, ['--input-type=module', '-e', `
      Object.defineProperty(process, 'platform', { value: 'linux' })
      await import(${JSON.stringify(join(app, 'bin/freebubbles'))})
    `, join(app, 'bin/freebubbles'), '--json', 'update'], { FREEBUBBLES_ENGINE: f.dest, ...extra })
    return JSON.parse(child.stdout)
  }

  const cut = join(f.home, 'cut')
  const count = join(cut, 'count')
  mkdirSync(cut)
  for (const name of ['mkdir', 'cp', 'tar', 'mv', 'rm']) {
    const real = [f.bin, '/bin', '/usr/bin'].map(dir => join(dir, name)).find(existsSync)
    writeFileSync(join(cut, name), `#!/bin/sh
echo "${name} $*" >> "${count}"
n=0; while read -r _; do n=$((n + 1)); done < "${count}"
case "$CUT" in
  KILL) [ "$n" != "$CUT_AT" ] || { kill -KILL "$PPID"; exit 1; } ;;
  TERM) [ "$n" != "$CUT_AT" ] || kill -TERM "$PPID" ;;
  STOP) [ "$n" -lt "$CUT_AT" ] || kill -TERM "$PPID" $$ ;;
esac
exec ${real} "$@"
`, { mode: 0o700 })
  }
  const interrupt = (CUT, at) => {
    writeFileSync(count, '')
    const child = f.build([], { CUT, CUT_AT: String(at), PATH: `${cut}:${f.env.PATH}` })
    const changes = readFileSync(count, 'utf8').trim().split('\n')
    return { ...child, reached: changes.length >= at, point: changes[at - 1]?.replaceAll(realpathSync(f.home), '~').replace(/\.build\.\w+/g, '.build.X') }
  }
  return { ...f, reset, engine, leftovers, update, interrupt }
}

const sha256Of = path => existsSync(path) ? sha256(path) : 'none'

for (const [cut, name] of [['TERM', 'one stop'], ['STOP', 'a repeated stop of the whole job']]) {
  test(`${name} at any change of an engine update leaves one whole engine and no other files`, t => {
    const f = engineSwitch(t)
    const failures = []
    const seen = new Set()
    for (let at = 1; ; at++) {
      const result = f.interrupt(cut, at)
      const engine = f.engine()
      if (!result.reached) {
        assert.equal(result.status, 0, result.stderr)
        assert.equal(engine, 'new')
        break
      }
      seen.add(engine)
      if (!['old', 'new'].includes(engine)) failures.push(`${result.point}: ${engine} engine`)
      if (f.leftovers().length) failures.push(`${result.point}: left ${f.leftovers()}`)
      if (engine === 'old' && result.status === 0) failures.push(`${result.point}: reported success`)
      f.reset()
    }
    assert.deepEqual(failures, [])
    assert.ok(seen.has('old'))
  })
}

test('an engine update killed at any change keeps the old engine without a network and finishes with one', t => {
  const f = engineSwitch(t)
  const failures = []
  const seen = new Set()
  for (let at = 1; ; at++) {
    const result = f.interrupt('KILL', at)
    if (!result.reached) break
    const killed = f.engine()
    seen.add(killed)
    if (killed === 'mixed') failures.push(`${result.point}: mixed engine`)
    const offline = f.update({ OFFLINE: '1' })
    const kept = f.engine()
    if (!['old', 'new'].includes(kept)) failures.push(`${result.point}: ${kept} engine after an update without a network`)
    if (kept !== 'new' && offline.error?.code !== 'update_failed') failures.push(`${result.point}: an update without a network reported ${JSON.stringify(offline)}`)
    const online = f.update()
    if (online.engine !== true || f.engine() !== 'new') failures.push(`${result.point}: the next update left the ${f.engine()} engine and reported ${JSON.stringify(online)}`)
    if (f.leftovers().some(name => !name.startsWith('.build.'))) failures.push(`${result.point}: left ${f.leftovers()}`)
    f.reset()
  }
  assert.deepEqual(failures, [])
  assert.ok(seen.has('none') && seen.has('old') && seen.has('new'), [...seen].join())
})

test('a recovery killed at any change still has the old engine for the next one', t => {
  const f = engineSwitch(t)
  let at = 1
  while (f.interrupt('KILL', at).reached && f.engine() !== 'none') { f.reset(); at++ }
  while (f.engine() === 'none') { f.reset(); f.interrupt('KILL', at++) }
  const last = at - 2
  for (at = 1; ; at++) {
    f.reset()
    f.interrupt('KILL', last)
    assert.equal(f.engine(), 'none')
    const result = f.interrupt('KILL', at)
    if (!result.reached) break
    assert.equal(f.update({ OFFLINE: '1' }).error?.code, f.engine() === 'new' ? undefined : 'update_failed', result.point)
    assert.ok(['old', 'new'].includes(f.engine()), `${result.point}: ${f.engine()} engine`)
  }
  assert.equal(f.engine(), 'new')
})

test('an update with nothing new downloads nothing and changes no engine file', t => {
  const f = engineSwitch(t)
  assert.equal(f.update().engine, true)
  assert.equal(f.engine(), 'new')
  const files = () => readdirSync(f.dest, { recursive: true }).sort()
    .map(name => [name, statSync(join(f.dest, name)).ino, statSync(join(f.dest, name)).mtimeMs].join())
    .filter(line => !line.startsWith('OpenBubbles/lib/runtime/lib'))
  const before = files()
  rmSync(f.downloads)
  assert.equal(f.update({ OFFLINE: '1' }).engine, true)
  assert.deepEqual(files(), before)
  assert.equal(existsSync(f.downloads), false)
})

test('a first engine install killed at any change finishes on the next run', t => {
  const f = engineSwitch(t, false)
  for (let at = 1; ; at++) {
    const result = f.interrupt('KILL', at)
    if (!result.reached) break
    assert.ok(['none', 'new'].includes(f.engine()), result.point)
    const next = f.build()
    assert.equal(next.status, 0, `${result.point}\n${next.stderr}`)
    assert.equal(f.engine(), 'new', result.point)
    f.reset()
  }
})

test('files that this installer does not manage stay as they are', t => {
  const f = engineSwitch(t)
  rmSync(join(f.ob, '.archive-sha256'))
  mkdirSync(join(f.ob, 'previous/lib'), { recursive: true })
  writeFileSync(join(f.ob, 'previous/lib/mine'), 'mine')
  rmSync(join(f.ob, 'lib'), { recursive: true })
  const result = f.build()
  assert.equal(result.status, 1)
  assert.match(result.stderr, /not managed by this installer/)
  assert.deepEqual(readdirSync(f.ob), ['previous'])
  assert.equal(readFileSync(join(f.ob, 'previous/lib/mine'), 'utf8'), 'mine')
})

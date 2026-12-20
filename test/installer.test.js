import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

const token = 'ghp_fake_token_never_printed'
const commit = digit => digit.repeat(40)

const fakes = {
  gh: `#!/bin/sh
printf 'gh %s\\n' "$*" >> "$FAKE_LOG"
if [ "$1 $2" = "auth status" ]; then [ -z "$FAKE_GH_LOGGED_OUT" ]; exit; fi
for last; do :; done
case "$last" in
  repos/whyyagswhy/freebubbles/commits/main) cat "$FAKE_ROOT/main" ;;
  repos/whyyagswhy/freebubbles/commits/refs%2Fheads%2Ffeat%2Flive-engine) cat "$FAKE_ROOT/preview" ;;
  repos/whyyagswhy/freebubbles/commits/refs%2Fheads%2F_preview%2F0.5.0-rc%2B1) cat "$FAKE_ROOT/preview" ;;
  repos/whyyagswhy/freebubbles/tarball/*) cat "$FAKE_ROOT/archives/\${last##*/}.tar.gz" ;;
  *) exit 1 ;;
esac
`,
  curl: `#!/bin/sh
printf 'curl %s\\n' "$*" >> "$FAKE_LOG"
echo 'curl: (22) The requested URL returned error: 404' >&2
exit 22
`,
  npm: `#!/bin/sh
cat > /dev/null
printf 'npm %s\\n' "$*" >> "$FAKE_LOG"
[ -z "$FAKE_NPM_FAIL" ] || exit 1
mkdir node_modules
`,
  uname: `#!/bin/sh
echo "\${FAKE_OS:-Darwin}"
`
}

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'bubbles-install-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const home = join(root, 'home')
  const fake = join(root, 'fake')
  for (const dir of [home, fake, join(root, 'archives')]) mkdirSync(dir)
  for (const [name, body] of Object.entries(fakes)) writeFileSync(join(fake, name), body, { mode: 0o755 })
  symlinkSync(process.execPath, join(fake, 'node'))
  const env = {
    HOME: home,
    PATH: `${fake}:/usr/bin:/bin`,
    SHELL: '/bin/zsh',
    GH_TOKEN: token,
    FAKE_ROOT: root,
    FAKE_LOG: join(root, 'log'),
    FREEBUBBLES_ENGINE: join(root, 'engine')
  }
  const cli = join(home, '.freebubbles/cli')

  function publish(sha) {
    const top = join(root, 'src', `whyyagswhy-freebubbles-${sha.slice(0, 7)}`)
    mkdirSync(join(top, 'bin'), { recursive: true })
    mkdirSync(join(top, 'engine'))
    writeFileSync(join(top, 'package.json'), '{"name":"freebubbles"}\n')
    writeFileSync(join(top, 'package-lock.json'), '{}\n')
    writeFileSync(join(top, 'bin/freebubbles'), `#!/bin/sh\necho "freebubbles ${sha}"\n`)
    writeFileSync(join(top, 'engine/build.sh'), `printf 'build %s current=%s script=%s\\n' "$*" "$(readlink "$HOME/.freebubbles/cli/current")" "$0" >> "$FAKE_LOG"
exit "\${FAKE_BUILD_FAIL:-0}"
`)
    copyFileSync('install.sh', join(top, 'install.sh'))
    const tar = spawnSync('tar', ['-czf', join(root, 'archives', `${sha}.tar.gz`), '-C', join(root, 'src'), top.split('/').pop()])
    assert.equal(tar.status, 0)
    writeFileSync(join(root, 'main'), sha + '\n')
  }

  function run(args = [], extra = {}, script = 'install.sh') {
    writeFileSync(env.FAKE_LOG, '')
    const child = spawnSync('bash', [script, ...args], { env: { ...env, ...extra }, encoding: 'utf8', timeout: 20000 })
    assert.doesNotMatch(child.stdout + child.stderr, new RegExp(token))
    return { ...child, log: readFileSync(env.FAKE_LOG, 'utf8') }
  }

  function install() {
    const result = run()
    assert.equal(result.status, 0, result.stderr)
    return result
  }

  const update = (args, extra) => run(args, extra, join(cli, 'current/install.sh'))
  const current = () => readlinkSync(join(cli, 'current'))
  const releases = () => readdirSync(join(cli, 'releases')).sort()
  return { home, env, cli, publish, run, install, update, current, releases }
}

test('piped install publishes main as a versioned release and links it on PATH once', t => {
  const f = fixture(t)
  f.publish(commit('a'))
  const piped = spawnSync('bash', ['-s'], { input: readFileSync('install.sh'), env: { ...f.env }, encoding: 'utf8', timeout: 20000 })
  assert.equal(piped.status, 0, piped.stderr)
  assert.match(f.current(), new RegExp(`^releases/${commit('a')}\\.\\w+$`))
  assert.equal(readFileSync(join(f.cli, 'current/.freebubbles-commit'), 'utf8'), commit('a') + '\n')
  const link = join(f.home, '.local/bin/freebubbles')
  assert.equal(readlinkSync(link), join(f.cli, 'current/bin/freebubbles'))
  assert.equal(spawnSync(link, { encoding: 'utf8' }).stdout, `freebubbles ${commit('a')}\n`)

  const again = f.install()
  assert.match(again.log, /^gh api --hostname github\.com -H Accept: application\/vnd\.github\.sha repos\/whyyagswhy\/freebubbles\/commits\/main$/m)
  assert.match(again.log, /^gh api --hostname github\.com .* repos\/whyyagswhy\/freebubbles\/tarball\/a{40}$/m)
  assert.match(again.log, /^npm ci --ignore-scripts --no-audit --no-fund$/m)
  assert.doesNotMatch(again.log, /^build /m)
  const rc = readFileSync(join(f.home, '.zshrc'), 'utf8')
  assert.equal(rc.split(`export PATH="${join(f.home, '.local/bin')}:$PATH"`).length, 2)
  assert.equal(f.releases().length, 2)
})

test('install leaves an unrelated freebubbles command and PATH setup alone', t => {
  const f = fixture(t)
  f.publish(commit('a'))
  const link = join(f.home, '.local/bin/freebubbles')
  mkdirSync(join(f.home, '.local/bin'), { recursive: true })
  writeFileSync(link, 'mine\n')
  const refused = f.run()
  assert.equal(refused.status, 1)
  assert.match(refused.stderr, /already exists and is not a freebubbles link/)
  assert.equal(readFileSync(link, 'utf8'), 'mine\n')
  assert.equal(existsSync(join(f.cli, 'current')), false)

  rmSync(link)
  const onPath = f.run([], { PATH: `${f.env.PATH}:${join(f.home, '.local/bin')}` })
  assert.equal(onPath.status, 0, onPath.stderr)
  assert.equal(existsSync(join(f.home, '.zshrc')), false)
})

function installedEngine(f) {
  const runtime = join(f.env.FREEBUBBLES_ENGINE, 'OpenBubbles')
  mkdirSync(runtime, { recursive: true })
  writeFileSync(join(runtime, '.archive-sha256'), 'a'.repeat(64))
}

test('Linux update refreshes the engine from the new release before publishing it', t => {
  const f = fixture(t)
  installedEngine(f)
  f.publish(commit('a'))
  f.install()
  const first = f.current()
  f.publish(commit('b'))
  const updated = f.update(['--update'], { FAKE_OS: 'Linux' })
  assert.equal(updated.status, 0, updated.stderr)
  const second = f.current()
  assert.match(second, new RegExp(`^releases/${commit('b')}\\.`))
  const build = updated.log.match(/^build (.*) current=(.*) script=(.*)$/m)
  assert.deepEqual(build.slice(1), [f.env.FREEBUBBLES_ENGINE, first, join(f.cli, second, 'engine/build.sh')])

  f.publish(commit('c'))
  assert.equal(f.update(['--update'], { FAKE_OS: 'Linux' }).status, 0)
  assert.deepEqual(f.releases(), [second, f.current()].map(path => path.split('/').pop()).sort())
})

test('failed engine refresh or npm ci keeps the installed release', t => {
  const f = fixture(t)
  installedEngine(f)
  f.publish(commit('a'))
  f.install()
  const installed = f.current()
  f.publish(commit('b'))
  for (const extra of [{ FAKE_OS: 'Linux', FAKE_BUILD_FAIL: '1' }, { FAKE_NPM_FAIL: '1' }]) {
    const failed = f.update(['--update'], extra)
    assert.equal(failed.status, 1)
    assert.match(failed.stderr, /The installed CLI was not changed/)
    assert.equal(f.current(), installed)
    assert.deepEqual(f.releases(), [installed.split('/').pop()])
    assert.deepEqual(readdirSync(f.cli).sort(), ['current', 'releases'])
  }
})

test('macOS update refreshes the CLI without building the engine', t => {
  const f = fixture(t)
  f.publish(commit('a'))
  f.install()
  f.publish(commit('b'))
  const updated = f.update(['--update'])
  assert.equal(updated.status, 0, updated.stderr)
  assert.doesNotMatch(updated.log, /^build /m)
  assert.match(f.current(), new RegExp(`^releases/${commit('b')}\\.`))
})

test('check-update exits 10 without downloading when main is unchanged', t => {
  const f = fixture(t)
  installedEngine(f)
  f.publish(commit('a'))
  f.install()
  const installed = f.current()
  const unchanged = f.update(['--check-update'], { FAKE_OS: 'Linux' })
  assert.equal(unchanged.status, 10, unchanged.stderr)
  assert.doesNotMatch(unchanged.log, /tarball|^npm |^build /m)
  assert.equal(f.current(), installed)

  f.publish(commit('b'))
  const changed = f.update(['--check-update'], { FAKE_OS: 'Linux' })
  assert.equal(changed.status, 0, changed.stderr)
  assert.ok(changed.log.includes(`build ${f.env.FREEBUBBLES_ENGINE} current=${installed} `))
  assert.match(f.current(), new RegExp(`^releases/${commit('b')}\\.`))
})

test('an archive-only Linux upgrade does not install a live engine', t => {
  const f = fixture(t)
  f.publish(commit('a'))
  f.install()
  f.publish(commit('b'))
  const changed = f.update(['--update'], { FAKE_OS: 'Linux' })
  assert.equal(changed.status, 0, changed.stderr)
  assert.doesNotMatch(changed.log, /^build /m)
  assert.match(f.current(), new RegExp(`^releases/${commit('b')}\\.`))
})

test('update modes require an existing install', t => {
  const f = fixture(t)
  f.publish(commit('a'))
  for (const mode of ['--update', '--check-update']) {
    const refused = f.run([mode])
    assert.equal(refused.status, 1)
    assert.match(refused.stderr, /not installed/)
    assert.equal(refused.log, '')
  }
})

test('a preview install tracks its branch across updates until reinstalled from main', t => {
  const f = fixture(t)
  f.publish(commit('a'))
  f.publish(commit('b'))
  writeFileSync(join(f.env.FAKE_ROOT, 'preview'), commit('a'))
  const first = f.run(['--branch', 'feat/live-engine'])
  assert.equal(first.status, 0, first.stderr)
  assert.ok(f.current().startsWith(`releases/${commit('a')}.`))
  assert.equal(f.update(['--check-update']).status, 10)
  writeFileSync(join(f.env.FAKE_ROOT, 'preview'), commit('b'))
  assert.equal(f.update(['--check-update']).status, 0)
  assert.ok(f.current().startsWith(`releases/${commit('b')}.`))
  f.publish(commit('c'))
  f.install()
  assert.equal(f.update(['--check-update']).status, 10)
  assert.ok(f.current().startsWith(`releases/${commit('c')}.`))
})

test('uninstall removes only managed releases and the owned link', t => {
  const f = fixture(t)
  f.publish(commit('a'))
  f.install()
  const link = join(f.home, '.local/bin/freebubbles')
  const state = join(f.home, '.freebubbles/state')
  mkdirSync(state)
  mkdirSync(join(f.cli, 'releases/other'))
  const removed = f.update(['--uninstall'])
  assert.equal(removed.status, 0, removed.stderr)
  assert.equal(removed.log, '')
  assert.equal(readdirSync(join(f.home, '.local/bin')).includes('freebubbles'), false)
  assert.equal(readdirSync(f.cli).includes('current'), false)
  assert.deepEqual(f.releases(), ['other'])
  assert.ok(existsSync(state))
  writeFileSync(link, 'mine')
  assert.equal(f.run(['--uninstall']).status, 1)
  assert.equal(readFileSync(link, 'utf8'), 'mine')
})

test('preview installs and updates accept branch names with URL punctuation', t => {
  const f = fixture(t)
  f.publish(commit('a'))
  writeFileSync(join(f.env.FAKE_ROOT, 'preview'), commit('a'))
  const first = f.run(['--branch', '_preview/0.5.0-rc+1'])
  assert.equal(first.status, 0, first.stderr)
  assert.equal(f.update(['--check-update']).status, 10)
})

test('private repo without GitHub CLI access fails closed', t => {
  const f = fixture(t)
  f.publish(commit('a'))
  const failed = f.run([], { FAKE_GH_LOGGED_OUT: '1' })
  assert.equal(failed.status, 1)
  assert.match(failed.stderr, /private: run 'gh auth login'/)
  assert.match(failed.log, /^curl .*https:\/\/api\.github\.com\/repos\/whyyagswhy\/freebubbles\/commits\/main$/m)
  assert.doesNotMatch(failed.log, /^gh api /m)
  assert.equal(existsSync(join(f.cli, 'current')), false)
  assert.deepEqual(readdirSync(f.cli).sort(), ['releases'])
})

test('download failures do not claim the public repository is private or return a second SHA error', t => {
  const f = fixture(t)
  const failed = f.run([], { FAKE_GH_LOGGED_OUT: '1' })
  assert.equal(failed.status, 1)
  assert.doesNotMatch(failed.stderr, /it is private|invalid commit/i)
  assert.match(failed.stderr, /404/)
})

test('a missing downloader is diagnosed before attempting a download', t => {
  const f = fixture(t)
  const path = join(f.home, 'tools')
  mkdirSync(path)
  for (const name of ['bash', 'tar', 'mkdir', 'rm']) {
    symlinkSync(existsSync('/bin/' + name) ? '/bin/' + name : '/usr/bin/' + name, join(path, name))
  }
  symlinkSync(process.execPath, join(path, 'node'))
  symlinkSync(join(f.env.FAKE_ROOT, 'fake/npm'), join(path, 'npm'))
  const failed = f.run([], { PATH: path })
  assert.equal(failed.status, 1)
  assert.match(failed.stderr, /install curl/i)
  assert.doesNotMatch(failed.stderr, /private/i)
})

test('piped install without SHELL still installs and adds one PATH line', t => {
  const f = fixture(t)
  f.publish(commit('a'))
  const env = { ...f.env }
  delete env.SHELL
  const piped = spawnSync('bash', ['-s'], { input: readFileSync('install.sh'), env, encoding: 'utf8', timeout: 20000 })
  assert.equal(piped.status, 0, piped.stderr)
  const rcs = ['.zshrc', '.bashrc', '.bash_profile', '.profile', '.config/fish/conf.d/freebubbles.fish']
    .map(name => join(f.home, name)).filter(existsSync)
  assert.equal(rcs.length, 1)
  assert.match(readFileSync(rcs[0], 'utf8'), /\.local\/bin/)
})

test('install fails closed on locks and current links it does not own', t => {
  const f = fixture(t)
  f.publish(commit('a'))
  mkdirSync(join(f.cli, '.lock'), { recursive: true })
  const unowned = f.run()
  assert.equal(unowned.status, 1)
  assert.match(unowned.stderr, /no running install owns it/)
  assert.deepEqual(readdirSync(join(f.cli, '.lock')), [])

  rmSync(join(f.cli, '.lock'), { recursive: true })
  symlinkSync(String(process.pid), join(f.cli, '.lock'))
  const busy = f.run()
  assert.equal(busy.status, 1)
  assert.match(busy.stderr, new RegExp(`install is running \\(pid ${process.pid}\\)`))
  assert.equal(readlinkSync(join(f.cli, '.lock')), String(process.pid))

  rmSync(join(f.cli, '.lock'))
  symlinkSync('/elsewhere', join(f.cli, 'current'))
  const foreign = f.run()
  assert.equal(foreign.status, 1)
  assert.match(foreign.stderr, /current exists and is not a freebubbles link/)
  assert.equal(readlinkSync(join(f.cli, 'current')), '/elsewhere')
  assert.equal(foreign.log, '')
})

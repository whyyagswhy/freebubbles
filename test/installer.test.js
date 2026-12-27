import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, cpSync, existsSync, lutimesSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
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

  function publish(sha, script = 'install.sh', command = `#!/bin/sh\necho "freebubbles ${sha}\${*:+ $*}"\n`) {
    const top = join(root, 'src', `whyyagswhy-freebubbles-${sha.slice(0, 7)}`)
    mkdirSync(join(top, 'bin'), { recursive: true })
    mkdirSync(join(top, 'engine'))
    writeFileSync(join(top, 'package.json'), '{"name":"freebubbles"}\n')
    writeFileSync(join(top, 'package-lock.json'), '{}\n')
    writeFileSync(join(top, 'bin/freebubbles'), command)
    writeFileSync(join(top, 'engine/build.sh'), `printf 'build %s current=%s script=%s\\n' "$*" "$(readlink "$HOME/.freebubbles/cli/current")" "$0" >> "$FAKE_LOG"
exit "\${FAKE_BUILD_FAIL:-0}"
`)
    copyFileSync(script, join(top, 'install.sh'))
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

test('Linux setup recovery command works when HOME contains spaces', t => {
  const { env } = fixture(t)
  env.HOME = join(env.HOME, 'Sam Jones')
  env.FAKE_OS = 'Linux'
  const bin = join(env.HOME, '.local/bin')
  mkdirSync(bin, { recursive: true })
  writeFileSync(join(bin, 'freebubbles'), `#!/bin/sh
[ "$#" -gt 1 ] || exit 1
printf '%s\\n' "$@"
`, { mode: 0o755 })

  const functions = readFileSync('install.sh', 'utf8').match(/^(?:say|next_step)\(\) \{.*?^}/gms)
  const shell = input => spawnSync('bash', ['-s'], { input, env, encoding: 'utf8', timeout: 5000 })
  const result = shell(`${functions.join('\n')}\nlink="$HOME/.local/bin/freebubbles"\nnext_step abc123`)
  const hint = result.stderr.match(/^Next: (.+)$/m)
  assert.ok(hint, result.stderr)
  const retry = shell(hint[1])
  assert.equal(retry.status, 0, retry.stderr)
  assert.equal(retry.stdout, 'setup\n--json\n')
})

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

function interruptPublication(f, signal, before) {
  const real = join(f.env.FAKE_ROOT, 'fake/node')
  const wrapped = join(f.env.FAKE_ROOT, 'interrupt')
  const sent = join(wrapped, 'sent')
  mkdirSync(wrapped)
  writeFileSync(join(wrapped, 'node'), `#!/bin/sh
for last; do :; done
[ "$1 $last" = "-e $HOME/.freebubbles/cli/current" ] || exec "${real}" "$@"
interrupt() {
  [ "$(readlink "$HOME/.freebubbles/cli/.lock")" = "$PPID" ] || exit 1
  kill -${signal} "$PPID" && : > "${sent}"
}
if ${before}; then interrupt; sleep 1; exec "${real}" "$@"; fi
"${real}" "$@" || exit
interrupt
`, { mode: 0o755 })
  return { env: { PATH: `${wrapped}:${f.env.PATH}` }, sent: () => existsSync(sent) }
}

for (const signal of ['HUP', 'INT', 'TERM']) {
  for (const before of [true, false]) {
    const when = `${signal} to the installer just ${before ? 'before' : 'after'} it publishes a release`
    test(`${when} leaves a working command that the next update replaces`, t => {
      const f = fixture(t)
      f.publish(commit('a'))
      f.install()
      const first = f.current()
      const command = () => spawnSync(join(f.home, '.local/bin/freebubbles'), { encoding: 'utf8' }).stdout
      f.publish(commit('b'))
      const cut = interruptPublication(f, signal, before)
      const interrupted = f.update(['--update'], cut.env)
      assert.ok(cut.sent())
      assert.equal(command(), `freebubbles ${commit('b')}\n`)
      assert.notEqual(interrupted.status, 0)
      const second = f.current()
      assert.deepEqual(f.releases(), [first, second].map(path => path.split('/').pop()))
      assert.deepEqual(readdirSync(f.cli).sort(), ['current', 'releases'])

      assert.equal(f.update(['--check-update']).status, 10)
      f.publish(commit('c'))
      const updated = f.update(['--check-update'])
      assert.equal(updated.status, 0, updated.stderr)
      assert.equal(command(), `freebubbles ${commit('c')}\n`)
      assert.deepEqual(f.releases(), [second, f.current()].map(path => path.split('/').pop()))
    })
  }
}

test('a first install interrupted after it publishes a release finishes on the next run', t => {
  const f = fixture(t)
  f.publish(commit('a'))
  const cut = interruptPublication(f, 'TERM', false)
  assert.equal(f.run([], cut.env).status, 143)
  assert.ok(cut.sent())
  assert.equal(spawnSync(join(f.cli, 'current/bin/freebubbles'), { encoding: 'utf8' }).stdout, `freebubbles ${commit('a')}\n`)
  f.install()
  assert.equal(spawnSync(join(f.home, '.local/bin/freebubbles'), { encoding: 'utf8' }).stdout, `freebubbles ${commit('a')}\n`)
})

test('an update that cannot publish keeps the installed release and the next update clears its files', t => {
  const f = fixture(t)
  f.publish(commit('a'))
  f.install()
  const first = f.current()
  f.publish(commit('b'))
  const bin = join(f.env.FAKE_ROOT, 'broken')
  mkdirSync(bin)
  writeFileSync(join(bin, 'node'), `#!/bin/sh
case "$2" in *renameSync*) exit 1 ;; esac
exec "$FAKE_ROOT/fake/node" "$@"
`, { mode: 0o755 })
  const failed = f.update(['--update'], { PATH: `${bin}:${f.env.PATH}` })
  assert.equal(failed.status, 1)
  assert.match(failed.stderr, /Cannot publish/)
  assert.equal(f.current(), first)
  assert.equal(spawnSync(join(f.home, '.local/bin/freebubbles'), { encoding: 'utf8' }).stdout, `freebubbles ${commit('a')}\n`)

  assert.equal(f.update(['--check-update']).status, 0)
  assert.deepEqual(f.releases(), [first, f.current()].map(path => path.split('/').pop()))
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

function withoutNode(t, installed) {
  const f = fixture(t)
  f.publish(commit('a'))
  const root = f.env.FAKE_ROOT
  const top = join(root, 'node-dist')
  mkdirSync(join(top, 'bin'), { recursive: true })
  mkdirSync(join(top, 'include'))
  writeFileSync(join(top, 'bin/node'), `#!/bin/sh
case "$*" in "-p process.versions.node") echo 24.24.0 ;; *) exec ${process.execPath} "$@" ;; esac
`, { mode: 0o755 })
  copyFileSync(join(root, 'fake/npm'), join(top, 'bin/npm'))
  assert.equal(spawnSync('tar', ['-czf', join(root, 'node.tar.gz'), '-C', root, 'node-dist']).status, 0)
  writeFileSync(join(root, 'fake/curl'), '#!/bin/sh\nprintf "curl %s\\n" "$*" >> "$FAKE_LOG"\nwhile [ "$1" != -o ]; do shift; done\ncp "$FAKE_ROOT/node.tar.gz" "$2"\n', { mode: 0o755 })
  writeFileSync(join(root, 'fake/uname'), '#!/bin/sh\n[ "$1" = -m ] && echo x86_64 || echo Linux\n', { mode: 0o755 })
  rmSync(join(root, 'fake/node'))
  if (installed) writeFileSync(join(root, 'fake/node'), installed, { mode: 0o755 })
  else for (const name of ['bash', 'tar', 'mkdir', 'rm', 'ln', 'readlink', 'mktemp', 'mv', 'cat', 'chmod', 'dirname', 'basename', 'cp', 'grep', 'sh', 'gzip', 'env', 'shasum', 'sha256sum']) {
    const real = ['/bin/', '/usr/bin/'].map(dir => dir + name).find(existsSync)
    if (real) symlinkSync(real, join(root, 'fake', name))
  }
  const digest = createHash('sha256').update(readFileSync(join(root, 'node.tar.gz'))).digest('hex')
  const script = join(root, 'pinned.sh')
  writeFileSync(script, readFileSync('install.sh', 'utf8').replace(/^(readonly node_sha_x64=).*$/m, '$1' + digest))
  const path = installed ? f.env.PATH : join(root, 'fake')
  return { ...f, install: (file = script) => f.run([], { PATH: path }, file), node: join(f.home, '.freebubbles/node') }
}

for (const [name, installed] of [['no Node', ''], ['an old Node', '#!/bin/sh\nexit 1\n']]) {
  test(`Linux with ${name} gets one verified private Node and keeps it on a second run`, t => {
    const f = withoutNode(t, installed)
    const first = f.install()
    assert.equal(first.status, 0, first.stderr)
    assert.match(first.log, /nodejs\.org\/dist\/v24\.24\.0\/node-v24\.24\.0-linux-x64\.tar\.gz/)
    assert.equal(existsSync(join(f.node, 'bin/node')), true)
    assert.equal(existsSync(join(f.node, 'include')), false)
    assert.match(first.stderr, /Installed freebubbles a{12}\.\nfreebubbles a{40} setup\n$/)
    const second = f.install()
    assert.equal(second.status, 0, second.stderr)
    assert.doesNotMatch(second.log, /nodejs\.org/)
    assert.deepEqual(readdirSync(f.cli).sort(), ['current', 'releases'])
  })
}

test('a private Node with the wrong checksum is never installed', t => {
  const f = withoutNode(t, '')
  const refused = f.install('install.sh')
  assert.equal(refused.status, 1)
  assert.match(refused.stderr, /does not match its pinned checksum/)
  assert.equal(existsSync(f.node), false)
  assert.deepEqual(readdirSync(f.cli), ['releases'])
})

function pinnedNodeBump(t, layout) {
  const f = withoutNode(t, '')
  const root = f.env.FAKE_ROOT
  const fake = join(root, 'fake')
  const pinned = join(root, 'pinned.sh')
  const bumped = join(root, 'bumped.sh')
  const next = join(root, 'next')
  const launch = readFileSync('bin/freebubbles', 'utf8').split('\n').slice(0, 2).join('\n')
  const release = (sha, script) => f.publish(sha, script, `${launch}\nconsole.log('freebubbles ${sha}')\n`)
  release(commit('c'), pinned)
  const first = f.install()
  assert.equal(first.status, 0, first.stderr)
  if (layout === 'the 0.6.5 layout') {
    rmSync(f.node, { recursive: true })
    cpSync(join(root, 'node-dist'), f.node, { recursive: true })
  }

  mkdirSync(next)
  cpSync(join(root, 'node-dist'), join(next, 'node-dist'), { recursive: true })
  const node = join(next, 'node-dist/bin/node')
  writeFileSync(node, readFileSync(node, 'utf8').replace('24.24.0', '24.25.0'))
  const npm = join(next, 'node-dist/bin/npm')
  writeFileSync(npm, readFileSync(npm, 'utf8').replace("'npm %s", "'next npm %s"))
  assert.equal(spawnSync('tar', ['-czf', join(next, 'node.tar.gz'), '-C', next, 'node-dist']).status, 0)
  writeFileSync(join(fake, 'curl'), readFileSync(join(fake, 'curl'), 'utf8')
    .replace('while', 'case "$*" in *v24.25.0*) FAKE_ROOT="$FAKE_ROOT/next" ;; esac\nwhile'))
  const digest = createHash('sha256').update(readFileSync(join(next, 'node.tar.gz'))).digest('hex')
  writeFileSync(bumped, readFileSync(pinned, 'utf8')
    .replace(/^readonly node_version=.*$/m, 'readonly node_version=24.25.0').replace(/^(readonly node_sha_x64=).*$/m, '$1' + digest))
  release(commit('d'), bumped)

  rmSync(join(fake, 'npm'))
  const path = { PATH: fake }
  return {
    ...f, bumped,
    install: () => f.run([], path, bumped),
    command: () => spawnSync(join(f.home, '.local/bin/freebubbles'), { env: { ...f.env, ...path }, encoding: 'utf8' }),
    version: () => spawnSync(join(f.node, 'bin/node'), ['-p', 'process.versions.node'], { encoding: 'utf8' }).stdout,
    check: () => f.update(['--check-update'], path),
    copies: () => readdirSync(join(f.home, '.freebubbles'), { recursive: true }).filter(name => name.endsWith('bin/node')).length
  }
}

function cutEveryChange(f, hit) {
  const bin = join(f.env.FAKE_ROOT, 'cut')
  const count = join(bin, 'count')
  mkdirSync(bin)
  for (const name of ['mv', 'ln', 'rm']) {
    const real = ['/bin/', '/usr/bin/'].map(dir => dir + name).find(existsSync)
    writeFileSync(join(bin, name), `#!/bin/sh
[ "$(/usr/bin/readlink "$HOME/.freebubbles/cli/.lock")" = "$PPID" ] || exec ${real} "$@"
echo "${name} $*" >> "${count}"
n=0; while read -r _; do n=$((n + 1)); done < "${count}"
${hit}
exec ${real} "$@"
`, { mode: 0o755 })
  }
  return at => {
    writeFileSync(count, '')
    const child = f.run([], { PATH: `${bin}:${f.env.FAKE_ROOT}/fake`, CUT_AT: String(at) }, f.bumped)
    const changes = readFileSync(count, 'utf8').trim().split('\n')
    return { ...child, reached: changes.length >= at, change: changes[at - 1] }
  }
}

for (const [name, hit] of [
  ['KILL', '[ "$n" != "$CUT_AT" ] || { kill -KILL "$PPID"; exit 1; }'],
  ['a repeated stop of the whole job', '[ "$n" -lt "$CUT_AT" ] || kill -TERM "$PPID" $$']
]) {
  for (const [layout, next, recovery] of ['the 0.6.5 layout', 'the current layout'].flatMap(layout => [
    [layout, 'check', 'daily check'], [layout, 'install', 'install command']
  ])) {
    test(`${name} at any change of a private Node update from ${layout} leaves a working command that the ${recovery} finishes`, t => {
      const f = pinnedNodeBump(t, layout)
      const saved = join(f.env.FAKE_ROOT, 'saved')
      cpSync(f.home, saved, { recursive: true, verbatimSymlinks: true })
      const cut = cutEveryChange(f, hit)
      const failures = []
      for (let at = 1; ; at++) {
        const interrupted = cut(at)
        const point = interrupted.change?.replaceAll(f.home, '~')
        if (name !== 'KILL' && readdirSync(f.cli).sort().join() !== 'current,releases') failures.push(`${point}: stop left temporary files`)
        if (!interrupted.reached) {
          assert.equal(interrupted.status, 0, interrupted.stderr)
          assert.ok(at > 4)
          break
        }
        const command = f.command()
        if (!/^freebubbles [cd]{40}\n$/.test(command.stdout)) failures.push(`${point}: ${command.stderr.trim()}`)
        const recovered = f[next]()
        if (![0, 10].includes(recovered.status)) failures.push(`${point}: ${recovery} failed: ${recovered.stderr.trim().split('\n').pop()}`)
        if (f.command().stdout !== `freebubbles ${commit('d')}\n`) failures.push(`${point}: ${recovery} did not finish the update`)

        const last = f.install()
        assert.equal(last.status, 0, `${point}\n${last.stderr}`)
        assert.equal(f.version(), '24.25.0\n', point)
        assert.match(last.log, /^next npm ci /m, point)
        if (f.copies() !== 1) failures.push(`${point}: another Node stayed on disk`)
        rmSync(f.home, { recursive: true })
        cpSync(saved, f.home, { recursive: true, verbatimSymlinks: true })
      }
      assert.deepEqual(failures, [])
    })
  }
}

test('an update replaces the private Node only when its pin changes', t => {
  const f = pinnedNodeBump(t)
  assert.equal(f.version(), '24.24.0\n')
  for (const downloads of [1, 0, 0]) {
    const result = f.install()
    assert.equal(result.status, 0, result.stderr)
    assert.equal(result.log.match(/nodejs\.org/g)?.length ?? 0, downloads)
    assert.equal(f.version(), '24.25.0\n')
    assert.equal(f.copies(), 1)
  }
  assert.equal(f.check().status, 10)
})

test('a lock left by a killed install does not block the next one', t => {
  const f = fixture(t)
  f.publish(commit('a'))
  mkdirSync(f.cli, { recursive: true })
  symlinkSync(String(spawnSync('true').pid), join(f.cli, '.lock'))
  f.install()
  assert.deepEqual(readdirSync(f.cli).sort(), ['current', 'releases'])
})

test('a lock from before a power cut does not block updates when another program got its process ID', t => {
  const f = fixture(t)
  f.publish(commit('a'))
  mkdirSync(f.cli, { recursive: true })
  symlinkSync(String(process.pid), join(f.cli, '.lock'))
  const old = Date.now() / 1000 - 7200
  lutimesSync(join(f.cli, '.lock'), old, old)
  f.install()
  assert.deepEqual(readdirSync(f.cli).sort(), ['current', 'releases'])
})

function mac(t, { node, tools = true } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'bubbles-mac-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const fake = join(root, 'fake')
  for (const dir of ['fake', 'home', 'tmp', 'node-dist/bin']) mkdirSync(join(root, dir), { recursive: true })
  const put = (path, body) => writeFileSync(join(root, path), body, { mode: 0o755 })
  put('fake/uname', '#!/bin/sh\n[ "$1" = -m ] && echo arm64 || echo Darwin\n')
  put('fake/xcode-select', `#!/bin/sh\necho "$*" >> "$FAKE_LOG"\n[ "$1" = --install ] || exit ${tools ? 0 : 2}\n`)
  put('fake/curl', `#!/bin/sh
for url; do :; done
echo "$url" >> "$FAKE_LOG"
while [ "$1" != -o ]; do shift; done
case "$url" in *nodejs.org*) cp "$FAKE_ROOT/node.tar.gz" "$2" ;; *) echo synthetic > "$2" ;; esac
`)
  const answer = '#!/bin/sh\ncase "$1" in -e|--version) exit 0 ;; esac\necho "note" >&2\necho T0FCsynthetic\n'
  put('node-dist/bin/node', answer)
  put('fake/node', node ? answer : '#!/bin/sh\nexit 1\n')
  assert.equal(spawnSync('tar', ['-czf', join(root, 'node.tar.gz'), '-C', root, 'node-dist']).status, 0)
  const digest = createHash('sha256').update(readFileSync(join(root, 'node.tar.gz'))).digest('hex')
  put('pinned.sh', readFileSync('install.sh', 'utf8').replace(/^(readonly node_sha_mac_arm64=).*$/m, '$1' + digest)
    .replaceAll('/usr/bin/python3', join(fake, 'python3')))
  put('fake/python3', '#!/bin/sh\n')
  const run = (script = join(root, 'pinned.sh')) => {
    const child = spawnSync('bash', ['-s', '--', 'mac-code'], { input: readFileSync(script), encoding: 'utf8', timeout: 20000, env: {
      HOME: join(root, 'home'), TMPDIR: join(root, 'tmp'), PATH: `${fake}:/usr/bin:/bin`, FAKE_ROOT: root, FAKE_LOG: join(root, 'log')
    } })
    assert.deepEqual([...readdirSync(join(root, 'home')), ...readdirSync(join(root, 'tmp'))], [])
    return { ...child, log: existsSync(join(root, 'log')) ? readFileSync(join(root, 'log'), 'utf8') : '' }
  }
  return run
}

for (const node of [false, true]) {
  test(`mac-code on a Mac ${node ? 'with' : 'without'} Node prints only the code and leaves nothing behind`, t => {
    const result = mac(t, { node })()
    assert.equal(result.status, 0, result.stderr)
    assert.equal(result.stdout, 'T0FCsynthetic\n')
    assert.doesNotMatch(result.stderr, /T0FC/)
    assert.equal(/nodejs\.org.*darwin-arm64/.test(result.log), !node)
  })
}

test('mac-code refuses an unverified Node and leaves nothing behind', t => {
  const result = mac(t)('install.sh')
  assert.equal(result.status, 1)
  assert.equal(result.stdout, '')
  assert.match(result.stderr, /pinned checksum/)
})

test('mac-code without Command Line Tools opens the Apple installer and says what to do', t => {
  const result = mac(t, { tools: false })()
  assert.equal(result.status, 1)
  assert.equal(result.stdout, '')
  assert.match(result.stderr, /Command Line Tools[^]*click Install[^]*same command again/)
  assert.match(result.log, /--install/)
  assert.doesNotMatch(result.log, /https:/)
})

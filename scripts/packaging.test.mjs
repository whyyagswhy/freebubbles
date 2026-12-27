import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import pkg from '../package.json' with { type: 'json' }

test('npm metadata identifies the CLI, homepage, and issue tracker', () => {
  assert.match(pkg.description, /send and receive iMessages/i)
  assert.equal(pkg.homepage, 'https://github.com/whyyagswhy/freebubbles#readme')
  assert.equal(pkg.bugs.url, 'https://github.com/whyyagswhy/freebubbles/issues')
})

test('Homebrew uses the digest of the published release asset', () => {
  const latest = readFileSync('PUBLISHING.md', 'utf8').split('### [v')[1]
  const version = latest.split(']')[0]
  const url = `https://github.com/whyyagswhy/freebubbles/releases/download/v${version}/freebubbles-${version}.tar.gz`
  const digest = latest.match(/tar\.gz\) SHA-256: `([a-f0-9]{64})`/)[1]
  assert.ok(latest.includes(url))
  const formula = readFileSync('Formula/freebubbles.rb', 'utf8')
  assert.ok(formula.includes(`url "${url}"`))
  assert.ok(formula.includes(`sha256 "${digest}"`))
  assert.match(formula, /send and receive iMessages/i)
})

test('the install guide in the release archive points readers to current published assets', () => {
  const guide = readFileSync('docs/install.md', 'utf8')
  const archiveRow = guide.split('\n').find(line => line.startsWith('| Release archive'))
  assert.match(archiveRow, /\]\(https:\/\/github\.com\/whyyagswhy\/freebubbles\/releases\/latest\)/)
  assert.doesNotMatch(archiveRow, /currently \d|releases\/download\/v/)
  assert.doesNotMatch(guide, /\b[a-f0-9]{64}\b/)
})

test('links and pictures in the setup docs lead to real files and headings', () => {
  const slug = heading => heading.toLowerCase().replace(/[^\w\- ]/g, '').replaceAll(' ', '-')
  for (const page of ['README.md', 'docs/install.md', 'docs/reference.md', 'docs/remote.md']) {
    const text = readFileSync(page, 'utf8')
    const targets = [...text.matchAll(/\]\(([^)]+)\)|src(?:set)?="([^"]+)"/g)].map(([, link, src]) => link ?? src)
    for (const target of targets.filter(t => !/^https?:/.test(t))) {
      const [path, anchor] = target.split('#')
      const file = path ? join(dirname(page), path) : page
      assert.ok(existsSync(file), `${page}: ${target}`)
      const headings = anchor ? [...readFileSync(file, 'utf8').matchAll(/^#+ (.+)$/gm)].map(([, heading]) => slug(heading)) : []
      assert.ok(!anchor || headings.includes(anchor), `${page}: ${target}`)
    }
  }
})

test('the npm package ships a shrinkwrap matching the shell installer lockfile', () => {
  assert.ok(pkg.files.includes('npm-shrinkwrap.json'))
  const lock = readFileSync('package-lock.json')
  assert.deepEqual(readFileSync('npm-shrinkwrap.json'), lock)
  const parsed = JSON.parse(lock)
  assert.equal(parsed.version, pkg.version)
  assert.equal(parsed.packages[''].version, pkg.version)
})

test('npm and the source tarball ship the same runtime, but only source includes tests and build inputs', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'bubbles-pack-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  const [pack] = JSON.parse(execFileSync('npm', ['pack', '--dry-run', '--ignore-scripts', '--json']))
  execFileSync('python3', [resolve('scripts/package.py')], { cwd })
  const files = execFileSync('tar', ['tzf', `freebubbles-${pkg.version}.tar.gz`], { cwd, encoding: 'utf8' })
    .trim().split('\n').map(path => path.slice('freebubbles/'.length))
  const sourceOnly = ['.gitignore', 'package-lock.json', 'scripts/package.py']
  for (const path of sourceOnly) assert.ok(files.includes(path))
  assert.ok(files.includes('test/engine.test.js'))
  const runtime = files.filter(path => !sourceOnly.includes(path) && !path.startsWith('test/'))
  assert.deepEqual(pack.files.map(f => f.path).sort(), runtime.sort())
})

test('removal warns against deleting custom roots and distinguishes stored messages from account state', () => {
  const guide = readFileSync('docs/reference.md', 'utf8').split('## Sign out and remove everything')[1]
  assert.doesNotMatch(guide, /delete those folders too|rm -rf/)
  assert.match(guide, /[Bb]ack up/)
  assert.match(guide, /FREEBUBBLES_HOME.*parent/)
  assert.match(guide, /--state.*private/)
  assert.match(guide, /unrelated files/)
})

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import pkg from '../package.json' with { type: 'json' }

test('npm metadata identifies the CLI, homepage, and issue tracker', () => {
  assert.match(pkg.description, /send and receive iMessages/i)
  assert.equal(pkg.homepage, 'https://github.com/whyyagswhy/freebubbles#readme')
  assert.equal(pkg.bugs.url, 'https://github.com/whyyagswhy/freebubbles/issues')
})

test('Homebrew uses the digest of the published release asset', () => {
  const formula = readFileSync('Formula/freebubbles.rb', 'utf8')
  assert.match(formula, /v0\.5\.0\/freebubbles-0\.5\.0\.tar\.gz/)
  assert.match(formula, /sha256 "60a7766e38ec798d2e3e67672991066705646697044c645787e90bf34ead13cb"/)
  assert.match(formula, /send and receive iMessages/i)
})

test('the npm package ships a shrinkwrap matching the shell installer lockfile', () => {
  assert.ok(pkg.files.includes('npm-shrinkwrap.json'))
  assert.deepEqual(JSON.parse(readFileSync('npm-shrinkwrap.json')), JSON.parse(readFileSync('package-lock.json')))
})

import { spawn, spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { accessSync, closeSync, constants, existsSync, openSync, readFileSync, rmSync } from 'node:fs'
import { delimiter, isAbsolute, join } from 'node:path'
import { createInterface } from 'node:readline'
import { setTimeout as sleep } from 'node:timers/promises'
import { check, directory, Problem } from './data.js'

const certificate = () => join(directory('cloudflare'), '.cloudflared/cert.pem')
const environment = () => Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('TUNNEL_')))

function runs(path) {
  try { accessSync(path, constants.X_OK); return true } catch { return false }
}

const installed = () => process.env.PATH?.split(delimiter).filter(isAbsolute).map(dir => join(dir, 'cloudflared')).find(runs)

function program() {
  const found = installed()
  check(found, 'cloudflared_missing',
    'cloudflared is not installed. Get it from https://developers.cloudflare.com/tunnel/downloads/. It is free.')
  return found
}

async function signIn(cloudflared, host, signal) {
  const log = join(directory('cloudflare'), 'login.log')
  const output = openSync(log, 'w', 0o600)
  const child = spawn(cloudflared, ['tunnel', 'login'], { detached: true, stdio: ['ignore', output, output],
    env: { ...environment(), HOME: directory('cloudflare'), PATH: '/nonexistent' } })
  closeSync(output)
  const ended = new Promise(resolve => child.once('error', resolve).once('exit', resolve))
  let link
  for (let i = 0; i < 100 && !link; i++) {
    await sleep(100)
    link = readFileSync(log, 'utf8').match(/https:\/\/\S+\/argotunnel\S*/)?.[0]
  }
  check(link, 'cloudflare_login', 'cloudflared did not give a sign-in link. Try again.')
  const step = `Sign in to Cloudflare within 10 minutes and pick the domain of ${host}`
  if (!process.stdin.isTTY) {
    child.unref()
    throw new Problem('cloudflare_login', `${step}. Then run this command again. Link: ${link}`)
  }
  console.error(`${step}:\n${link}`)
  const cancel = () => child.kill()
  process.once('exit', cancel)
  signal?.addEventListener('abort', cancel)
  if (signal?.aborted) cancel()
  await ended
  process.off('exit', cancel)
  check(existsSync(certificate()), 'cloudflare_login', 'The Cloudflare sign-in did not finish. Run this again.')
}

function manage(cloudflared, ...args) {
  const { status, stdout, stderr } = spawnSync(cloudflared, ['tunnel', '--origincert', certificate(), ...args],
    { encoding: 'utf8', timeout: 60000, env: environment() })
  const text = `${stdout ?? ''}\n${stderr ?? ''}`
  check(status === 0 || !/authentication error|unauthorized|code: (?:9109|10000)\b/i.test(text), 'cloudflare_signed_out', 'The Cloudflare sign-in expired. Run this again.')
  return { ok: status === 0, text }
}

const reasonIn = text => text.trim().split('\n').at(-1).replace(/^\S+ (?:ERR|INF) /, '').slice(0, 300)

function createTunnel(cloudflared, host, credentials) {
  const name = `freebubbles-${host.replaceAll('.', '-')}-${randomBytes(3).toString('hex')}`
  const { ok, text } = manage(cloudflared, 'create', '--credentials-file', credentials, name)
  check(ok && existsSync(credentials), 'cloudflare_failed', `Cloudflare did not create the tunnel. ${reasonIn(text)}`)
}

export async function prepareTunnel(host, signal) {
  check(/^(?=.{4,200}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]*[a-z0-9]$/.test(host), 'invalid_origin',
    'Use a name on your Cloudflare domain, such as --host imessage.example.com.')
  const cloudflared = program()
  try {
    return await routeTunnel(cloudflared, host, signal)
  } catch (error) {
    if (error.code !== 'cloudflare_signed_out') throw error
    rmSync(certificate(), { force: true })
    return routeTunnel(cloudflared, host, signal)
  }
}

async function routeTunnel(cloudflared, host, signal) {
  if (!existsSync(certificate())) await signIn(cloudflared, host, signal)
  const credentials = join(directory('cloudflare'), `${host}.json`)
  for (let fresh = false; ; fresh = true) {
    if (!existsSync(credentials)) {
      createTunnel(cloudflared, host, credentials)
      fresh = true
    }
    const tunnel = JSON.parse(readFileSync(credentials, 'utf8')).TunnelID
    const { ok, text } = manage(cloudflared, 'route', 'dns', tunnel, host)
    if (!ok && !fresh && /not found|deleted/i.test(text)) {
      rmSync(credentials)
      continue
    }
    check(!/record with that host already exists/i.test(text), 'host_taken',
      `${host} already has a DNS record in Cloudflare. Choose another name, or delete that record first.`)
    check(ok, 'cloudflare_failed', `Cloudflare did not point ${host} at the tunnel. ${reasonIn(text)}`)
    const added = text.match(/(?:CNAME )?(\S+) (?:which will route|is already configured|updated to route)/)?.[1]
    if (added && added !== host) {
      rmSync(certificate())
      throw new Problem('wrong_domain', `The Cloudflare sign-in was for another domain, so it added ${added}. Delete that DNS record, run this again and pick the domain of ${host}.`)
    }
    return { cloudflared, tunnel, credentials }
  }
}

function connector(cloudflared, args) {
  const child = spawn(cloudflared, ['tunnel', '--no-autoupdate', '--config', '/dev/null', ...args],
    { stdio: ['ignore', 'ignore', 'pipe'], env: environment() })
  const ended = new Promise(resolve => child.once('error', resolve).once('exit', () => resolve(new Error('exit'))))
  const lines = createInterface({ input: child.stderr })
  return { ended, lines, pid: child.pid, stop: () => child.kill() }
}

export function runTunnel({ cloudflared, tunnel, credentials, port }, started) {
  let current
  let stopped = false
  async function run() {
    while (!stopped) {
      current = connector(runs(cloudflared) ? cloudflared : installed() ?? cloudflared, ['--url', `http://127.0.0.1:${port}`, 'run', '--credentials-file', credentials, tunnel])
      started?.(current.pid)
      await current.ended
      if (!stopped) await sleep(5000, undefined, { ref: false })
    }
  }
  run()
  const stop = () => {
    stopped = true
    current.stop()
    process.off('exit', stop)
  }
  process.once('exit', stop)
  return stop
}

export async function quickTunnel(port, signal) {
  const { ended, lines, pid, stop } = connector(program(), ['--url', `http://127.0.0.1:${port}`])
  let reason = ''
  const origin = new Promise(resolve => {
    let found
    lines.on('line', line => {
      reason = line.match(/ ERR (?!Configuration file)(.*)/)?.[1] ?? reason
      found ??= line.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/)?.[0]
      if (found && line.includes('Registered tunnel connection')) resolve(found)
    })
  })
  const result = await Promise.race([origin, ended, sleep(60000, undefined, { ref: false, signal }).catch(() => {})])
  if (typeof result === 'string') return { origin: result, stop, ended, pid }
  stop()
  if (signal.aborted) return
  throw new Problem('tunnel_failed', `Cloudflare did not give an address. ${reason || 'Check that this machine is online'}. Try again in a few minutes.`)
}

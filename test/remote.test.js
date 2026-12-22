import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer, request } from 'node:http'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import test from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { openProvider } from '../src/provider.js'
import { cli, connect, isolate, liveFixture } from './support.js'

const origin = 'https://box.tail.invalid'
const inService = { timeout: 60000, skip: process.platform !== 'linux' && 'the background service needs systemd' }

function online(t, home) {
  const before = { ...process.env }
  t.after(() => { for (const key of ['PATH', 'NODE_OPTIONS', 'FAKE_TAILNET', 'FAKE_TAILSCALE', 'FAKE_CLOUDFLARE', 'FAKE_DNS', 'XDG_CONFIG_HOME']) {
    if (before[key] === undefined) delete process.env[key]
    else process.env[key] = before[key]
  } })
  const bin = join(home, 'fake-bin')
  mkdirSync(bin)
  copyFileSync('test/fake-tailscale.mjs', join(bin, 'tailscale'))
  chmodSync(join(bin, 'tailscale'), 0o700)
  writeFileSync(join(bin, 'cloudflared'), `#!/bin/sh\nexec '${process.execPath}' '${resolve('test/fake-cloudflared.mjs')}' "$@"\n`, { mode: 0o700 })
  writeFileSync(join(bin, 'systemctl'), '#!/bin/sh\necho active\n', { mode: 0o700 })
  writeFileSync(join(bin, 'loginctl'), '#!/bin/sh\necho no\n', { mode: 0o700 })
  const tailnet = join(home, 'tailnet.json')
  const calls = () => existsSync(tailnet + '.calls') ? readFileSync(tailnet + '.calls', 'utf8').trim().split('\n') : []
  Object.assign(process.env, { PATH: `${bin}:${process.env.PATH}`, FAKE_TAILNET: tailnet, XDG_CONFIG_HOME: join(home, 'config'),
    NODE_OPTIONS: `--import ${resolve('test/fake-internet.mjs')}` })
  return { bin, tailnet, calls, serving: () => existsSync(tailnet) ? JSON.parse(readFileSync(tailnet, 'utf8')) : {}, serve: config => writeFileSync(tailnet, JSON.stringify(config)) }
}

function live(t) {
  const home = liveFixture(t)
  assert.equal(cli('setup').connected, true)
  return { home, ...online(t, home) }
}

async function freePort() {
  const listener = createServer().listen(0, '127.0.0.1')
  await once(listener, 'listening')
  const { port } = listener.address()
  listener.close()
  return String(port)
}

async function run(t, ...args) {
  const child = spawn('bin/freebubbles', ['--json', ...args], { stdio: ['ignore', 'pipe', 'inherit'] })
  const exit = once(child, 'exit')
  const stop = async () => { child.kill(); await exit }
  t.after(stop)
  const line = once(createInterface({ input: child.stdout }), 'line').then(([text]) => JSON.parse(text))
  return { stop, line }
}

function terminal(answer, action, ...options) {
  const { status, stdout } = spawnSync('python3', ['test/terminal.py', 'remote', action, answer, ...options], { encoding: 'utf8', timeout: 10000 })
  return { status, stdout }
}

const reach = port => (url, init = {}) => new Promise((done, reject) => {
  const { host, pathname } = new URL(url)
  request({ hostname: '127.0.0.1', port, path: pathname, method: init.method ?? 'GET',
    headers: { ...Object.fromEntries(new Headers(init.headers)), host } }, async res => {
    const chunks = []
    for await (const chunk of res) chunks.push(chunk)
    done(new Response(chunks.length ? Buffer.concat(chunks) : null, { status: res.statusCode, headers: res.headers }))
  }).on('error', reject).end(init.body)
})

test('remote on runs inside the background service, survives its restart, and turns off', inService, async t => {
  const { serving } = live(t)
  const port = await freePort()
  const receive = async () => {
    const service = await run(t, 'wait', '--follow')
    for (const deadline = Date.now() + 10000; cli('status').connected !== true && Date.now() < deadline;);
    return service
  }
  const service = await receive()
  const on = cli('remote', 'on', '--port', port)
  assert.deepEqual([on.remote, on.url, on.via, on.reachable], ['on', origin + '/mcp', 'tailscale', true], JSON.stringify(on))
  assert.match(on.claude, /Add custom connector/)
  assert.match(on.chatgpt, /OAuth/)
  assert.match(on.warning, /enable-linger/)
  assert.equal(serving().AllowFunnel['box.tail.invalid:443'], true)
  const key = terminal('', 'key', '--access', 'ask').stdout.match(/Key: (\S+)/)[1]
  const { call } = await connect(t, origin + '/mcp', key, 'legacy', reach(port))
  assert.equal((await call('get_status')).result.connected, true)
  const draft = (await call('send_message', { to: 'a@example.invalid', text: 'test', request_id: 'remote-01' })).result
  assert.equal(draft.state, 'needs_approval')
  const provider = openProvider('live')
  const { action } = provider.proposal('remote-01')
  provider.db.close()
  assert.ok(action.account && action.sender)
  for (const secret of [action.account, action.sender.replace('mailto:', '')]) assert.ok(!JSON.stringify(draft).includes(secret))
  await service.stop()
  assert.equal(cli('remote', 'status').reachable, false)
  const again = await receive()
  for (const deadline = Date.now() + 10000; !cli('remote', 'status').reachable && Date.now() < deadline;);
  const status = cli('remote', 'status')
  assert.deepEqual([status.reachable, status.keys.map(item => item.access), status.connections], [true, ['ask'], []])
  assert.equal(cli('remote', 'off').remote, 'off')
  assert.deepEqual(serving(), {})
  await assert.rejects(reach(port)(origin + '/mcp'))
  assert.equal(cli('remote', 'status').remote, 'off')
  await again.stop()
})

test('a trial runs in one terminal, prints codes and closes its address when it stops', { timeout: 60000 }, async t => {
  const { serving } = live(t)
  const port = await freePort()
  assert.equal(cli('remote', 'pair').error.code, 'remote_off')
  const trial = await run(t, 'remote', 'on', '--foreground', '--port', port)
  assert.equal((await trial.line).reachable, true)
  assert.equal(cli('remote', 'on', '--port', port).error.code, 'remote_busy')
  assert.equal(cli('remote', 'off').error.code, 'remote_busy')
  const fromAgent = cli('remote', 'pair')
  assert.match(fromAgent.code, /^[A-Z2-9]{4}-[A-Z2-9]{4}$/)
  assert.equal(fromAgent.allows, 'ask')
  assert.match(terminal('', 'pair').stdout, /May allow at most: send/)
  await trial.stop()
  assert.deepEqual(serving(), {})
  assert.equal(cli('remote', 'status').remote, 'off')
})

test('a trial stopped while its address is being checked leaves nothing public', { timeout: 60000 }, async t => {
  const { serving } = live(t)
  const port = await freePort()
  process.env.FAKE_TAILSCALE = 'slow'
  for (const signal of ['SIGINT', 'SIGKILL']) {
    const child = spawn('bin/freebubbles', ['--json', 'remote', 'on', '--foreground', '--port', port], { stdio: 'ignore' })
    const exit = once(child, 'exit')
    for (const deadline = Date.now() + 10000; !serving().AllowFunnel && Date.now() < deadline;) await sleep(50)
    assert.ok(serving().AllowFunnel)
    child.kill(signal)
    await exit
    if (signal === 'SIGKILL') assert.equal(cli('remote', 'off').remote, 'off')
    assert.deepEqual(serving(), {})
  }
})

test('your own Cloudflare domain gets its own tunnel, kept across restarts, and other tunnels stay untouched', inService, async t => {
  const { home, tailnet, calls, serving } = live(t)
  const port = await freePort()
  const on = (...more) => cli('remote', 'on', '--port', port, ...more)
  const named = ['--via', 'cloudflare', '--host', 'imessage.example.com']
  assert.equal(on('--host', 'imessage').error.code, 'invalid_origin')
  assert.equal(on('--via', 'tailscale', '--host', 'imessage.example.com').error.code, 'usage')
  mkdirSync(join(home, '.cloudflared'))
  writeFileSync(join(home, '.cloudflared/cert.pem'), 'someone else')
  const service = await run(t, 'wait', '--follow')
  const first = on(...named)
  assert.equal(first.error.code, 'cloudflare_login')
  assert.match(first.error.message, /https:\/\/dash\.cloudflare\.com\/argotunnel\S+$/)
  assert.equal(cli('remote', 'status').remote, 'off')
  for (const deadline = Date.now() + 5000; !existsSync(join(home, 'cloudflare/.cloudflared/cert.pem')) && Date.now() < deadline;) await sleep(50)
  const ready = on(...named)
  assert.deepEqual([ready.url, ready.via, ready.reachable], ['https://imessage.example.com/mcp', 'cloudflare', true], JSON.stringify(ready))
  assert.match(ready.cloudflare, /Bot Fight Mode/)
  const gone = async () => {
    for (const deadline = Date.now() + 5000; serving().Web && Date.now() < deadline;) await sleep(50)
    assert.deepEqual(serving(), {})
  }
  const created = () => calls().filter(line => line.includes(' create ')).length
  assert.equal(on().reachable, true)
  assert.equal(created(), 1)
  await service.stop()
  await gone()
  const again = await run(t, 'wait', '--follow')
  for (const deadline = Date.now() + 10000; !cli('remote', 'status').reachable && Date.now() < deadline;);
  assert.equal(cli('remote', 'status').reachable, true)
  assert.equal(cli('remote', 'off').remote, 'off')
  await gone()
  writeFileSync(tailnet + '.deleted', '')
  assert.equal(on(...named).reachable, true)
  assert.equal(created(), 2)
  process.env.FAKE_CLOUDFLARE = 'taken'
  assert.equal(on(...named).error.code, 'host_taken')
  process.env.FAKE_CLOUDFLARE = 'wrong_domain'
  assert.match(on(...named).error.message, /imessage\.example\.com\.other\.example/)
  assert.equal(on(...named).error.code, 'cloudflare_login')
  assert.equal(cli('remote', 'status').reachable, true)
  assert.equal(readFileSync(join(home, '.cloudflared/cert.pem'), 'utf8'), 'someone else')
  assert.ok(calls().every(line => !/delete|cleanup|overwrite|service/.test(line)))
  await again.stop()
})

test('a failed change keeps the old address, and off reports an address it cannot close', inService, async t => {
  const { bin, serving } = live(t)
  const port = await freePort()
  const service = await run(t, 'wait', '--follow')
  assert.equal(cli('remote', 'on', '--port', port).reachable, true)
  const busy = await freePort()
  const taken = spawn(process.execPath, ['-e', `require('http').createServer((req, res) => res.end()).listen(${busy}, '127.0.0.1', () => console.log('ready'))`],
    { stdio: ['ignore', 'pipe', 'inherit'], env: {} })
  await once(taken.stdout, 'data')
  assert.match(cli('remote', 'on', '--port', busy).error.message, /Another program/)
  taken.kill()
  for (const deadline = Date.now() + 10000; !cli('remote', 'status').reachable && Date.now() < deadline;);
  assert.equal(cli('remote', 'status').reachable, true)
  process.env.FAKE_TAILSCALE = 'stopped'
  assert.equal(cli('remote', 'off').error.code, 'tailscale_stopped')
  assert.equal(cli('remote', 'status').remote, 'on')
  process.env.FAKE_TAILSCALE = 'stuck'
  assert.equal(cli('remote', 'off').error.code, 'tailscale_permission')
  delete process.env.FAKE_TAILSCALE
  assert.ok(serving().AllowFunnel)
  assert.equal(cli('remote', 'off').remote, 'off')
  assert.deepEqual(serving(), {})
  await service.stop()
})

test('remote key belongs to the owner in a terminal and shows a key once', { timeout: 30000 }, t => {
  live(t)
  assert.equal(cli('remote', 'key').error.code, 'owner_required')
  assert.equal(terminal('admin', 'key').status, 1)
  const shown = terminal('', 'key')
  assert.match(shown.stdout, /Key: fb_\S{43}\r?\n(?:.*\n)?May: ask/)
  assert.match(terminal('', 'key').stdout, /key_exists/)
  assert.ok(!JSON.stringify(cli('remote', 'status')).includes('fb_'))
  assert.match(terminal('read', 'key', '--rotate').stdout, /May: read/)
  assert.match(terminal('', 'key', 'laptop').stdout, /Key: fb_/)
  assert.deepEqual(cli('remote', 'status').keys.map(item => [item.name, item.access]), [['default', 'read'], ['laptop', 'ask']])
  assert.match(terminal('', 'key', '--off').stdout, /removed/)
  assert.deepEqual(cli('remote', 'status').keys.map(item => item.name), ['laptop'])
})

test('Tailscale problems name the one next step and leave remote off', inService, async t => {
  const { home, bin, serving, serve } = live(t)
  const port = await freePort()
  const service = await run(t, 'wait', '--follow')
  const problems = { stopped: ['tailscale_stopped', /systemctl enable --now tailscaled/], signed_out: ['tailscale_signed_out', /sudo tailscale up/],
    no_name: ['tailscale_no_name', /MagicDNS/], funnel_off: ['funnel_off', /https:\/\/login\.tailscale\.com\/f\/funnel\?node=abc/],
    policy: ['funnel_off', /policy/], operator: ['tailscale_permission', /--operator=/] }
  for (const [state, [code, message]] of Object.entries(problems)) {
    process.env.FAKE_TAILSCALE = state
    const { error } = cli('remote', 'on', '--port', port)
    assert.equal(error?.code, code, state)
    assert.match(error.message, message)
    delete process.env.FAKE_TAILSCALE
    assert.equal(cli('remote', 'status').remote, 'off')
  }
  const other = { TCP: { 443: { HTTPS: true } }, Web: { 'box.tail.invalid:443': { Handlers: { '/': { Proxy: 'http://127.0.0.1:3000' } } } } }
  serve(other)
  assert.equal(cli('remote', 'on', '--port', port).error.code, 'tailscale_port_busy')
  assert.deepEqual(serving(), other)
  const without = join(home, 'without')
  mkdirSync(without)
  for (const name of ['systemctl', 'loginctl']) copyFileSync(join(bin, name), join(without, name))
  symlinkSync(process.execPath, join(without, 'node'))
  process.env.PATH = without + ':/bin'
  if (!existsSync('/bin/tailscale')) assert.equal(cli('remote', 'on', '--port', port).error.code, 'tailscale_missing')
  await service.stop()
})

test('another HTTPS address works when it forwards to the endpoint, and bad addresses are refused', inService, async t => {
  const { serve, tailnet } = live(t)
  const port = await freePort()
  for (const value of ['http://messages.invalid', 'https://messages.invalid/path', 'https://owner@messages.invalid', 'https://messages.invalid:8443', 'funnel']) {
    assert.equal(cli('remote', 'on', '--via', value).error.code, 'invalid_origin', value)
  }
  assert.equal(cli('remote', 'on', '--via', 'https://messages.invalid', '--port', 'wrong').error.code, 'invalid_input')
  const service = await run(t, 'wait', '--follow')
  const on = () => cli('remote', 'on', '--via', 'https://messages.invalid', '--port', port)
  const early = on()
  assert.deepEqual([early.via, early.reachable], ['custom', false])
  serve({ Web: { 'messages.invalid:443': { Handlers: { '/': { Proxy: `http://127.0.0.1:${port}` } } } }, AllowFunnel: { 'messages.invalid:443': true } })
  assert.equal(existsSync(tailnet + '.lookups'), false)
  const ready = on()
  assert.deepEqual([ready.reachable, ready.this_network], [true, undefined])
  assert.equal(readFileSync(tailnet + '.lookups', 'utf8'), 'messages.invalid true\n')
  process.env.FAKE_DNS = 'stale'
  assert.match(on().this_network, /mobile data/)
  process.env.FAKE_DNS = 'blocked'
  assert.match(on().problem, /blocks the check/)
  delete process.env.FAKE_DNS
  assert.equal(readFileSync(tailnet + '.lookups', 'utf8').trim().split('\n').length, 2)
  assert.equal(cli('remote', 'on').url, 'https://messages.invalid/mcp')
  await service.stop()
})

test('an archive cannot be opened to the internet, and commands check their options', t => {
  isolate(t)
  assert.equal(cli('remote', 'on').error.code, 'unsupported_action')
  assert.equal(cli('remote', 'sideways').error.code, 'usage')
  assert.equal(cli('remote', 'off', '--rotate').error.code, 'usage')
  assert.equal(cli('--mode', 'demo', 'remote', 'status').remote, 'off')
})

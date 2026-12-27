import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer, request } from 'node:http'
import { createServer as createTcpServer } from 'node:net'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import test from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { initialize, requestSignIn } from '../src/grants.js'
import { openProvider } from '../src/provider.js'
import { cli, connect, isolate, liveFixture, withoutAccount } from './support.js'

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
  return { child, exit: exit.then(([code]) => code), stop, line }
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
  const { home, serving, calls } = live(t)
  const port = await freePort()
  const receive = async () => {
    const service = await run(t, 'wait', '--follow')
    for (const deadline = Date.now() + 10000; cli('status').connected !== true && Date.now() < deadline;);
    return service
  }
  const service = await receive()
  const on = cli('remote', 'on', '--port', port)
  assert.deepEqual([on.remote, on.url, on.via, on.reachable], ['on', origin + '/mcp', 'tailscale', true], JSON.stringify(on))
  const link = new URL(on.claude.split(' ').at(-1))
  assert.equal(link.origin + link.pathname, 'https://claude.ai/customize/connectors')
  assert.deepEqual(Object.fromEntries(link.searchParams), { modal: 'add-custom-connector', connectorName: 'freebubbles', connectorUrl: on.url })
  assert.match(on.chatgpt, /OAuth/)
  assert.match(on.warning, /enable-linger/)
  assert.match(on.code, /^[A-Z2-9]{4}-[A-Z2-9]{4}$/)
  assert.equal(on.allows, 'ask')
  assert.equal(serving().AllowFunnel['box.tail.invalid:443'], true)
  const key = terminal('', 'key').stdout.match(/Key: (\S+)/)[1]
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
  assert.deepEqual([status.reachable, status.connections.map(item => [item.name, item.access])], [true, [['key', 'ask']]])
  assert.equal(cli('status').remote.reachable, true)
  const funnels = calls().filter(line => line.startsWith('funnel --bg')).length
  const unit = readFileSync(join(home, 'config/systemd/user/freebubbles.service'), 'utf8')
  mkdirSync(join(home, 'second/openbubbles'), { recursive: true, mode: 0o700 })
  copyFileSync(join(home, 'openbubbles/session.json'), join(home, 'second/openbubbles/session.json'))
  process.env.FREEBUBBLES_HOME = join(home, 'second')
  assert.equal(cli('remote', 'on').error.code, 'other_store')
  process.env.FREEBUBBLES_HOME = home
  assert.equal(readFileSync(join(home, 'config/systemd/user/freebubbles.service'), 'utf8'), unit)
  assert.equal(cli('remote', 'on').reachable, true)
  assert.equal(calls().filter(line => line.startsWith('funnel --bg')).length, funnels)
  assert.equal(cli('remote', 'off').remote, 'off')
  assert.deepEqual(serving(), {})
  await assert.rejects(reach(port)(origin + '/mcp'))
  assert.equal(cli('remote', 'status').remote, 'off')
  await again.stop()
})

test('a trial runs in one terminal, prints codes and closes its address when it stops', { timeout: 60000 }, async t => {
  const { serving } = live(t)
  const port = await freePort()
  const trial = await run(t, 'remote', 'on', '--foreground', '--port', port)
  assert.equal((await trial.line).reachable, true)
  assert.equal(cli('remote', 'on', '--port', port).error.code, 'remote_busy')
  const fromAgent = cli('remote', 'on')
  assert.match(fromAgent.code, /^[A-Z2-9]{4}-[A-Z2-9]{4}$/)
  assert.equal(fromAgent.allows, 'ask')
  assert.match(terminal('', 'on').stdout, /Pairing code: \S+  \(one app, 10 minutes\)/)
  assert.equal(cli('remote', 'off').remote, 'off')
  assert.deepEqual(serving(), {})
  assert.equal(cli('remote', 'status').problem, undefined)
  assert.equal(await trial.exit, 0)
})

test('a demo trial needs no account, names demo commands, and says why it ended', { timeout: 60000 }, async t => {
  const home = isolate(t)
  const { tailnet } = online(t, home)
  const port = await freePort()
  const demo = (...args) => cli('--mode', 'demo', 'remote', ...args)
  const connector = () => Number(readFileSync(tailnet + '.pid', 'utf8'))
  const alive = pid => { try { process.kill(pid, 0); return true } catch { return false } }
  const ended = async pid => { for (const deadline = Date.now() + 5000; alive(pid) && Date.now() < deadline;) await sleep(50); return !alive(pid) }
  const begin = () => run(t, '--mode', 'demo', 'remote', 'on', '--via', 'cloudflare', '--port', port)

  const trial = await begin()
  assert.equal((await trial.line).url, 'https://trial-one.trycloudflare.com/mcp')
  assert.match(demo('on', '--via', 'cloudflare').code, /^[A-Z2-9]{4}-/)
  assert.match(demo('on', '--port', port).error.message, /freebubbles --mode demo remote off/)
  process.kill(connector(), 'SIGKILL')
  assert.equal(await trial.exit, 1)
  assert.equal(demo('status').problem, undefined)

  const killed = await begin()
  await killed.line
  killed.child.kill('SIGKILL')
  await killed.exit
  assert.match(demo('status').problem, /without closing its address/)
  assert.match(demo('status').next, /freebubbles --mode demo remote off/)
  assert.equal(alive(connector()), true)
  assert.equal(demo('off').remote, 'off')
  assert.equal(await ended(connector()), true)
  assert.equal(demo('status').problem, undefined)

  writeFileSync(join(home, 'demo/remote.json'), JSON.stringify({ origin: 'https://trial-one.trycloudflare.com', via: 'cloudflare', port: Number(port), trial: 1 }))
  const container = ['-Urpf', '--mount-proc', process.execPath]
  if (spawnSync('unshare', [...container, '--version']).status === 0) {
    const { stdout } = spawnSync('unshare', [...container, 'bin/freebubbles', '--mode', 'demo', '--json', 'remote', 'off'], { encoding: 'utf8' })
    assert.equal(JSON.parse(stdout).remote, 'off', 'the first process of a container is not the trial that ran before it')
  }

  process.env.FAKE_CLOUDFLARE = 'slow'
  const before = connector()
  const waiting = await begin()
  for (const deadline = Date.now() + 10000; connector() === before && Date.now() < deadline;) await sleep(50)
  waiting.child.kill('SIGTERM')
  assert.equal(await waiting.exit, 0)
  assert.equal(await ended(connector()), true)
})

test('a trial stopped while its address is being checked leaves nothing public', { timeout: 60000 }, async t => {
  const { serving } = live(t)
  const port = await freePort()
  process.env.FAKE_TAILSCALE = 'slow'
  for (const signal of ['SIGINT', 'SIGINT twice', 'SIGKILL']) {
    const child = spawn('bin/freebubbles', ['--json', 'remote', 'on', '--foreground', '--port', port], { stdio: 'ignore' })
    t.after(() => child.kill('SIGKILL'))
    const exit = once(child, 'exit')
    for (const deadline = Date.now() + 10000; !serving().AllowFunnel && Date.now() < deadline;) await sleep(50)
    assert.ok(serving().AllowFunnel)
    child.kill(signal.split(' ')[0])
    if (signal === 'SIGINT twice') {
      await sleep(100)
      child.kill('SIGINT')
    }
    await exit
    if (signal === 'SIGKILL') {
      const left = join(process.env.FREEBUBBLES_HOME, 'openbubbles/remote.json')
      writeFileSync(left, JSON.stringify({ ...JSON.parse(readFileSync(left, 'utf8')), trial: process.pid }))
      assert.equal(cli('remote', 'off').remote, 'off')
    }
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
  const connector = () => Number(readFileSync(tailnet + '.pid', 'utf8'))
  const killed = connector()
  process.kill(killed, 'SIGKILL')
  for (const deadline = Date.now() + 10000; connector() === killed && Date.now() < deadline;) await sleep(100)
  assert.notEqual(connector(), killed)
  assert.equal(cli('remote', 'off').remote, 'off')
  await gone()
  assert.equal(cli('remote', 'status').remote, 'off')
  assert.equal(cli('remote', 'on').url, ready.url)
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
  for (const deadline = Date.now() + 5000; !existsSync(join(home, 'cloudflare/.cloudflared/cert.pem')) && Date.now() < deadline;) await sleep(50)
  process.env.FAKE_CLOUDFLARE = 'signed_out'
  assert.match(on(...named).error.message, /Sign in to Cloudflare/)
  assert.equal(cli('remote', 'status').reachable, true)
  assert.equal(readFileSync(join(home, '.cloudflared/cert.pem'), 'utf8'), 'someone else')
  assert.ok(calls().every(line => !/delete|cleanup|overwrite|service/.test(line)))
  await again.stop()
})

test('a trial on your own domain can be stopped after it was killed, and keeps the address of the service', inService, async t => {
  const { home, tailnet, serving } = live(t)
  const port = await freePort()
  mkdirSync(join(home, 'cloudflare/.cloudflared'), { recursive: true, mode: 0o700 })
  writeFileSync(join(home, 'cloudflare/.cloudflared/cert.pem'), 'cert')
  const service = await run(t, 'wait', '--follow')
  const { url } = cli('remote', 'on', '--host', 'imessage.example.com', '--port', port)
  assert.equal(url, 'https://imessage.example.com/mcp')
  assert.equal(cli('remote', 'off').remote, 'off')
  await service.stop()
  const trial = await run(t, 'remote', 'on', '--foreground')
  assert.equal((await trial.line).url, url)
  trial.child.kill('SIGKILL')
  await trial.exit
  assert.ok(serving().Web)
  assert.equal(cli('remote', 'off').remote, 'off')
  for (const deadline = Date.now() + 5000; serving().Web && Date.now() < deadline;) await sleep(50)
  assert.deepEqual(serving(), {})
  const again = await run(t, 'wait', '--follow')
  assert.equal(cli('remote', 'on').url, url)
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
  for (const state of ['renamed', 'signed_out']) {
    assert.equal(cli('remote', 'on').reachable, true)
    process.env.FAKE_TAILSCALE = state
    assert.equal(cli('remote', 'off').remote, 'off', state)
    assert.deepEqual(serving(), {})
    delete process.env.FAKE_TAILSCALE
  }
  const silent = createTcpServer(socket => socket.end('no\n')).listen(0, '127.0.0.1')
  await once(silent, 'listening')
  t.after(() => silent.close())
  assert.equal(cli('remote', 'on', '--port', '80').error.message, 'Choose a port from 1024 to 65535.')
  const failed = await run(t, 'remote', 'on', '--port', String(silent.address().port))
  assert.match((await failed.line).error.message, /Another program uses port/)
  writeFileSync(join(bin, 'systemctl'), '#!/bin/sh\nexit 1\n')
  assert.match(cli('remote', 'on').error.message, /remote on --foreground/)
  assert.equal(cli('remote', 'status').remote, 'off')
  await service.stop()
})

test('remote key belongs to the owner in a terminal and shows a key once', { timeout: 30000 }, t => {
  live(t)
  assert.equal(cli('remote', 'key').error.code, 'owner_required')
  assert.equal(terminal('', 'key', '--access', 'admin').status, 1)
  const shown = terminal('', 'key')
  assert.match(shown.stdout, /Key: fb_\S{43}\r?\nName: key\r?\nMay: ask/)
  assert.ok(!JSON.stringify(cli('remote', 'status')).includes('fb_'))
  assert.match(terminal('', 'key', 'laptop', '--access', 'read', '--expires', '30d').stdout, /May: read\r?\nExpires: \d{4}-/)
  assert.match(terminal('', 'key', 'laptop').stdout, /name_taken/)
  for (const value of ['0d', '30', '3y', '-1d']) assert.equal(cli('remote', 'key', `--expires=${value}`).error.code, 'usage', value)
  const states = () => cli('remote', 'status').connections.map(item => [item.name, item.access, item.state])
  assert.match(terminal('', 'pause', 'laptop').stdout, /Pause laptop\? .*\[y\/N\][^]*cancelled/)
  assert.deepEqual(states()[1], ['laptop', 'read', 'on'])
  assert.equal(cli('remote', 'pause', 'laptop').state, 'paused')
  assert.deepEqual(states(), [['key', 'ask', 'on'], ['laptop', 'read', 'paused']])
  assert.equal(cli('remote', 'resume', 'laptop').error.code, 'owner_required')
  assert.match(terminal('', 'resume', 'laptop').stdout, /laptop: on/)
  assert.equal(cli('revoke', 'key').state, 'removed')
  assert.deepEqual(cli('grants').connections.map(item => item.name), ['laptop'])
  assert.match(terminal('y', 'remove', 'laptop').stdout, /Remove laptop\? .*\[y\/N\][^]*laptop: removed/)
  assert.equal(cli('remote', 'remove', 'laptop').error.code, 'unknown_name')
})

test('only the owner in a terminal approves an app that freebubbles does not know, after seeing its exact address', { timeout: 30000 }, async t => {
  live(t)
  const provider = openProvider('live')
  t.after(() => provider.db.close())
  initialize(provider.db)
  const id = await requestSignIn(provider.db, { origin: 'https://here.example.com', client: 'made-up-id', callback: 'https://hub.example.com/callback', name: 'Hub' })
  assert.equal(cli('remote', 'approve', id).error.code, 'owner_required')
  assert.equal(cli('remote', 'approve').error.code, 'usage')
  const refused = terminal('n', 'approve', id).stdout
  assert.match(refused, /It calls itself: Hub\r?\nYou return to: https:\/\/hub\.example\.com\/callback\r?\n[^]*cancelled/)
  assert.doesNotMatch(refused, /Pairing code/)
  assert.match(terminal('y', 'approve', id).stdout, /Pairing code: [A-Z2-9]{4}-[A-Z2-9]{4} {2}\(one app, 10 minutes\)/)
  assert.match(terminal('y', 'approve', id === '000000' ? '000001' : '000000').stdout, /unknown_request/)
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
  const { NODE_OPTIONS } = process.env
  Object.assign(process.env, { FAKE_TAILSCALE: 'operator', NODE_OPTIONS: `${NODE_OPTIONS} ${withoutAccount}` })
  const { error } = cli('remote', 'on', '--port', port)
  assert.equal(error.code, 'tailscale_permission')
  assert.match(error.message, new RegExp(`user ID ${process.getuid()} has none.*adds an account.*--operator=NAME`))
  delete process.env.FAKE_TAILSCALE
  process.env.NODE_OPTIONS = NODE_OPTIONS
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
  assert.match(on().problem, /is offline, or its network blocks/)
  process.env.FAKE_DNS = 'clock'
  assert.match(cli('remote', 'status').problem, /clock of this machine is wrong.*set-ntp true/)
  delete process.env.FAKE_DNS
  assert.equal(readFileSync(tailnet + '.lookups', 'utf8').trim().split('\n').length, 2)
  assert.equal(cli('remote', 'on').url, 'https://messages.invalid/mcp')
  await service.stop()
})

test('an archive cannot be opened to the internet, and commands check their options', t => {
  isolate(t)
  assert.equal(cli('remote', 'on').error.code, 'unsupported_action')
  assert.equal(cli('remote', 'sideways').error.code, 'usage')
  assert.equal(cli('remote', 'off', '--follow').error.code, 'usage')
  assert.equal(cli('--mode', 'demo', 'remote', 'status').remote, 'off')
})

test('status works without loading the sign-in server library', t => {
  live(t)
  const refuse = `import { registerHooks } from 'node:module'
    registerHooks({ resolve(name, context, next) {
      if (name === 'oidc-provider') throw new Error('status loaded oidc-provider')
      return next(name, context)
    } })`
  process.env.NODE_OPTIONS += ` --import data:text/javascript,${encodeURIComponent(refuse)}`
  const status = cli('status')
  assert.equal(status.connected, true, JSON.stringify(status))
})

test('status says in one line what is wrong and what to run', inService, async t => {
  const { bin, serving, serve } = live(t)
  const port = await freePort()
  let service = await run(t, 'wait', '--follow')
  assert.equal(cli('remote', 'on', '--port', port).reachable, true)
  const problem = () => cli('remote', 'status').problem
  const good = serving()
  for (const [state, line] of [['stopped', /tailscaled/], ['signed_out', /sudo tailscale up/], ['renamed', /other\.tail\.invalid/]]) {
    serve({})
    process.env.FAKE_TAILSCALE = state
    assert.match(problem(), line, state)
  }
  delete process.env.FAKE_TAILSCALE
  assert.match(problem(), /no longer forwards.*freebubbles remote on/)
  assert.match(cli('status').remote.problem, /no longer forwards/)
  assert.equal(cli('remote', 'on').reachable, true)
  assert.deepEqual(serving(), good)
  process.env.FAKE_DNS = 'clock'
  const began = performance.now()
  assert.match(cli('remote', 'on').problem, /clock of this machine/)
  assert.ok(performance.now() - began < 20000)
  delete process.env.FAKE_DNS
  process.env.FAKE_TAILSCALE = 'expires'
  assert.match(cli('remote', 'status').warning, /2027-06-01.*Disable key expiry/)
  delete process.env.FAKE_TAILSCALE
  await service.stop()
  writeFileSync(join(bin, 'loginctl'), '#!/bin/sh\necho "Failed to get user: User ID 1000 is not logged in or lingering" >&2\nexit 1\n')
  writeFileSync(join(bin, 'systemctl'), '#!/bin/sh\nexit 1\n')
  assert.match(cli('remote', 'status').warning, /when you log out.*enable-linger/)
  writeFileSync(join(bin, 'systemctl'), '#!/bin/sh\necho active\n')
  const taken = createServer((req, res) => res.end()).listen(Number(port), '127.0.0.1')
  await once(taken, 'listening')
  t.after(() => taken.close())
  const status = spawn('bin/freebubbles', ['--json', 'remote', 'status'], { stdio: ['ignore', 'pipe', 'inherit'] })
  const [line] = await once(createInterface({ input: status.stdout }), 'line')
  assert.match(JSON.parse(line).problem, /Another program uses port/)
  service = await run(t, 'wait', '--follow')
  await sleep(1500)
  taken.close()
  taken.closeAllConnections()
  for (const deadline = Date.now() + 15000; problem() && Date.now() < deadline;) await sleep(200)
  assert.equal(problem(), undefined)
  await service.stop()
})

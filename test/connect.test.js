import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync,
  symlinkSync, writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { parse as parseToml } from 'smol-toml'
import { parse as parseYaml } from 'yaml'

const cliPath = resolve('bin/freebubbles')
const skillText = readFileSync('skills/freebubbles/SKILL.md', 'utf8')

function fixture(t) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'connect-')))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const run = (args, env = {}, entry = cliPath) => {
    const child = spawnSync(process.execPath, [entry, '--json', 'connect', ...args],
      { encoding: 'utf8', timeout: 10000, env: { HOME: home, PATH: '/usr/bin:/bin', ...env } })
    const value = JSON.parse(child.stdout)
    assert.equal(child.status, value.error ? 1 : 0, child.stderr)
    return value
  }
  const write = (path, text, mode = 0o600) => {
    const file = join(home, path)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, text)
    chmodSync(file, mode)
    return file
  }
  const read = path => readFileSync(join(home, path), 'utf8')
  return { home, run, write, read }
}

function snapshot(home) {
  return readdirSync(home, { recursive: true }).sort().map(path => {
    const info = lstatSync(join(home, path))
    return [path, info.mode, info.mtimeMs, info.isFile() ? readFileSync(join(home, path), 'utf8') : '']
  })
}

const command = [process.execPath, cliPath, 'mcp']
const configs = {
  claude: { file: '.claude.json', read: text => JSON.parse(text).mcpServers.freebubbles, skill: '.claude/skills' },
  codex: { file: '.codex/config.toml', read: text => parseToml(text).mcp_servers.freebubbles, skill: '.agents/skills' },
  cursor: { file: '.cursor/mcp.json', read: text => JSON.parse(text).mcpServers.freebubbles, skill: '.agents/skills' },
  hermes: { file: '.hermes/config.yaml', read: text => parseYaml(text).mcp_servers.freebubbles, skill: '.hermes/skills' },
  openclaw: { file: '.openclaw/openclaw.json', read: text => JSON.parse(text).mcp.servers.freebubbles, skill: '.openclaw/skills' }
}

for (const [client, { file, read: entryOf, skill }] of Object.entries(configs)) {
  test(`connect registers ${client} from nothing, installs the skill and then changes nothing`, t => {
    const { home, run, read } = fixture(t)
    const [result] = run([client]).clients
    assert.equal(result.client, client)
    assert.equal(result.config, join(home, file))
    assert.equal(result.changed, true)
    assert.equal(result.skill, join(home, skill, 'freebubbles'))
    assert.ok(result.next)
    const entry = entryOf(read(file))
    assert.deepEqual([entry.command, ...entry.args], command)
    assert.equal(entry.env, undefined)
    assert.equal(statSync(join(home, file)).mode & 0o777, 0o600)
    assert.equal(read(join(skill, 'freebubbles/SKILL.md')), skillText)
    const before = snapshot(home)
    const [again] = run([client]).clients
    assert.equal(again.changed, false)
    assert.match(again.next, /Nothing changed/)
    assert.deepEqual(snapshot(home), before)
  })
}

test('only the freebubbles data directories reach the client configuration', t => {
  const { home, run, read } = fixture(t)
  run(['claude', 'codex', 'hermes'], { FREEBUBBLES_HOME: join(home, 'data'), FREEBUBBLES_ENGINE: join(home, 'engine'), API_TOKEN: 'synthetic' })
  for (const client of ['claude', 'codex', 'hermes']) {
    const { file, read: entryOf } = configs[client]
    assert.deepEqual({ ...entryOf(read(file)).env }, { FREEBUBBLES_HOME: join(home, 'data'), FREEBUBBLES_ENGINE: join(home, 'engine') })
    assert.doesNotMatch(read(file), /synthetic/)
  }
})

test('JSON keeps other servers, keys, order and indentation', t => {
  const { run, read, write } = fixture(t)
  write('.claude.json', '{\n\t"numStartups": 12345678901234567890,\n\t"mcpServers": {\n\t\t"other": {"command":"x"}\n\t},\n\t"last": [1,2]\n}\n')
  run(['claude'])
  const text = read('.claude.json')
  assert.ok(text.startsWith('{\n\t"numStartups": 12345678901234567890,\n\t"mcpServers": {\n\t\t"freebubbles": {\n\t\t\t"type": "stdio",'))
  assert.ok(text.endsWith('\t\t},\n\t\t"other": {"command":"x"}\n\t},\n\t"last": [1,2]\n}\n'))
  assert.deepEqual(Object.keys(JSON.parse(text).mcpServers).sort(), ['freebubbles', 'other'])
})

test('one-line and empty JSON objects stay valid', t => {
  const { run, read, write } = fixture(t)
  for (const text of ['{}', '', '{"a":1}', '{"mcpServers":{}}', '{"mcpServers":{"other":{"command":"x"}},"a":1}', '{\r\n  "a": 1\r\n}\r\n']) {
    write('.claude.json', text)
    run(['claude'])
    const { mcpServers: { freebubbles, ...others }, ...rest } = JSON.parse(read('.claude.json'))
    const { mcpServers = {}, ...before } = JSON.parse(text || '{}')
    assert.deepEqual([freebubbles.command, ...freebubbles.args], command)
    assert.deepEqual([others, rest], [mcpServers, before])
    assert.equal(/(?<!\r)\n/.test(read('.claude.json')), !text.includes('\r\n') && read('.claude.json').includes('\n'))
  }
})

test('OpenClaw JSON5 keeps comments, unquoted keys, single quotes and trailing commas', t => {
  const { run, read, write } = fixture(t)
  const other = "      // the other server\n      other: { command: 'x', args: ['it\\'s // text',], }, // keep\n    },\n  },\n  /* tail */\n}\n"
  write('.openclaw/openclaw.json', `// top\n{\n  gateway: { port: +18789, },\n  mcp: {\n    servers: { // servers\n${other}`)
  run(['openclaw'])
  const text = read('.openclaw/openclaw.json')
  assert.ok(text.startsWith('// top\n{\n  gateway: { port: +18789, },\n  mcp: {\n    servers: { // servers\n      "freebubbles": {'))
  assert.ok(text.endsWith('      },\n' + other))
  assert.equal(run(['openclaw']).clients[0].changed, false)
})

test('Codex TOML keeps comments, spacing and neighbouring tables', t => {
  const { run, read, write } = fixture(t)
  const head = '# mine\nmodel   = "x" # keep\nnotes = """\n[mcp_servers.freebubbles]\n"""\n\n'
  const tail = '\n# about other\n[mcp_servers.other]\ncommand = "a" # c\n'
  write('.codex/config.toml', `${head}[mcp_servers.freebubbles]\ncommand = "/old"\nargs = [\n  "mcp",\n]\nenabled_tools = ["get_status"]\n\n[mcp_servers.freebubbles.env]\nFREEBUBBLES_HOME = "/old"\n${tail}`)
  assert.equal(run(['codex']).error.code, 'unsafe_config')
  const plain = head.replace('[mcp_servers.freebubbles]', 'text')
  write('.codex/config.toml', read('.codex/config.toml').replace(head, plain))
  assert.equal(run(['codex']).clients[0].changed, true)
  const text = read('.codex/config.toml')
  assert.ok(text.startsWith(plain))
  assert.ok(text.endsWith(tail))
  const entry = parseToml(text).mcp_servers.freebubbles
  assert.deepEqual([entry.command, ...entry.args], command)
  assert.deepEqual(entry.enabled_tools, ['get_status'])
  assert.equal(entry.env, undefined)
})

test('Hermes YAML keeps comments, quoting and block layout', t => {
  const { run, read, write } = fixture(t)
  const head = '# mine\nmodel: "x"   # keep\nmcp_servers:  # servers'
  const tail = '\n    # about time\n    time:\n        command: uvx\n        args: ["mcp-server-time"]\n\n# end\nflag: yes\n'
  write('.hermes/config.yaml', head + tail)
  run(['hermes'])
  const text = read('.hermes/config.yaml')
  assert.ok(text.startsWith(head + '\n    freebubbles:\n'))
  assert.ok(text.endsWith(tail))
  assert.equal(run(['hermes']).clients[0].changed, false)
})

test('Hermes YAML handles empty, missing, flow and existing server sections', t => {
  const { run, read, write } = fixture(t)
  for (const text of ['a: 1', '# only a comment\n', 'mcp_servers:\nb: 2\n', 'mcp_servers: {}\nb: 2\n', 'mcp_servers: {x: {command: y}} # c\nb: 2\n',
    'mcp_servers:\n  freebubbles:\n    command: /old\n    args: [a]\n\n  # z\n  z: {command: q}\nb: 2\n']) {
    write('.hermes/config.yaml', text)
    run(['hermes'])
    const { mcp_servers: { freebubbles, ...others }, ...rest } = parseYaml(read('.hermes/config.yaml'))
    const { mcp_servers: old, ...before } = parseYaml(text) ?? {}
    const { freebubbles: _, ...oldOthers } = old ?? {}
    assert.deepEqual([freebubbles.command, ...freebubbles.args], command)
    assert.deepEqual([others, rest], [oldOthers, before])
    for (const comment of text.match(/# .*/g) ?? []) assert.ok(read('.hermes/config.yaml').includes(comment))
  }
})

test('an old HTTP entry is replaced and its token removed', t => {
  const { run, read, write } = fixture(t)
  write('.cursor/mcp.json', '{"mcpServers":{"freebubbles":{"url":"http://127.0.0.1:7331/mcp","headers":{"Authorization":"Bearer synthetic"}}}}')
  const result = run(['cursor'])
  assert.doesNotMatch(JSON.stringify(result), /synthetic/)
  assert.deepEqual(JSON.parse(read('.cursor/mcp.json')).mcpServers.freebubbles, { type: 'stdio', command: command[0], args: command.slice(1) })
})

test('an old stdio entry keeps the owner limits and other environment values', t => {
  const { run, read, write } = fixture(t)
  write('.hermes/config.yaml', 'mcp_servers:\n  freebubbles:\n    command: /old\n    env: {FREEBUBBLES_HOME: /old, LANG: C}\n    tools: {exclude: [send_message]}\n')
  run(['hermes'])
  const entry = parseYaml(read('.hermes/config.yaml')).mcp_servers.freebubbles
  assert.deepEqual(entry, { command: command[0], args: command.slice(1), env: { LANG: 'C' }, tools: { exclude: ['send_message'] } })
})

test('a broken file stops every client before anything is written', t => {
  const broken = {
    claude: ['.claude.json', '{"secret": "synthetic",}'],
    codex: ['.codex/config.toml', 'secret = "synthetic'],
    cursor: ['.cursor/mcp.json', '{"mcpServers": ["synthetic"]}'],
    hermes: ['.hermes/config.yaml', 'secret: [synthetic\nb: {'],
    openclaw: ['.openclaw/openclaw.json', '{mcp: {servers: "synthetic"}}']
  }
  for (const [client, [file, text]] of Object.entries(broken)) {
    const { home, run, write } = fixture(t)
    write(file, text)
    const before = snapshot(home)
    const { error } = run([client === 'claude' ? 'codex' : 'claude', client])
    assert.equal(error.code, 'unsafe_config')
    assert.match(error.message, /Nothing changed.*--print/)
    assert.ok(error.message.includes(file))
    assert.doesNotMatch(error.message, /synthetic/)
    assert.deepEqual(snapshot(home), before)
    assert.ok(run([client, '--print']).clients[0].snippet)
  }
})

test('a symlinked config keeps its link, target and mode', t => {
  const { home, run, read, write } = fixture(t)
  write('dotfiles/claude.json', '{"a": 1}', 0o640)
  symlinkSync('dotfiles/claude.json', join(home, '.claude.json'))
  run(['claude'])
  assert.ok(lstatSync(join(home, '.claude.json')).isSymbolicLink())
  assert.equal(statSync(join(home, 'dotfiles/claude.json')).mode & 0o777, 0o640)
  assert.equal(JSON.parse(read('dotfiles/claude.json')).a, 1)
  assert.deepEqual(readdirSync(join(home, 'dotfiles')), ['claude.json'])
  rmSync(join(home, 'dotfiles/claude.json'))
  assert.equal(run(['claude']).error.code, 'broken_link')
})

test('each client honours its own directory overrides', t => {
  const { home, run, write } = fixture(t)
  const configOf = (client, env) => run([client], env).clients[0]
  const claude = configOf('claude', { CLAUDE_CONFIG_DIR: join(home, 'cc') })
  assert.deepEqual([claude.config, claude.skill], [join(home, 'cc/.claude.json'), join(home, 'cc/skills/freebubbles')])
  write('.claude/.config.json', '{"legacy": true}')
  assert.equal(configOf('claude').config, join(home, '.claude/.config.json'))
  assert.equal(configOf('codex', { CODEX_HOME: join(home, 'cx') }).config, join(home, 'cx/config.toml'))
  assert.equal(configOf('hermes', { HERMES_HOME: '~/hh' }).config, join(home, 'hh/config.yaml'))
  write('.hermes/active_profile', 'work\n')
  const hermes = configOf('hermes')
  assert.deepEqual([hermes.config, hermes.skill],
    [join(home, '.hermes/profiles/work/config.yaml'), join(home, '.hermes/profiles/work/skills/freebubbles')])
  assert.equal(configOf('openclaw', { OPENCLAW_PROFILE: 'dev' }).config, join(home, '.openclaw-dev/openclaw.json'))
  assert.equal(configOf('openclaw', { OPENCLAW_HOME: join(home, 'oh') }).config, join(home, 'oh/.openclaw/openclaw.json'))
  const openclaw = configOf('openclaw', { OPENCLAW_STATE_DIR: '~/state', OPENCLAW_CONFIG_PATH: join(home, 'oc.json5') })
  assert.deepEqual([openclaw.config, openclaw.skill], [join(home, 'oc.json5'), join(home, 'state/skills/freebubbles')])
})

test('without a name, connect uses every client it detects', t => {
  const { home, run, write } = fixture(t)
  const { error } = run([])
  assert.equal(error.code, 'no_client')
  assert.match(error.message, /claude, codex, cursor, hermes, openclaw.*--print/)
  assert.deepEqual(readdirSync(home), [])
  assert.deepEqual(run(['--print']).clients.map(c => c.client), Object.keys(configs))
  write('bin/codex', '#!/bin/sh\n', 0o700)
  mkdirSync(join(home, '.hermes'))
  assert.deepEqual(run([], { PATH: join(home, 'bin') }).clients.map(c => c.client), ['codex', 'hermes'])
})

test('an unknown client is a usage error that lists the valid ones', t => {
  const { run } = fixture(t)
  for (const name of ['emacs', 'constructor']) {
    const { error } = run(['claude', name])
    assert.equal(error.code, 'usage')
    assert.match(error.message, /claude, codex, cursor, hermes, openclaw/)
  }
})

test('--print writes nothing and shows a complete snippet and the client command', t => {
  const { home, run, write } = fixture(t)
  write('.claude.json', '{"token": "synthetic"}')
  const before = snapshot(home)
  const data = join(home, 'my data')
  const { clients } = run([...Object.keys(configs), '--print'], { FREEBUBBLES_HOME: data })
  assert.deepEqual(snapshot(home), before)
  assert.doesNotMatch(JSON.stringify(clients), /synthetic/)
  for (const { client, config, snippet, command: add } of clients) {
    assert.equal(config, join(home, configs[client].file))
    const entry = configs[client].read(snippet)
    assert.deepEqual([entry.command, ...entry.args, entry.env.FREEBUBBLES_HOME], [...command, data])
    if (client === 'cursor') assert.equal(add, undefined)
    else assert.match(add, new RegExp(`^${client} mcp (add|set) `))
  }
  assert.ok(clients[0].command.includes(`-e 'FREEBUBBLES_HOME=${data}' -- `))
})

test('someone else\'s skill named freebubbles stays, and an old copy of ours is refreshed', t => {
  const { home, run, read, write } = fixture(t)
  const file = '.claude/skills/freebubbles/SKILL.md'
  write(file, '---\nname: bubbles-tea\n---\nname: freebubbles\n')
  const [kept] = run(['claude']).clients
  assert.equal(kept.skill, undefined)
  assert.match(kept.next, /Skill not installed/)
  assert.match(read(file), /bubbles-tea/)
  write(file, '---\nname: freebubbles\n---\nold\n')
  write('.claude/skills/freebubbles/notes.md', 'mine')
  const [refreshed] = run(['claude']).clients
  assert.equal(refreshed.changed, true)
  assert.equal(read(file), skillText)
  assert.equal(read('.claude/skills/freebubbles/notes.md'), 'mine')
  rmSync(join(home, '.claude/skills/freebubbles'), { recursive: true })
  write('checkout/SKILL.md', '---\nname: freebubbles\n---\nlinked\n')
  symlinkSync(join(home, 'checkout'), join(home, '.claude/skills/freebubbles'))
  assert.equal(run(['claude']).clients[0].changed, false)
  assert.match(read('checkout/SKILL.md'), /linked/)
})

test('the shell-installed link is registered alone only when it brings its own Node', t => {
  const { home, run, read } = fixture(t)
  const current = join(home, '.freebubbles/cli/current')
  const link = join(home, '.local/bin/freebubbles')
  mkdirSync(dirname(current), { recursive: true })
  mkdirSync(dirname(link), { recursive: true })
  symlinkSync(process.cwd(), current)
  symlinkSync(join(current, 'bin/freebubbles'), link)
  const registered = () => {
    const { command: file, args } = configs.claude.read(read('.claude.json'))
    return [file, ...args]
  }
  run(['claude'])
  assert.deepEqual(registered(), [process.execPath, join(current, 'bin/freebubbles'), 'mcp'])
  mkdirSync(join(home, '.freebubbles/node/bin'), { recursive: true })
  symlinkSync(process.execPath, join(home, '.freebubbles/node/bin/node'))
  assert.equal(run(['claude']).clients[0].changed, true)
  assert.deepEqual(registered(), [link, 'mcp'])
})

test('the registered nvm command starts with a minimal PATH and follows the default Node', t => {
  const { home, run, read } = fixture(t)
  const nvm = join(home, '.nvm')
  const bin = join(nvm, 'versions/node/v24.13.0/bin')
  mkdirSync(bin, { recursive: true })
  symlinkSync(process.execPath, join(bin, 'node'))
  writeFileSync(join(nvm, 'nvm-exec'), `#!/bin/sh\n[ "$NODE_VERSION" = default ] || exit 127\nPATH="${bin}:$PATH" exec "$@"\n`, { mode: 0o700 })
  run(['claude'], { PATH: `${bin}:/usr/bin:/bin`, NVM_DIR: nvm })
  const { command: file, args, env } = configs.claude.read(read('.claude.json'))
  assert.equal(env, undefined)
  assert.doesNotMatch(args.join(' '), /v24/)
  const child = spawnSync(file, args.with(-1, '--version'), { encoding: 'utf8', cwd: '/', env: { HOME: home, PATH: '/usr/bin:/bin' } })
  assert.match(child.stdout, /^freebubbles \d/)
})

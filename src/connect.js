import {
  accessSync, chmodSync, constants, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync,
  realpathSync, renameSync, rmSync, statSync, writeFileSync
} from 'node:fs'
import { homedir } from 'node:os'
import { basename, delimiter, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { renderEntry, setEntry } from './config-files.js'
import { check } from './data.js'
import { executablePaths } from './maintenance.js'

const name = 'freebubbles'
const home = homedir()
const skillSource = fileURLToPath(new URL('../skills/freebubbles', import.meta.url))
const agentSkills = join(home, '.agents/skills')
const setting = key => process.env[key]?.trim()
const expand = (path, base = home) => resolve(path.replace(/^~(?=$|\/)/, () => base))

const clients = {
  claude: {
    binaries: ['claude'], format: 'json', path: ['mcpServers', name], type: 'stdio',
    locate() {
      const custom = process.env.CLAUDE_CONFIG_DIR
      const dir = resolve(custom || join(home, '.claude'))
      const legacy = join(dir, '.config.json')
      const config = statSync(legacy, { throwIfNoEntry: false })?.size ? legacy : join(custom ? dir : home, '.claude.json')
      return { dir, config, skills: join(dir, 'skills') }
    },
    add: ({ command, args, env }) => ['claude', 'mcp', 'add', '--scope', 'user', name, ...flags('-e', env), '--', command, ...args],
    next: 'Restart open Claude Code sessions.'
  },
  codex: {
    binaries: ['codex'], format: 'toml', path: ['mcp_servers', name],
    locate() {
      const dir = resolve(process.env.CODEX_HOME || join(home, '.codex'))
      return { dir, config: join(dir, 'config.toml'), skills: agentSkills }
    },
    add: ({ command, args, env }) => ['codex', 'mcp', 'add', name, ...flags('--env', env), '--', command, ...args],
    next: 'Restart Codex.'
  },
  cursor: {
    binaries: ['cursor', 'cursor-agent'], format: 'json5', path: ['mcpServers', name], type: 'stdio',
    locate() {
      const dir = join(home, '.cursor')
      return { dir, config: join(dir, 'mcp.json'), skills: agentSkills }
    },
    next: 'Restart Cursor.'
  },
  hermes: {
    binaries: ['hermes'], format: 'yaml', path: ['mcp_servers', name],
    locate() {
      const dir = hermesHome()
      return { dir, config: join(dir, 'config.yaml'), skills: join(dir, 'skills') }
    },
    add: ({ command, args, env }) => ['hermes', 'mcp', 'add', name, ...flags('--env', env), '--command', command, '--args', ...args],
    next: 'Start a new Hermes session, or run /reload mcp in an open one.'
  },
  openclaw: {
    binaries: ['openclaw'], format: 'json5', path: ['mcp', 'servers', name],
    locate() {
      const base = expand(setting('OPENCLAW_HOME') || home)
      const profile = setting('OPENCLAW_PROFILE')
      const suffix = profile && profile.toLowerCase() !== 'default' ? `-${profile}` : ''
      const dir = expand(setting('OPENCLAW_STATE_DIR') || join(base, `.openclaw${suffix}`), base)
      const config = expand(setting('OPENCLAW_CONFIG_PATH') || join(dir, 'openclaw.json'), base)
      return { dir, config, skills: join(dir, 'skills') }
    },
    add: entry => ['openclaw', 'mcp', 'set', name, JSON.stringify(entry)],
    next: 'Start a new OpenClaw session. A running gateway picks up the change by itself.'
  }
}
const names = Object.keys(clients)

function hermesHome() {
  const dir = expand(setting('HERMES_HOME') || join(home, '.hermes'))
  const active = join(dir, 'active_profile')
  if (basename(dirname(dir)) === 'profiles' || !existsSync(active)) return dir
  const profile = readFileSync(active, 'utf8').trim()
  return profile && profile !== 'default' ? join(dir, 'profiles', profile) : dir
}

function flags(flag, env = {}) {
  return Object.entries(env).flatMap(([key, value]) => [flag, `${key}=${value}`])
}

function shellQuote(value) {
  return /^[\w@%+=:,./-]+$/.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`
}

export const installedClients = () => names.filter(id => {
  const { binaries, locate } = clients[id]
  const { dir, config } = locate()
  return existsSync(dir) || existsSync(config) || binaries.some(binary =>
    process.env.PATH?.split(delimiter).some(path => {
      try { accessSync(join(path, binary), constants.X_OK); return true } catch { return false }
    }))
})

function launcher() {
  check(!skillSource.includes('/_npx/'), 'install_first', 'npx keeps only a temporary copy. Install freebubbles first, then run freebubbles connect.')
  const link = join(home, '.local/bin/freebubbles')
  const linked = lstatSync(link, { throwIfNoEntry: false })?.isSymbolicLink() &&
    resolve(dirname(link), readlinkSync(link)).startsWith(join(home, '.freebubbles/cli/current') + '/')
  if (linked && existsSync(join(home, '.freebubbles/node/bin/node'))) return [link]
  const { environment: { PATH, ...environment }, argv } = executablePaths()
  const assignments = Object.entries(environment).map(([key, value]) => `${key}=${value}`)
  return assignments.length ? ['/usr/bin/env', ...assignments, ...argv] : argv
}

function serverEntry(type) {
  const [command, ...args] = launcher()
  const env = {}
  for (const key of ['FREEBUBBLES_HOME', 'FREEBUBBLES_ENGINE']) {
    if (process.env[key]) env[key] = resolve(process.env[key])
  }
  return { ...(type && { type }), command, args: [...args, 'mcp'], ...(Object.keys(env).length && { env }) }
}

function merge(previous, entry) {
  if (!previous?.command) return entry
  const { env: before, ...rest } = previous
  const { FREEBUBBLES_HOME, FREEBUBBLES_ENGINE, ...others } = before ?? {}
  const env = { ...others, ...entry.env }
  return { ...rest, ...entry, ...(Object.keys(env).length && { env }) }
}

function follow(path) {
  if (existsSync(path)) return realpathSync(path)
  check(!lstatSync(path, { throwIfNoEntry: false }), 'broken_link', `${path} links to a missing file. Nothing changed. Fix the link, or use --print.`)
  return path
}

function readText(path) {
  return existsSync(path) ? new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(readFileSync(path)) : ''
}

function writeAtomic(path, content) {
  const tmp = `${path}.${process.pid}.tmp`
  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    const mode = statSync(path, { throwIfNoEntry: false })?.mode ?? 0o600
    writeFileSync(tmp, content, { flag: 'wx', mode: 0o600 })
    chmodSync(tmp, mode & 0o777)
    renameSync(tmp, path)
  } catch {
    rmSync(tmp, { force: true })
    check(false, 'write_failed', `Cannot write ${path}. Fix its permissions and retry, or use --print.`)
  }
}

function planConfig(client, config) {
  const path = follow(config)
  try {
    const before = readText(path)
    const after = setEntry(client.format, before, client.path, previous => merge(previous, serverEntry(client.type)))
    return { path, before, after }
  } catch {
    check(false, 'unsafe_config', `${config} cannot be read or edited safely. Nothing changed. Fix the file, or add the entry yourself with --print.`)
  }
}

function isOurSkill(dir) {
  const file = join(dir, 'SKILL.md')
  if (!existsSync(file)) return false
  const [, front = ''] = /^---\r?\n([\s\S]*?)\r?\n---/.exec(readFileSync(file, 'utf8')) ?? []
  return /^name:\s*["']?freebubbles["']?\s*$/m.test(front)
}

function planSkill(skills) {
  const dir = join(skills, name)
  const present = lstatSync(dir, { throwIfNoEntry: false })
  if (!existsSync(skillSource)) return { files: [] }
  if (present && !isOurSkill(dir)) return { files: [], conflict: dir }
  if (present?.isSymbolicLink()) return { dir, files: [] }
  const files = readdirSync(skillSource, { recursive: true })
    .filter(file => statSync(join(skillSource, file)).isFile())
    .map(file => ({ path: follow(join(dir, file)), content: readFileSync(join(skillSource, file)) }))
    .filter(({ path, content }) => !existsSync(path) || !readFileSync(path).equals(content))
  return { dir, files }
}

function preview(id) {
  const client = clients[id]
  const { config, skills } = client.locate()
  const entry = serverEntry(client.type)
  return {
    client: id, config, snippet: renderEntry(client.format, client.path, entry),
    ...(client.add && { command: client.add(entry).map(shellQuote).join(' ') }),
    ...(existsSync(skillSource) && { skill: join(skills, name), skill_source: skillSource })
  }
}

function plan(id) {
  const { config, skills } = clients[id].locate()
  return { id, config, edit: planConfig(clients[id], config), skill: planSkill(skills) }
}

function apply({ id, config, edit, skill }) {
  const changed = edit.after !== edit.before || skill.files.length > 0
  if (edit.after !== edit.before) {
    check(readText(edit.path) === edit.before, 'config_changed', `${config} changed while connecting. Run freebubbles connect again.`)
    writeAtomic(edit.path, edit.after)
  }
  for (const { path, content } of skill.files) writeAtomic(path, content)
  const next = changed ? clients[id].next : 'Already connected. Nothing changed.'
  return {
    client: id, config, changed, ...(skill.dir && { skill: skill.dir }),
    next: skill.conflict ? `${next} Skill not installed: ${skill.conflict} is not a freebubbles skill.` : next
  }
}

export function connect(requested, { print } = {}) {
  const unknown = requested.find(id => !Object.hasOwn(clients, id))
  check(unknown === undefined, 'usage', `Unknown client. Use ${names.join(', ')}.`)
  const found = requested.length ? [...new Set(requested)] : installedClients()
  if (print) return { clients: (found.length ? found : names).map(preview) }
  check(found.length, 'no_client',
    `No supported agent app found. Name one: ${names.join(', ')}. For another MCP client, register the command "freebubbles mcp", or see --print.`)
  return { clients: found.map(plan).map(apply) }
}

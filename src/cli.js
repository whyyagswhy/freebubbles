import { parseArgs } from 'node:util'
import { createInterface } from 'node:readline/promises'
import { setTimeout as sleep } from 'node:timers/promises'
import { randomUUID } from 'node:crypto'

process.umask(0o077)
const strings = ['mode', 'port', 'origin', 'callback', 'output', 'chat', 'limit', 'offset',
  'query', 'before', 'after', 'request-id', 'target', 'text', 'title', 'digest', 'name', 'reaction', 'until', 'address', 'state']
const flags = ['json', 'help', 'follow', 'allow-write', 'modern', 'chatgpt', 'json-only', 'api-key', 'status',
  'history', 'no-history', 'contacts', 'no-contacts', 'hardware-only', 'auto', 'no-auto', 'scheduled']
const options = {
  ...Object.fromEntries(strings.map(k => [k, { type: 'string' }])),
  ...Object.fromEntries(flags.map(k => [k, { type: 'boolean' }])),
  member: { type: 'string', multiple: true }
}
const args = process.argv.slice(2)
const json = args.includes('--json')
let mode = 'offline'
let engine

function print(value) {
  const line = JSON.stringify({ mode, ...value }, null, json ? 0 : 2)
  console.log(json ? line : printable(line))
}

function printable(line) {
  return line.replace(/[\u007f-\uffff]/g, ch => '\\u' + ch.charCodeAt(0).toString(16).padStart(4, '0'))
}


async function askLine(question) {
  const rl = createInterface({ input: process.stdin, output: process.stdout })
  try { return (await rl.question(question)).trim() } finally { rl.close() }
}

async function askHidden(question) {
  const { stdin, stdout } = process
  return new Promise(resolve => {
    stdout.write(question)
    const wasRaw = stdin.isRaw
    if (stdin.setRawMode) stdin.setRawMode(true)
    stdin.resume()
    let value = ''
    const cleanup = () => {
      stdin.off('data', onData)
      if (stdin.setRawMode) stdin.setRawMode(wasRaw ?? false)
      stdin.pause()
    }
    const onData = buf => {
      for (const ch of buf.toString('utf8')) {
        if (ch === '\r' || ch === '\n') { cleanup(); stdout.write('\n'); resolve(value); return }
        if (ch === '\u0003') { cleanup(); stdout.write('\n'); process.exit(130) }
        if (ch === '\u007f' || ch === '\b') { value = value.slice(0, -1); continue }
        if (ch >= ' ') value += ch
      }
    }
    stdin.on('data', onData)
  })
}

function help() {
  console.log(`freebubbles [--mode offline|demo|live] [--json] COMMAND
  demo                   Try a fictional chat without a Mac or account
  doctor [--origin HTTPS_ORIGIN --port 7332] | status | handles
  setup [--state PATH] [--contacts | --no-contacts]  Mac-free live iMessage on Linux x64 or ARM64
  setup --hardware-only                              Run on any Mac once: print the activation code
  service install | uninstall | status              Linux systemd user service
  update [--auto | --no-auto]                      Refresh or manage the daily check
  setup --mode demo|offline --origin HTTPS_ORIGIN [--until ISO_TIME]   Prepare owner review only
  review --mode demo|offline [--status]              --json is always status-only
  review --mode live --origin HTTPS_ORIGIN [--status]  Approve a connection in a private terminal
  import PATH            JSON archive; offline only
  import-imsg PATH       imsg history --json export; offline only
  import-db PATH         Trusted, copied Messages chat.db; offline only
  import-contacts PATH   JSON contacts; offline only
  chats | contacts [--query TEXT]                    [--offset N] [--limit N]
  history --chat ID                                [--before N] [--limit N]
  search --query TEXT [--chat ID]                  [--before N] [--limit N]
  watch [--after N] [--chat ID] [--follow]         [--limit N]
  serve [--port 7331] [--allow-write]               Loopback only by default
  --mode live serve --origin HTTPS_ORIGIN [--port 7332] [--chatgpt | --callback URL] [--api-key] [--allow-write]
  tunnel [--port 7332]                              Print proxy commands only. Never starts a tunnel.
  --mode demo serve --json-only --origin HTTPS_ORIGIN --chatgpt   Read-only, no SSE
  client-config [--port 7331] [--allow-write] [--output NEW_FILE] [--origin HTTPS_ORIGIN [--api-key | --chatgpt | --callback URL]]
  probe [--port 7331] [--allow-write] [--modern]    Local MCP discovery and status
  grants | revoke ID                                Owner access management

Demo simulates. Live sends only after owner approval. Use --request-id ID for retries.
  group --title TEXT --member HANDLE --member HANDLE   Demo only
  chat --chat ID                                    Live only
  direct --address HANDLE --text TEXT                 Live only
  send (--chat ID | --address HANDLE) --text TEXT
Demo only:
  reply --chat ID --target MESSAGE --text TEXT
  tapback --chat ID --target MESSAGE --reaction love|like|dislike|laugh|emphasize|question
  stage PATH | file --chat ID --digest SHA256 --name NAME
Demo and live:
  request --request-id ID | approve ID | deny ID
After setup, live is the default. Use --mode offline for archives.
Live supports one-to-one text. Remote MCP requires an HTTPS proxy. Windows requires Ubuntu on WSL2.
See docs/live.md for setup and limits.`)
}

async function confirm(details) {
  const { check } = await import('./data.js')
  check(process.stdin.isTTY && process.stdout.isTTY, 'owner_required', 'Review in an interactive owner terminal.')
  console.log(printable(JSON.stringify({ mode, ...details }, null, 2)))
  const rl = createInterface({ input: process.stdin, output: process.stdout })
  try {
    const answer = await rl.question('Type the exact request ID to confirm, or press Enter to cancel: ')
    check(answer === details.id, 'cancelled', 'Nothing changed.')
  } finally {
    rl.close()
  }
}

async function main() {
  const { values: v, positionals: [command, ...rest], tokens } = parseArgs({ args, options, allowPositionals: true, tokens: true })
  if (v.help || !command || command === 'help') return help()
  if (command === 'review' || (command === 'setup' && (v.origin || v.mode === 'demo' || v.mode === 'offline'))) {
    const { runReview } = await import('./review.mjs')
    const commandIndex = tokens.find(t => t.kind === 'positional').index
    return runReview(command, args.toSpliced(commandIndex, 1))
  }
  if (command === 'authorize') {
    print({ error: { code: 'review_required', message: 'Use the current review page and the installed reviewer. Do not put a request ID on the command line.' } })
    process.exitCode = 1
    return
  }
  const { check, importArchive, importContacts, importImsg, importMessagesDB } = await import('./data.js')
  check(process.platform !== 'win32', 'unsupported_platform', 'Use freebubbles inside Ubuntu on WSL2, not native Windows.')
  const { openProvider, OpenBubbles } = await import('./provider.js')
  const { configured, install, saveSession, sessionPath } = await import('./engine.js')
  const { tools, invoke } = await import('./tools.js')
  mode = command === 'demo' ? 'demo' : v.mode ?? (command === 'setup' || configured() ? 'live' : mode)
  const fields = Object.keys(v).filter(key => !['mode', 'json'].includes(key))
  function expect(count, allowed = []) {
    check(rest.length === count && fields.every(k => allowed.includes(k)),
      'usage', 'Wrong arguments. Run freebubbles --help.')
  }
  if (command === 'tunnel') {
    expect(0, ['port'])
    const { tunnel } = await import('./tunnel.js')
    return print(tunnel(v.port))
  }
  if (command === 'service' || command === 'update') {
    const { manageService, update } = await import('./maintenance.js')
    check(!v.mode || v.mode === 'live', 'usage', 'Run this command without a mode.')
    if (command === 'service') {
      expect(1)
      check(['install', 'uninstall', 'status'].includes(rest[0]), 'usage', 'Use service install, uninstall or status.')
      return print(manageService(rest[0]))
    }
    expect(0, ['auto', 'no-auto', 'scheduled'])
    check(fields.length <= 1, 'usage', 'Choose --auto or --no-auto.')
    return print(update(v))
  }
  if (command === 'setup') {
    expect(0, ['state', 'history', 'no-history', 'contacts', 'no-contacts', 'hardware-only'])
    check(mode === 'live' && !(v.history && v['no-history']) && !(v.contacts && v['no-contacts']),
      'usage', 'Choose one setting for each import.')
    const { existsSync } = await import('node:fs')
    const { join } = await import('node:path')
    const { readMacHardware } = await import('./mac-hardware.mjs')
    const readHardware = () => {
      let line
      try {
        line = readMacHardware()
      } catch {
        line = null
      }
      check(typeof line === 'string' && /^[A-Za-z0-9+/=_-]+$/.test(line) &&
        Buffer.from(line, 'base64').subarray(0, 4).toString('ascii') === 'OABS',
      'hardware_failed', 'Could not read this Mac hardware. Use a real Mac, not a VM. If Python 3 is missing, run xcode-select --install and try again.')
      return line
    }
    if (v['hardware-only']) {
      check(process.platform === 'darwin', 'unsupported_platform', 'Run setup --hardware-only on a Mac once to get your activation code.')
      const code = readHardware()
      if (json) return print({ code })
      console.log(code)
      return
    }
    const macCommand = 'npx --yes --ignore-scripts git+https://github.com/whyyagswhy/freebubbles.git setup'
    const path = v.state ?? sessionPath()
    const darwin = process.platform === 'darwin'
    const signedIn = existsSync(join(path, 'account.plist'))
    let activation = ''
    let contacts = v.contacts
    let history = v.history
    const interactive = process.stdin.isTTY && !json
    let enrolled = false
    if (!signedIn && darwin) {
      activation = readHardware()
      console.log(`\nActivation code for your Linux machine:\n\n  ${activation}\n`)
      console.log(`On Linux, run:\n\n  ${macCommand}\n`)
      if (!interactive) {
        if (json) return print({ code: activation, next: 'Run setup on your Linux machine and paste this activation code.' })
        return
      }
      console.log('You can continue setup on this Mac now by pressing Enter, or copy the code and stop here with Ctrl+C.')
    }
    if (!signedIn && !darwin) {
      check(interactive, 'usage', 'Run freebubbles setup in a terminal to answer the sign-in questions.')
      console.log('\nWelcome to freebubbles.\nYou need one Mac, once, to create an activation code. Everything else happens here.\n')
      console.log('On any Mac, run this one command and copy the code it prints:\n\n  ' + macCommand + '\n')
      const rl = createInterface({ input: process.stdin, output: process.stdout })
      try {
        activation = (await rl.question('Paste the activation code from your Mac: ')).trim()
        check(activation, 'usage', 'An activation code is required. Run setup on a Mac to get one: ' + macCommand)
        if (!contacts && !v['no-contacts']) contacts = /^(y|yes)$/i.test((await rl.question('Import names and addresses from iCloud Contacts? [y/N] ')).trim())
        if (history === undefined && !v['no-history']) history = /^(y|yes)$/i.test((await rl.question('Import your old iMessage history from iCloud? [y/N] ')).trim())
      } finally { rl.close() }
      enrolled = true
    } else if (interactive) {
      const rl = createInterface({ input: process.stdin, output: process.stdout })
      try {
        if (!signedIn && darwin) {
          const given = (await rl.question('Activation code [press Enter to use the code above]: ')).trim()
          if (given) activation = given
        }
        if (!contacts && !v['no-contacts']) contacts = /^(y|yes)$/i.test((await rl.question('Import names and addresses from iCloud Contacts? [y/N] ')).trim())
        if (history === undefined && !v['no-history']) history = /^(y|yes)$/i.test((await rl.question('Import your old iMessage history from iCloud? [y/N] ')).trim())
      } finally { rl.close() }
      enrolled = darwin
    }
    if (enrolled) {
      const { mkdirSync } = await import('node:fs')
      mkdirSync(path, { recursive: true, mode: 0o700 })
    }
    const state = await install(path, { allowEmpty: enrolled })
    const live = new OpenBubbles()
    engine = live.engine
    if (enrolled) {
      const email = await askLine('Apple ID email: ')
      const password = await askHidden('Apple ID password (hidden): ')
      await engine.start(state, () => {}, { allowEmpty: true })
      let result = await engine.enroll(activation, email, password)
      while (result?.state === 'needs_code' || result?.state === 'needs_sms_code') {
        const code = await askHidden('6-digit code from your Apple devices (hidden): ')
        result = await engine.enrollCode(code)
      }
      const states = {
        invalid_code: 'That activation code was not accepted. Get a fresh one from setup --hardware-only on a Mac.',
        auth_error: 'Apple did not accept that Apple ID and password. Run setup again.',
        bad_code: 'That code was not accepted. Run setup again to request a new one.',
        needs_sms: 'Apple wants an SMS verification code. Approve the sign-in on your iPhone or add a trusted number, then run setup again.',
        needs_extra: 'Apple needs another step in the account.apple.com website, then run setup again.',
        register_error: 'Sign-in worked but registering with iMessage failed. Try again in a minute.',
        session_error: 'Sign-in worked but the messaging session could not start. Try again in a minute.',
        needs_support: 'Apple needs attention on this account at account.apple.com. Then run setup again.'
      }
      check(result?.state === 'done', 'enroll_failed', states[result?.state] ?? 'Sign-in did not finish. Run setup again.')
      await live.connect(state)
      saveSession(state)
      const imported_contacts = contacts ? await live.syncContacts() : 0
      const imported = history ? await live.syncHistory() : {}
      return print({ ...live.status(), imported_contacts, ...imported, next: 'Use freebubbles service install to keep it running in the background, or freebubbles watch --follow.' })
    }
    await live.connect(state)
    saveSession(state)
    const imported_contacts = contacts ? await live.syncContacts() : 0
    const imported = history ? await live.syncHistory() : {}
    return print({ ...live.status(), imported_contacts, ...imported, next: 'Use watch --follow or serve to keep receiving messages.' })
  }
  const provider = openProvider(mode)
  const db = provider.db
  if (provider.engine && !['client-config', 'probe', 'grants', 'revoke'].includes(command)) {
    engine = provider.engine
    await provider.connect()
    if (command === 'serve' || (command === 'watch' && v.follow)) await engine.share(provider.handles)
  }
  if (command === 'handles') {
    expect(0)
    check(engine, 'unsupported_action', 'Run setup for OpenBubbles first.')
    return print(await engine.call('handles'))
  }
  const direct = command === 'send' && v.address !== undefined
  const tool = tools.find(t => t.command === (direct ? 'direct' : command))
  if (command === 'demo') {
    expect(0)
    check(!v.mode || v.mode === 'demo', 'usage', 'Run freebubbles demo without a mode.')
    const result = provider.messages({ chat: 'picnic', after: 0, limit: 2 })
    if (json) return print(result)
    console.log('picnic  /  simulated chat')
    for (const { sender, text } of result.messages) console.log(`  ${sender.padEnd(3)}  ${text}`)
    console.log('\nTry: freebubbles --mode demo search --query pears')
    return
  }
  if (tool) {
    const input = {}
    for (const key of fields) {
      if (key === 'follow' && command === 'watch') continue
      const name = key === 'member' ? 'members' : key.replace('-', '_')
      input[name] = ['limit', 'offset', 'before', 'after'].includes(key) ? Number(v[key]) : v[key]
    }
    expect(0, fields)
    if (command === 'watch' && v.follow && input.after === undefined) input.after = (await provider.status()).cursor
    if (tool.write) input.request_id ??= randomUUID()
    do {
      const change = v.follow && engine?.nextChange()
      let result = await invoke(provider, tool, input)
      if (command === 'send' && engine && result.state === 'pending' && !json && process.stdin.isTTY && process.stdout.isTTY) {
        const item = provider.proposal(result.id)
        await confirm(item)
        result = await provider.decide(item, true)
      }
      if (!v.follow || result.messages.length) print(result)
      if (!v.follow) return
      if (result.cursor !== null) input.after = result.cursor
      else await (change ?? sleep(1000))
    } while (true)
  }
  if (command === 'doctor') {
    expect(0, ['origin', 'port'])
    const { wsl2 } = await import('./maintenance.js')
    const { remoteStatus } = await import('./tunnel.js')
    const database = db.prepare('PRAGMA quick_check(1)').get().quick_check
    check(database === 'ok', 'database_check_failed', 'The local store failed SQLite quick_check. Preserve it and check your backups.')
    return print({ ...await provider.status(), node: process.version, platform: process.platform,
      arch: process.arch, wsl2, headless: !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY, database,
      remote: await remoteStatus(v.origin, v.port),
      next: mode === 'demo' ? 'Synthetic only. Try chats.' : mode === 'live' ? 'Try chats or watch --follow.' : 'Use import, import-db or chats.' })
  }
  const imports = new Map([
    ['import', importArchive], ['import-db', importMessagesDB],
    ['import-imsg', importImsg], ['import-contacts', importContacts]
  ])
  if (imports.has(command)) {
    expect(1)
    check(mode === 'offline', 'offline_required', 'Imports require offline mode.')
    return print(imports.get(command)(db, rest[0]))
  }
  if (['approve', 'deny', 'stage'].includes(command)) {
    expect(1)
    check(provider.writable, 'demo_required', 'Use demo or live mode for this command.')
    if (command === 'stage') {
      check(mode === 'demo', 'demo_required', 'Files are supported only in demo mode.')
      return print(provider.stage(rest[0]))
    }
    const item = provider.proposal(rest[0])
    check(item.state === 'pending', 'not_pending', 'Request expired or already reviewed.')
    await confirm({ ...item, decision: command })
    return print(await provider.decide(item, command === 'approve'))
  }
  if (command === 'grants' || command === 'revoke') {
    expect(command === 'grants' ? 0 : 1)
    const { listGrants, revokeGrant } = await import('./grants.js')
    const grants = listGrants(db)
    if (command === 'grants') return print({ grants })
    const grant = grants.find(g => g.id === rest[0])
    check(grant, 'unknown_grant', 'List active grants first.')
    await confirm({ ...grant, decision: 'revoke' })
    return print(revokeGrant(db, grant.id))
  }
  check(['serve', 'client-config', 'probe'].includes(command), 'usage', 'Run freebubbles --help.')
  expect(0, ['port', 'allow-write', ...(command === 'probe' ? ['modern'] :
    ['origin', 'callback', 'chatgpt', 'api-key', command === 'serve' ? 'json-only' : 'output'])])
  const { runNetwork } = await import('./server.js')
  await runNetwork(command, provider, v, print)
  if (command === 'serve') engine = undefined
}

main().catch(async error => {
  const problem = String(error.code).startsWith('ERR_PARSE_ARGS') ? { code: 'usage', message: 'Run freebubbles --help.' } :
    error.code === 'ERR_MODULE_NOT_FOUND' ? { code: 'missing_dependencies', message: 'Install the trusted lockfile with npm ci --ignore-scripts --no-audit --no-fund.' } :
    (await import('./tools.js')).failure(error)
  print({ error: problem })
  process.exitCode = 1
}).finally(() => engine?.close())

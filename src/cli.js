import { parseArgs } from 'node:util'
import { createInterface } from 'node:readline/promises'
import { once } from 'node:events'
import { setTimeout as sleep } from 'node:timers/promises'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { formatOutput, printable } from './output.js'

process.umask(0o077)
const strings = ['mode', 'port', 'origin', 'callback', 'output', 'chat', 'limit', 'offset',
  'query', 'before', 'after', 'request-id', 'target', 'text', 'title', 'digest', 'name', 'reaction', 'until', 'address', 'state', 'since',
  'reply-to', 'reply-part', 'emoji', 'part', 'kind', 'out', 'service']
const flags = ['json', 'follow', 'allow-write', 'modern', 'chatgpt', 'json-only', 'api-key', 'status',
  'history', 'no-history', 'contacts', 'no-contacts', 'hardware-only', 'auto', 'no-auto', 'scheduled', 'attachments', 'remove', 'stop', 'off']
const options = {
  ...Object.fromEntries(strings.map(k => [k, { type: 'string' }])),
  ...Object.fromEntries(flags.map(k => [k, { type: 'boolean' }])),
  help: { type: 'boolean', short: 'h' },
  version: { type: 'boolean', short: 'v' },
  member: { type: 'string', multiple: true },
  file: { type: 'string', multiple: true }
}
const args = process.argv.slice(2)
const json = args.slice(0, args.includes('--') ? args.indexOf('--') : undefined).includes('--json')
let mode = 'offline'
let currentCommand
let engine

function print(value) {
  const result = { mode, ...value }
  const line = json ? JSON.stringify(result) : process.stdout.isTTY && formatOutput(currentCommand, result)
  return process.stdout.write((line || printable(JSON.stringify(result, null, 2))) + '\n')
}

function parseNumberOption(raw) {
  return typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : Number.NaN
}

function versionInfo() {
  const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url)))
  const file = new URL('../.freebubbles-commit', import.meta.url)
  const commit = existsSync(file) ? readFileSync(file, 'utf8').trim() : ''
  return /^[a-f0-9]{40}$/.test(commit) ? { version, commit } : { version }
}

async function askLine(question) {
  const rl = createInterface({ input: process.stdin, output: process.stdout })
  try { return (await rl.question(question)).trim() } finally { rl.close() }
}

async function askHidden(question) {
  const { stdin, stdout } = process
  return new Promise(resolve => {
    const wasRaw = stdin.isRaw
    if (stdin.setRawMode) stdin.setRawMode(true)
    stdin.resume()
    stdout.write(question)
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

async function enroll(client, activation, state) {
  const { check } = await import('./data.js')
  const { keychainFields, safeReason } = await import('./engine.js')
  console.log('After sign-in, freebubbles joins this box to iCloud Keychain, as the OpenBubbles app does, so it can read Messages in iCloud.')
  const email = await askLine('Apple ID email: ')
  const password = await askHidden('Apple ID password (hidden): ')
  let result = await client.enroll(activation, email, password)
  while (result?.state === 'needs_code' || result?.state === 'needs_sms_code') {
    const source = result.state === 'needs_sms_code' ? 'SMS' : 'your Apple devices'
    result = await client.enrollCode(await askHidden(`6-digit code from ${source} (hidden): `))
  }
  const sms = 'Apple requires SMS verification. Check your trusted numbers and sign-in options at account.apple.com, then run freebubbles setup again.'
  const states = {
    invalid_code: 'That activation code was not accepted. Run freebubbles setup --hardware-only on a Mac.',
    auth_error: 'Apple did not accept that Apple ID and password. Run freebubbles setup again.',
    bad_code: 'That code was not accepted. Run freebubbles setup again to request a new one.',
    needs_sms: sms,
    needs_2fa: sms,
    needs_extra: 'Complete the required step at account.apple.com, then run freebubbles setup again.',
    register_error: 'Sign-in worked but registering with iMessage failed. Try again in a minute.',
    session_error: 'Sign-in worked but the messaging session could not start. Try again in a minute.',
    icloud_error: 'Could not connect to iCloud. Check your network and try freebubbles setup again.',
    engine_error: 'The messaging engine could not start. Check network access and run freebubbles setup again.',
    not_enrolling: 'The sign-in session ended. Run freebubbles setup again.',
    needs_support: 'Apple needs attention on this account at account.apple.com. Then run freebubbles setup again.'
  }
  check(result?.state === 'done', 'enroll_failed', states[result?.state] ?? 'Sign-in did not finish. Run freebubbles setup again.')
  const reason = safeReason(result.keychain_reason)
  const keychain = {
    joined: `This box joined iCloud Keychain. Its new device passcode is in ${join(state, 'keychain-passcode')} (owner-only). Keep it private, like any device passcode.`,
    needs_unlock: `This box could not join iCloud Keychain by itself${reason ? ` (reason: ${reason})` : ''}. To read Messages in iCloud, the owner runs freebubbles history unlock in a private terminal (an agent cannot type the device passcode), then freebubbles history import.`,
    unavailable: 'This Apple Account has no iCloud Keychain, so Messages in iCloud stays locked. Sending and receiving still work.'
  }
  if (keychain[result.keychain]) console.log(keychain[result.keychain])
  return result.keychain && keychainFields({ available: result.keychain !== 'unavailable', joined: result.keychain === 'joined',
    reason, via: result.keychain_via })
}

async function unlockHistory(engine, state) {
  const { check } = await import('./data.js')
  const { problem } = await import('./engine.js')
  check(process.stdin.isTTY && process.stdout.isTTY && !json, 'owner_required',
    'Run freebubbles history unlock yourself in a private interactive terminal, without --json. It asks for a device passcode.')
  const status = await engine.call('keychain-status')
  if (!status?.available) throw problem('keychain_unavailable')
  const next = 'Run freebubbles history import to download Messages in iCloud.'
  if (status.joined) return { unlocked: true, next }
  const { devices } = await engine.call('clique-bottles')
  if (!devices?.length) throw problem('no_trusted_devices')
  const label = value => printable(String(value ?? '').replace(/\s+/g, ' ').trim())
  console.log('Trusted devices on this Apple Account:')
  devices.forEach((device, i) => console.log(`  ${i + 1}. ${label(device.name)} (${label(device.model)})`))
  const choice = devices.length === 1 ? 1 : Number(await askLine(`Device number [1-${devices.length}]: `))
  const device = devices[choice - 1]
  if (!device) throw problem('unknown_device')
  const passcode = await askHidden(`Passcode for ${label(device.name)} (hidden): `)
  check(passcode, 'cancelled', 'Nothing changed.')
  check(!device.digits || (passcode.length === device.digits && /^\d+$/.test(passcode)), 'invalid_passcode',
    `Enter the ${device.digits}-digit passcode of ${label(device.name)}. Nothing was sent.`)
  await engine.call('clique-join', { index: device.index, device: device.name, passcode })
  return { unlocked: true, passcode_file: join(state, 'keychain-passcode'), next }
}

function help() {
  console.log(`freebubbles [--mode offline|demo|live] [--json] COMMAND
  --version              Print the installed version and commit when available
  demo                   Try a fictional chat without a Mac or account
  doctor [--origin HTTPS_ORIGIN --port 7332] | status | handles
  setup [--state PATH] [--contacts | --no-contacts] [--history | --no-history]
                         Sign in on Linux x64 or ARM64 after the one-time Mac step
  setup --hardware-only  Run privately on a Mac to print its activation code
  history unlock         Owner only: trust this box in iCloud Keychain with one device passcode
  history import [--attachments] [--since DATE]   Download Messages in iCloud; resumes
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
  message --chat ID --target MESSAGE
  search --query TEXT [--chat ID]                  [--before N] [--limit N]
  watch --after N [--chat ID] [--limit N]
  watch --follow [--after N] [--chat ID] [--limit N]
  events [--after N] [--chat ID] [--kind KIND] [--limit N]   Live only. Typing is hidden unless --kind typing
  serve [--port 7331] [--allow-write]               Loopback only by default
  --mode live serve --origin HTTPS_ORIGIN [--port 7332] [--chatgpt | --callback URL] [--api-key] [--allow-write]
  tunnel [--port 7332]                              Print proxy commands only. Never starts a tunnel.
  --mode demo serve --json-only --origin HTTPS_ORIGIN --chatgpt   Read-only, no SSE
  client-config [--port 7331] [--allow-write] [--output NEW_FILE] [--origin HTTPS_ORIGIN [--api-key | --chatgpt | --callback URL]]
  probe [--port 7331] [--allow-write] [--modern]    Local MCP discovery and status
  grants | revoke ID                                Owner access management
  on-message [-- COMMAND ARGS | --off]              Run COMMAND for new messages, with JSON on stdin. The service runs it

Demo simulates. Live sends only after owner approval. Use --request-id ID for retries.
  group --title TEXT --member HANDLE --member HANDLE   Demo only
  chat --chat ID                                    Live only
  direct --address HANDLE --text TEXT                 Live only
  send --chat ID --text TEXT                          [--service imessage|sms]
  send --address HANDLE --text TEXT                   [--service imessage|sms] Live only
  send --member HANDLE --member HANDLE --text TEXT    [--title NAME] [--service imessage|sms] Live only
  reply --chat ID --target MESSAGE --text TEXT [--reply-part PART]
  tapback --chat ID --target MESSAGE --reaction love|like|dislike|laugh|emphasize|question [--remove] [--part N]
  tapback --chat ID --target MESSAGE --reaction emoji --emoji EMOJI [--remove] [--part N]
  read --chat ID [--target MESSAGE]                   Live only. Defaults to the latest received message
  typing --chat ID [--stop]                           Live only
  send ... --reply-to MESSAGE [--reply-part PART]     Reply, with --chat only
  send ... --file PATH [--file PATH]                  Stage and send files, up to 10. --text is then optional
  download --chat ID --target MESSAGE --part N --out PATH   Save an attachment, live only, up to 100 MiB
Demo only:
  file --chat ID --digest SHA256 --name NAME
Demo and live:
  stage PATH             Stage a file for send, up to 4 MiB in demo and 25 MiB in live
  request --request-id ID | approve ID | deny ID
After setup, live is the default. Use --mode offline for archives.
Live sends texts, files and replies to one person or a group, and tapbacks, read receipts and typing one-to-one. SMS relays plain text through your paired iPhone and has no group names. Remote MCP requires an HTTPS proxy. Windows requires Ubuntu on WSL2.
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
  currentCommand = command
  if (v.version || command === 'version') {
    const info = versionInfo()
    return console.log(json ? JSON.stringify(info) : ['freebubbles', info.version, info.commit].filter(Boolean).join(' '))
  }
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
    if (v['hardware-only']) {
      expect(0, ['hardware-only'])
      check(process.platform === 'darwin', 'unsupported_platform', 'Run setup --hardware-only on a Mac once to get your activation code.')
      const { readMacHardware } = await import('./mac-hardware.mjs')
      let code
      try { code = readMacHardware() } catch {}
      check(typeof code === 'string' && /^[A-Za-z0-9+/=_-]+$/.test(code) &&
        Buffer.from(code, 'base64').subarray(0, 4).toString('ascii') === 'OABS',
      'hardware_failed', 'Could not read this Mac hardware. Use a real Mac, not a VM. If Python 3 is missing, run xcode-select --install and try again.')
      return json ? print({ code }) : console.log(code)
    }
    const path = v.state ?? sessionPath()
    const signedIn = existsSync(join(path, 'account.plist'))
    const macStep = 'In a private terminal on the Mac, run freebubbles setup --hardware-only.'
    if (process.platform === 'darwin' && !signedIn) {
      return print({ next: macStep + ' Then run freebubbles setup on Linux.' })
    }
    const interactive = process.stdin.isTTY && !json
    check(signedIn || interactive, 'usage', 'Run freebubbles setup in a terminal to answer the sign-in questions.')
    let activation
    let contacts = v.contacts
    let history = v.history
    if (interactive) {
      if (!signedIn) {
        console.log('\nInstall freebubbles on the Mac first: https://github.com/whyyagswhy/freebubbles#start-on-mac')
        console.log(macStep + ' Copy the code privately and paste it here.\n')
      }
      const rl = createInterface({ input: process.stdin, output: process.stdout })
      try {
        if (!signedIn) {
          activation = (await rl.question('Paste the activation code from your Mac: ')).trim()
          check(activation, 'usage', macStep)
        }
        const yes = async prompt => /^(y|yes)$/i.test((await rl.question(prompt)).trim())
        if (!contacts && !v['no-contacts']) contacts = await yes('Import names and addresses from iCloud Contacts? [y/N] ')
        if (!history && !v['no-history']) history = await yes('Import your Messages in iCloud history (iMessage and SMS)? [y/N] ')
      } finally { rl.close() }
    }
    if (!signedIn) mkdirSync(path, { recursive: true, mode: 0o700 })
    const state = await install(path, { allowEmpty: !signedIn })
    const live = new OpenBubbles()
    engine = live.engine
    let keychain
    await live.connect(state, signedIn ? undefined : async client => { keychain = await enroll(client, activation, state) })
    saveSession(state)
    const imported_contacts = contacts ? await live.syncContacts() : 0
    const locked = history && keychain !== undefined && keychain.keychain !== 'joined'
    const imported = history && !locked ? await live.syncHistory() : {}
    return print({ ...live.status(), ...await live.keychain(), ...keychain, imported_contacts, ...imported,
      next: locked ? 'History stays locked until you run freebubbles history unlock, then freebubbles history import.'
        : 'Use freebubbles service install to keep receiving messages, or freebubbles watch --follow.' })
  }
  const provider = openProvider(mode)
  const db = provider.db
  engine = provider.engine
  async function connect() {
    if (!engine) return
    await provider.connect()
    if (v.follow || command === 'serve') await engine.share(provider.handles)
    if ((v.follow || command === 'serve') && engine.child) {
      const { runOnMessage } = await import('./on-message.js')
      runOnMessage(provider).catch(() => {})
    }
  }
  if (command === 'on-message') {
    expect(rest.length, rest.length ? [] : ['off'])
    check(engine, 'unsupported_action', 'Run freebubbles setup first. The service runs this command for live messages.')
    const { clearOnMessage, setOnMessage, showOnMessage } = await import('./on-message.js')
    if (v.off) return print(clearOnMessage(db))
    if (!rest.length) return print(showOnMessage(db))
    check(process.stdin.isTTY && process.stdout.isTTY, 'owner_required', 'Only the owner can set this command, in an interactive terminal.')
    return print(setOnMessage(db, rest))
  }
  if (command === 'handles') {
    expect(0)
    check(engine, 'unsupported_action', 'Run setup for OpenBubbles first.')
    await connect()
    return print(await engine.call('handles'))
  }
  if (command === 'history' && rest.length) {
    currentCommand = `history ${rest[0]}`
    expect(1, rest[0] === 'import' ? ['attachments', 'since'] : [])
    check(['unlock', 'import'].includes(rest[0]), 'usage', 'Use history unlock or history import.')
    check(engine, 'unsupported_action', 'Run freebubbles setup first. History unlock and import need a live session.')
    const since = v.since === undefined ? undefined : new Date(v.since)
    check(since === undefined || !Number.isNaN(since.getTime()), 'usage', 'Use --since with a date such as 2024-01-31.')
    await connect()
    if (rest[0] === 'unlock') return print(await unlockHistory(engine, sessionPath()))
    const imported = await provider.syncHistory({ since: since?.toISOString(), attachments: Boolean(v.attachments) })
    return print({ ...provider.status(), ...imported })
  }
  const direct = command === 'send' && v.address !== undefined
  const group = command === 'send' && v.member !== undefined
  const tool = tools.find(t => t.command === (direct ? 'direct' : group ? 'groupsend' : command))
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
      if (key === 'file') continue
      const name = key === 'member' ? 'members' : key.replace('-', '_')
      input[name] = ['limit', 'offset', 'before', 'after', 'part'].includes(key) ? parseNumberOption(v[key]) : v[key]
    }
    expect(0, fields)
    if (v.file) {
      check(['send', 'direct', 'groupsend'].includes(tool.command) && provider.writable, 'usage', '--file works only with send in demo or live mode.')
      input.files = v.file.map(path => { const { name, digest } = provider.stage(path); return { name, digest } })
    }
    const tail = command === 'watch' && v.follow && input.after === undefined
    if (tail) input.after = 0
    if (tool.write) input.request_id ??= randomUUID()
    if (engine && (command === 'status' || tool.write || tool.saves || v.follow)) {
      check(!tool.mode || tool.mode === mode, 'unsupported_action', `Use ${tool.mode} mode for this command.`)
      tool.schema.parse(input)
      await connect()
    }
    if (tail) input.after = db.prepare('SELECT coalesce(max(seq),0) cursor FROM messages').get().cursor
    if (v.follow) {
      process.stdout.on('error', error => {
        if (error.code !== 'EPIPE') throw error
        engine?.close()
        process.exit(0)
      })
      if (!json && process.stdout.isTTY) console.error('Watching for messages. Press Ctrl+C to stop.')
    }
    do {
      const change = v.follow && engine?.nextChange()
      let result = await invoke(provider, tool, input, true)
      if (tool.write && engine && result.state === 'pending' && !json && process.stdin.isTTY && process.stdout.isTTY) {
        const item = provider.proposal(result.id)
        await confirm(item)
        result = await provider.decide(item, true)
      }
      if (!v.follow) return print(result)
      if (result.messages.length && !print(result)) await once(process.stdout, 'drain')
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
    const remote = await remoteStatus(v.origin, v.port)
    await connect()
    return print({ ...versionInfo(), ...provider.status(), ...await provider.keychain?.(), node: process.version, platform: process.platform,
      arch: process.arch, wsl2, headless: !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY, database, remote,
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
      return print(provider.stage(rest[0]))
    }
    const item = provider.proposal(rest[0])
    check(item.state === 'pending', 'not_pending', 'Request expired or already reviewed.')
    await confirm({ ...item, decision: command })
    if (command === 'approve') await connect()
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
  await runNetwork(command, provider, v, print, connect)
}

main().catch(async error => {
  const problem = String(error.code).startsWith('ERR_PARSE_ARGS') ? { code: 'usage', message: 'Run freebubbles --help.' } :
    error.code === 'ERR_MODULE_NOT_FOUND' ? { code: 'missing_dependencies', message: 'Install the trusted lockfile with npm ci --ignore-scripts --no-audit --no-fund.' } :
    (await import('./tools.js')).failure(error)
  print({ error: problem })
  process.exitCode = 1
}).finally(() => engine?.close())

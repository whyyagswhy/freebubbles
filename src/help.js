const overview = `freebubbles COMMAND [--json]   iMessage for agents. CHAT and TO: chat ID, phone, email or name.

  status                             Connected? What to do next
  chats [QUERY] [--unread]           Recent chats
  read CHAT [--since 2d]             Messages in a chat
  search TEXT [--chat CHAT] [--from WHO] [--since DATE] [--until DATE]
  contacts NAME                      Find a person
  message ID                         One message in full
  wait [--chat CHAT] [--after N] [--timeout 30 | --follow]   Wait for new messages
  send TO TEXT [--reply-to ID] [--file PATH] [--sms]   "Ann, Bo" is a group
  react ID love|like|dislike|laugh|emphasize|question|EMOJI [--remove]
  mark-read CHAT | typing CHAT [--stop]
  download ID [--out PATH]           Save a file from a message
  request ID                         Was a send approved, did it go out

Owner: setup, mac-code, access read|ask|send, approve ID, deny ID, history unlock|import
Agents: connect [CLIENT], mcp, on-message -- COMMAND
Machine: remote on|pair|key|status|off, service install|status|uninstall, doctor, update, demo
More: freebubbles help COMMAND, help remote, help archive`

const decide = 'approve ID | deny ID     Owner only. Decide on a send within 5 minutes, in a terminal'

const topics = {
  access: `access                 Show who can send
access read            Agents on this machine can read only
access ask             You approve each send in a terminal (default)
access send            Agents on this machine send at once
Remote connections have their own setting.
Run it yourself in a terminal.`,
  mcp: `mcp                    MCP server over stdio, for an agent on this machine
No port and no token. Register the command "freebubbles mcp" in your agent, or run freebubbles connect.`,
  history: `history unlock         Owner only. Trust this machine with one device passcode
history import [--attachments] [--since DATE]     Download Messages in iCloud. Run again to resume
history skip           The owner does not want old messages. unlock or import turns this off`,
  service: `service install | status | uninstall     Keep receiving in the background (Linux systemd)`,
  update: `update [--auto | --no-auto]     Update now, or turn the daily update on or off`,
  setup: `setup [--access send|ask|read] [--state PATH] [--contacts | --no-contacts] [--history | --no-history]
Owner only. Sign in on Linux in a private terminal. Run again after a failed step.
setup --json           For agents. Asks nothing, fetches the engine and says what the owner must do`,
  'mac-code': `mac-code               Run once on a Mac to print its activation code
curl -fsSL https://raw.githubusercontent.com/whyyagswhy/freebubbles/main/install.sh | bash -s -- mac-code
With Node.js on the Mac: npx -y freebubbles mac-code`,
  connect: `connect [claude|codex|cursor|hermes|openclaw ...] [--print]
Add freebubbles and its skill to your agent. With no name it finds the installed ones. --print writes nothing`,
  approve: decide,
  deny: decide,
  remote: `Use freebubbles from Claude, Claude Duet, ChatGPT or an app on another machine.
remote on [--via tailscale|cloudflare|HTTPS_ADDRESS] [--port 7332] [--foreground]
    Get a free public address and print the clicks. Default: Tailscale Funnel.
    cloudflare is a trial without an account. The address changes each time.
remote on --via cloudflare --host imessage.example.com
    Use your own domain on Cloudflare. Makes a tunnel only for this name.
remote pair            A code for the page that Claude or ChatGPT opens. Works once, 10 minutes
remote key [NAME] [--access read|ask|send] [--rotate | --off]
    Owner only. An API key for apps that send a header. Give each app its own
remote status | off
grants | revoke ID     See or end connections. Each has its own access: read, ask or send
Local HTTP with a token: serve, client-config [--output NEW_FILE], probe [--modern]
    Each takes [--port 7331] [--allow-write]`,
  archive: `Archives: read a copy of old messages without an account. Add --mode offline after setup.
import PATH              freebubbles JSON
import-db PATH           A copy of the Mac chat.db
import-imsg PATH         imsg history --json
import-contacts PATH     JSON contacts
Then use chats, read, search, contacts and message.`
}

const flag = name => ({ files: 'file' })[name] ?? name.replace('_', '-')
const option = (name, { type }) => {
  return type === 'boolean' ? `[--${flag(name)}]` : `[--${flag(name)} ${type === 'integer' ? 'N' : name === 'files' ? 'PATH' : 'VALUE'}]`
}

export async function usage(tool) {
  const { z } = await import('zod')
  const { properties, required = [] } = z.toJSONSchema(tool.schema, { io: 'input' })
  const args = tool.args ?? []
  const positional = args.map(name => required.includes(name) ? name.toUpperCase() : `[${name.toUpperCase()}]`)
  const options = Object.entries(properties).filter(([name]) => !args.includes(name))
  const follow = tool.command === 'wait' ? ['[--follow]'] : []
  return { line: ['freebubbles', tool.command, ...positional, ...options.map(([name, field]) => option(name, field)), ...follow].join(' '),
    notes: Object.entries(properties).filter(([, field]) => field.description)
      .map(([name, field]) => `  ${flag(name).padEnd(12)} ${field.description}`) }
}

export async function help(name) {
  if (Object.hasOwn(topics, name ?? '')) return topics[name]
  if (!name) return overview
  const { tools } = await import('./tools.js')
  const tool = tools.find(t => t.command === name)
  if (!tool) return overview
  const { line, notes } = await usage(tool)
  if (name === 'wait') notes.push('  follow       Keep receiving and print each message, instead of waiting once')
  return [line, tool.description, ...(notes.length ? ['', ...notes] : [])].join('\n')
}

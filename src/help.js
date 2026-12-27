const overview = `freebubbles COMMAND [--json]   iMessage for agents. CHAT and TO: chat ID, phone, email or name.

  status                             Connected? What to do next
  chats [QUERY] [--unread]           Recent chats, or all unread messages
  read CHAT [--since 2d | --around ID]   Messages in a chat, or near one message
  search [TEXT] [--has photo|file] [--chat CHAT] [--from WHO] [--since DATE] [--until DATE]
  contacts NAME                      Find a person
  message ID                         One message in full, with the replies to it
  wait [--chat CHAT] [--after N] [--timeout 30 | --follow]   Wait for new messages
  send TO TEXT [--reply-to ID [--reply-part N]] [--file PATH] [--sms]   "Ann, Bo" is a group
  react ID love|like|dislike|laugh|emphasize|question|EMOJI [--part N] [--remove]
  mark-read CHAT | typing CHAT [--stop]
  download ID [--out PATH]           Save a file from a message, to a file name or folder
  request ID                         Did a send go out, was it delivered or read
  send TO --file PATH --remote ADDRESS   Send a file from another machine. See help remote

Owner, in a terminal:
  setup                              Connect to iMessage. Run it again to continue or repair
  approve                            Decide on sends that wait for you
  access read|ask|send               What agents on this machine may do
  remote on|status|off               Claude, ChatGPT and other machines. See help remote
  on-message -- COMMAND              Run a command when a message arrives
  contacts --auto | --no-auto        Refresh names from iCloud Contacts every day, or stop

connect [CLIENT], update, demo. More: freebubbles help COMMAND, help archive`

const decide = 'approve [ID]           Owner only, in a terminal. Asks about each send that waits. y sends, n refuses. A send waits 5 minutes'

const topics = {
  access: `access                 Show who can send
access read            Agents on this machine can read only
access ask             You approve each send in a terminal (default)
access send            Agents on this machine send at once
Remote connections have their own setting.
Run it yourself in a terminal.`,
  mcp: `mcp                    MCP server over stdio, for an agent on this machine
No port and no token. Register the command "freebubbles mcp" in your agent, or run freebubbles connect.`,
  history: `Old messages import by themselves after setup.
history import [--since DATE] [--attachments]     Import now, or import again with files. Run again to resume
history unlock         Owner only. Open old messages with one device passcode. setup asks for it too`,
  service: `service install | status | uninstall     Background service (Linux systemd). setup installs it`,
  doctor: `doctor                 Status, versions and a check of the local store, for a bug report`,
  demo: `freebubbles --mode demo COMMAND   Practise any command on a made-up chat, without an account
freebubbles demo                  Show that chat`,
  'on-message': `on-message -- COMMAND ARGS     Owner only. The background service runs COMMAND with new messages as JSON on stdin
                       After a failure or restart it can get the same messages again, so read the chat before you answer
                       A message gets three tries. After that it counts as missed
on-message             Show the command, its last error and how many messages it missed
on-message --missed    Show the missed messages
on-message --done N    Take them off the list, up to the cursor that --missed returned
on-message --off       Remove the command`,
  update: `update [--auto | --no-auto]     Update now, or turn the daily update on or off`,
  setup: `setup                  Owner, in a terminal. Signs in, starts the background service and adds your agent
Run it again at any time. It continues or repairs.
setup --json           For agents. Asks nothing, does what it can and says what the owner must do`,
  'mac-code': `mac-code               Run once on a Mac. Prints and copies its activation code
curl -fsSL https://raw.githubusercontent.com/whyyagswhy/freebubbles/main/install.sh | bash -s -- mac-code
With Node.js on the Mac: npx -y freebubbles mac-code`,
  connect: `connect [claude|codex|cursor|hermes|openclaw ...] [--print]
setup does this too. Adds freebubbles and its skill to your agent. With no name it finds the installed ones. --print writes nothing`,
  approve: decide,
  deny: decide,
  remote: `Use freebubbles from Claude, Claude Duet, ChatGPT or an app on another machine.
remote on              Get a free public address, a pairing code and the clicks. Run it again for a new code
                       Needs Tailscale, or:
  --via cloudflare       Try it without an account. The address changes each time
  --host NAME            Your own domain on Cloudflare, such as imessage.example.com
  --via HTTPS_ADDRESS    An address you already forward to port 7332
  --port N, --foreground
remote status          Does it work, and which apps and keys have access
remote approve NUMBER  Owner only. Allow an app that freebubbles does not know. Its sign-in page shows the number
remote key [NAME] [--access read|ask|send] [--expires 30d]
                       Owner only. An API key for an app that sends a header
remote pause NAME | resume NAME | remove NAME     For an app or a key
remote off             Close it. The address, apps and keys are kept for the next remote on

On another machine, without any setup there:
send TO [TEXT] --file PATH --remote ADDRESS
                       Send one file of that machine, up to 25 MiB. FREEBUBBLES_KEY holds the key from remote key`,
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
  const extra = { wait: ['[--follow]'], send: ['[--remote ADDRESS]'] }[tool.command] ?? []
  return { line: ['freebubbles', tool.command, ...positional, ...options.map(([name, field]) => option(name, field)), ...extra].join(' '),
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
  if (name === 'contacts') notes.push('  auto         Owner only, in a terminal, without QUERY. Read your iCloud Contacts now, and then about once a day', '  no-auto      Stop that. The names on this machine stay')
  if (name === 'send') notes.push('  remote       Address of the freebubbles on another machine, to send one file of this machine from there. FREEBUBBLES_KEY holds the key. See help remote')
  return [line, tool.description, ...(notes.length ? ['', ...notes] : [])].join('\n')
}

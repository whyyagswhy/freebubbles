export function printable(line) {
  return String(line).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069\ufeff]/g,
    ch => '\\u' + ch.charCodeAt(0).toString(16).padStart(4, '0'))
}

function clean(value) {
  return printable(String(value ?? '').replace(/[\r\n\t]+/g, ' '))
}

const label = (name, id) => !id || name === id ? clean(name ?? id) : `${clean(name).trim()}  (${clean(id)})`

const onPart = part => part === undefined ? '' : ` (part ${part})`

function formatContent(m) {
  const parts = []
  if (m.text) parts.push(clean(m.text))
  if (m.reacted) parts.push(`[${clean(m.reacted)} on ${clean(m.to)}]`)
  if (m.unreacted) parts.push(`[removed ${clean(m.unreacted)} on ${clean(m.to)}]`)
  const about = m.quote && `${clean(m.quote.from)}: ${clean(m.quote.text ?? '')}${onPart(m.quote.part)}`
  if (about) parts.push(m.reply_to ? `[reply to ${about}]` : `[${about}]`)
  else if (m.reply_to) parts.push(`[reply to ${clean(m.reply_to)}]`)
  if (m.quote_missing) parts.push('[that message is not stored here]')
  if (m.files) parts.push(`[files: ${m.files.map(file => clean(file.name)).join(', ')}]`)
  if (m.voice) parts.push('[voice message]')
  if (m.edited) parts.push('[edited]')
  if (m.unsent) parts.push('[unsent]')
  if (m.failed) parts.push('[failed]')
  if (m.delivered) parts.push(`[delivered ${clean(m.delivered)}]`)
  if (m.read) parts.push(`[read ${clean(m.read)}]`)
  if (m.my_reaction) parts.push(`[you reacted: ${clean(m.my_reaction)}]`)
  if (m.truncated) parts.push(`[cut, all of it: message ${clean(m.id)}]`)
  return parts.join(' ') || '[no text]'
}

function formatMessage(m) {
  const chat = m.chat ? ` [${label(m.chat_name, m.chat)}]` : ''
  return `${clean(m.id)}  ${clean(m.time ?? '')}${chat}  ${clean(m.from)}: ${formatContent(m)}`
}

function formatChat({ chat, name, unread, last, messages, left_out, older }) {
  const rows = messages ? messages.map(([time, from, text, details]) => ({ ...details, time, from, text })) : last ? [last] : []
  return [`${label(name, chat)}${unread ? `  ${unread} unread` : ''}`,
    ...(left_out ? [`    ${left_out} older: read this chat with --before ${older}`] : []),
    ...rows.map(row => `    ${clean(row.time ?? '')}  ${clean(row.from)}: ${formatContent(row)}${row.truncated ? '' : `  (${clean(row.id)})`}`)].join('\n')
}

const formatProblem = ({ problem, problem_since }) => problem ? [`Problem: ${clean(problem)}${problem_since ? ` Since ${clean(problem_since)}.` : ''}`] : []

const formatCatchUp = ({ catch_up, last_catch_up, catch_up_failing_since, catch_up_next }) => catch_up ? [
  `Catch-up: ${clean(catch_up)}${catch_up_failing_since ? ` since ${clean(catch_up_failing_since)}` : ''}${last_catch_up ? `, last one that worked: ${clean(last_catch_up)}` : ''}`,
  ...(catch_up_next ? [clean(catch_up_next)] : [])] : []

const formatOutages = ({ outages = [], older_outages, outages_next }) => [
  ...outages.flatMap(({ since, until, recovery, messages, chats = [], more_chats }) => [
    `Outage ${clean(since)} to ${clean(until)}: ${messages ? `${messages} ${messages === 1 ? 'message' : 'messages'} in ${chats.length + (more_chats ?? 0)} ${chats.length + (more_chats ?? 0) === 1 ? 'chat' : 'chats'} came back` : clean(recovery)}`,
    ...chats.map(({ chat, name, messages, last }) => `    ${label(name, chat)}  ${messages}, last: ${formatMessage(last)}`),
    ...(more_chats ? [`    ${more_chats} more chats`] : [])]),
  ...(older_outages ? [`${older_outages} older outages`] : []), ...(outages_next ? [clean(outages_next)] : [])]

function formatStatus(command, result) {
  const lines = [
    `${result.mode}${result.problem ? ' (not working)' : result.connected ? ' (connected)' : ''}${result.access ? `  Access: ${result.access}` : ''}`,
    `Chats: ${result.chats}  Contacts: ${result.contacts}  Messages: ${result.messages}  Cursor: ${result.cursor}`
  ]
  lines.push(...formatProblem(result))
  if (command === 'status' && result.mode === 'live') lines.push(`Last live message: ${clean(result.last_received ?? 'none yet')}`)
  if (result.remote) lines.push(`Remote: ${result.remote.url}${result.remote.reachable ? '' : `  ${clean(result.remote.problem)}`}`)
  if (result.skipped_events) lines.push(`Messages not saved: ${result.skipped_events}`)
  if (result.missed) lines.push(`Missed: ${result.missed}. ${clean(result.missed_next)}`)
  if (result.handles) lines.push(`Addresses: ${result.handles.map(clean).join(', ')}`)
  lines.push(...formatHistory(result), ...formatCatchUp(result), ...formatContactRefresh(result), ...formatSms(result))
  if (command === 'doctor') {
    lines.push(`Database: ${result.database}  Version: ${result.version}  Node: ${result.node}`,
      `System: ${result.platform} ${result.arch}${result.wsl2 ? ' (WSL2)' : ''}`)
  }
  lines.push(...formatLeft(result))
  return lines.join('\n')
}

function formatHistory({ keychain, keychain_reason, history, history_next, unplaced_items, unplaced_chats }) {
  const unplaced = unplaced_items ? [`Not placed: ${unplaced_items} old messages, reactions and events. iCloud does not say which group they are from. You can read and search them in ${unplaced_chats} ${unplaced_chats === 1 ? 'chat' : 'chats'} marked "old messages, members unknown".`] : []
  if (!history) return unplaced
  const reason = keychain_reason ? `, reason: ${clean(keychain_reason)}` : ''
  return [`Old messages: ${clean(history)}${keychain && keychain !== 'joined' ? ` (iCloud Keychain ${clean(keychain)}${reason})` : ''}`,
    ...(history_next ? [clean(history_next)] : []), ...unplaced]
}

function formatLeft({ tell_owner, next }) {
  return [...(next ? [`Next: ${next}`] : []), ...(tell_owner ? ['', 'tell_owner:', ...tell_owner.split('\n').map(line => line && `  ${line}`)] : [])]
}

const formatContactRefresh = ({ contact_refresh, last_contact_refresh }) => contact_refresh ? [`Contact refresh: ${clean(contact_refresh)}, last one that worked: ${clean(last_contact_refresh ?? 'none yet')}`] : []

const formatSms = ({ sms, sms_next }) => sms ? [`SMS: ${clean(sms)}${sms_next ? `. ${clean(sms_next)}` : ''}`] : []

function formatSetup(result) {
  const { connected, tools, problem, access, contact_import } = result
  if (!connected) return [...(tools ? [tools, ''] : []), ...formatLeft(result)]
  return [
    '', `Connected to iMessage as ${result.handles.map(handle => clean(handle.replace(/^(tel:|mailto:)/, ''))).join(', ')}.`,
    `Send access: ${access}. Change it with: freebubbles access read|ask|send`,
    ...(contact_import ? [`Contact import: ${clean(contact_import.message)}`] : []),
    ...formatHistory(result), ...(problem ? [clean(problem)] : []), tools, ...formatLeft(result)
  ]
}

function formatClient(c) {
  const lines = [`${c.client}: ${clean(c.config)}`]
  if (c.snippet) lines.push('', printable(c.snippet.trimEnd()), '')
  if (c.command) lines.push(`  Or run: ${clean(c.command)}`)
  if (c.skill) lines.push(`  Skill: ${clean(c.skill)}${c.skill_source ? ` (copy of ${clean(c.skill_source)})` : ''}`)
  if (c.next) lines.push(`  ${clean(c.next)}`)
  return lines.join('\n')
}

const day = time => time.slice(0, 10)

function formatConnection({ name, type, access, state, expires, last_used, only_at }) {
  const until = !expires ? '' : state === 'expired' ? ` on ${day(expires)}` : type === 'app' ? `, ends if unused until ${day(expires)}` : `, expires ${day(expires)}`
  return `  ${clean(name)}  (${type}, may ${access})  ${state}${until}, ${last_used ? `last used ${day(last_used)}` : 'never used'}${only_at ? `, only at ${clean(only_at)}` : ''}`
}

function formatRemote(result) {
  const { remote, url, reachable, problem, warning, code, allows, key, name, access, state, expires, claude, chatgpt, cloudflare, connections, next } = result
  const lines = []
  if (remote) lines.push(remote === 'on' ? `Remote is on${reachable ? ' and answers from the internet' : ''}.` : 'Remote is off.')
  if (key) lines.push(`Key: ${key}`, `Name: ${name}`, `May: ${access}`, ...(expires ? [`Expires: ${day(expires)}`] : []))
  else if (state) lines.push(`${clean(name)}: ${state}`)
  if (url) lines.push(`Address: ${url}`)
  if (problem ?? result.this_network) lines.push(clean(problem ?? result.this_network))
  if (code) lines.push(`Pairing code: ${code}  (one app, 10 minutes${allows === 'send' ? '' : `, may allow at most: ${allows}`})`)
  if (warning) lines.push(clean(warning))
  if (claude) lines.push('', `Claude: ${claude}`, '', `ChatGPT: ${chatgpt}`, '', ...(cloudflare ? [clean(cloudflare)] : []),
    'The page that opens asks for the pairing code. For the next app, run freebubbles remote on again.')
  if (connections) lines.push(...connections.map(formatConnection))
  if (next) lines.push(clean(next))
  return lines.join('\n')
}

export const inDemo = text => text.replaceAll('freebubbles remote', 'freebubbles --mode demo remote')

export function formatOutput(command, result) {
  if (result.error) {
    const { code, message, reason, candidates = [], request_id } = result.error
    return [`${clean(code)}: ${clean(message)}${reason ? ` (reason: ${clean(reason)})` : ''}`,
      ...candidates.map(c => c.part === undefined ? `  ${label(c.name, c.chat ?? c.handle)}${c.last ? `  ${clean(c.last)}` : ''}`
        : `  part ${c.part}  ${clean(c.name ?? c.text ?? c.mime ?? 'file')}${c.my_reaction ? ` [you reacted: ${clean(c.my_reaction)}]` : ''}`),
      ...(result.problem_since ? [`Since ${clean(result.problem_since)}.`] : []), ...formatCatchUp(result),
      ...(request_id ? [`request_id: ${clean(request_id)}`] : []), ...formatLeft(result)].join('\n')
  }
  switch (command) {
    case 'setup':
      return formatSetup(result).join('\n')
    case 'chats':
      return [...(result.chats.length ? result.chats.map(formatChat) : ['No chats.']), ...(result.next_offset ? [`More: --offset ${result.next_offset}`] : result.older ? [`More: --before ${result.older}`] : []),
        ...formatOutages(result), ...formatProblem(result), ...formatCatchUp(result)].join('\n')
    case 'doctor':
    case 'status':
      return formatStatus(command, result)
    case 'connect':
      return result.clients.map(formatClient).join('\n')
    case 'contacts':
      if (!result.contacts) return [clean(result.message), ...formatLeft(result)].join('\n')
      return result.contacts.map(c => `${clean(c.name)}  ${clean(c.handle)}`).join('\n') || 'No contacts.'
    case 'message':
      return result.id && [formatMessage(result),
        ...(result.reactions ?? []).map(r => `  ${clean(r.reaction)} from ${clean(r.from)}${onPart(r.part)}`),
        ...(result.edits ?? []).map(e => `  before the edit at ${clean(e.time)}: ${clean(e.was)}`),
        ...(result.older_replies ? [`  older replies: --before ${result.older_replies}`] : []),
        ...(result.replies ?? []).map(r => `  reply${onPart(r.to_part)}: ${formatMessage(r)}`)].join('\n')
    case 'read':
    case 'search':
    case 'wait': {
      const cursor = result.cursor !== undefined ? [`Cursor: ${result.cursor}`] : []
      if (!result.messages.length) {
        const empty = `${command === 'search' ? 'No matching messages' : 'No messages'}${result.name ? ` in ${clean(result.name)}` : ''}.`
        return [empty, ...formatProblem(result), ...(command === 'wait' ? cursor : [])].join('\n')
      }
      const lines = result.messages.map(formatMessage)
      if (command === 'read') lines.unshift(label(result.name, result.chat))
      if (result.older) lines.push(`Older: --before ${result.older}`)
      if (result.newer) lines.push(`Newer: --around ${clean(result.newer)}`)
      lines.push(...cursor, ...formatProblem(result))
      return lines.join('\n')
    }
    case 'send':
    case 'react':
    case 'mark-read':
    case 'typing':
    case 'request':
    case 'approve':
    case 'deny':
      return [`${clean(result.state)}${result.to ? `: ${clean(result.to)}` : ''}`, ...(result.request_id ? [`request_id: ${clean(result.request_id)}`] : []),
        ...(result.alias_request_id ? [`alias_request_id: ${clean(result.alias_request_id)}`] : []),
        ...(result.message ? [`message: ${clean(result.message)}`] : []),
        ...(result.delivered ? [`delivered: ${clean(result.delivered)}`] : []), ...(result.read ? [`read: ${clean(result.read)}`] : []),
        ...(result.next ? [clean(result.next)] : [])].join('\n')
    case 'remote':
      return formatRemote(result)
    case 'access':
      return `${result.access}: ${result.means}`
  }
}

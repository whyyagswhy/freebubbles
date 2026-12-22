export function printable(line) {
  return String(line).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069\ufeff]/g,
    ch => '\\u' + ch.charCodeAt(0).toString(16).padStart(4, '0'))
}

function clean(value) {
  return printable(String(value ?? '').replace(/[\r\n\t]+/g, ' '))
}

const label = (name, id) => !id || name === id ? clean(name ?? id) : `${clean(name)}  (${clean(id)})`

function formatMessage(m) {
  const chat = m.chat ? ` [${label(m.chat_name, m.chat)}]` : ''
  const parts = []
  if (m.text) parts.push(clean(m.text))
  if (m.reacted) parts.push(`[${clean(m.reacted)} on ${clean(m.to)}]`)
  if (m.unreacted) parts.push(`[removed ${clean(m.unreacted)} on ${clean(m.to)}]`)
  if (m.reply_to) parts.push(`[reply to ${clean(m.reply_to)}]`)
  if (m.files) parts.push(`[files: ${m.files.map(file => clean(file.name)).join(', ')}]`)
  if (m.edited) parts.push('[edited]')
  if (m.unsent) parts.push('[unsent]')
  return `${clean(m.id)}  ${clean(m.time ?? '')}${chat}  ${clean(m.from)}: ${parts.join(' ') || '[no text]'}`
}

function formatChat({ chat, name, unread, last }) {
  const newest = last ? `\n    ${clean(last.time ?? '')}  ${clean(last.from)}: ${clean(last.text)}` : ''
  return `${label(name, chat)}${unread ? `  ${unread} unread` : ''}${newest}`
}

function formatStatus(command, result) {
  const lines = [
    `${result.mode}${result.connected ? ' (connected)' : ''}${result.access ? `  Access: ${result.access}` : ''}`,
    `Chats: ${result.chats}  Contacts: ${result.contacts}  Messages: ${result.messages}  Cursor: ${result.cursor}`
  ]
  if (result.skipped_events) lines.push(`Messages not saved: ${result.skipped_events}`)
  if (result.handles) lines.push(`Addresses: ${result.handles.map(clean).join(', ')}`)
  if (result.keychain && result.keychain !== 'joined') {
    const reason = result.keychain_reason ? `, reason: ${clean(result.keychain_reason)}` : ''
    lines.push(`History: ${clean(result.history)} (iCloud Keychain ${clean(result.keychain)}${reason})`)
    if (result.history_next) lines.push(clean(result.history_next))
  }
  lines.push(...formatSms(result))
  if (command === 'doctor') {
    lines.push(`Database: ${result.database}  Version: ${result.version}  Node: ${result.node}`,
      `System: ${result.platform} ${result.arch}${result.wsl2 ? ' (WSL2)' : ''}`)
  }
  lines.push(...formatLeft(result))
  return lines.join('\n')
}

function formatLeft({ needs, ask_owner, owner_todo, next }) {
  const lines = []
  if (needs) lines.push('Needs:', ...needs.map(need => `  - ${need}`))
  if (ask_owner) lines.push(`Ask the owner: ${ask_owner.question}`, ...Object.entries(ask_owner.answers).map(([answer, run]) => `  ${answer}: ${run}`))
  if (owner_todo?.length) lines.push('Only the owner can do this:', ...owner_todo.map((step, i) => `  ${i + 1}. ${step.run}${step.or ? `\n     or ${step.or}` : ''}\n     ${step.where}. ${step.why}`))
  if (next) lines.push(`Next: ${next}`)
  return lines
}

const formatSms = ({ sms, sms_next }) => sms ? [`SMS: ${clean(sms)}${sms_next ? `. ${clean(sms_next)}` : ''}`] : []

function formatSetup(result) {
  if (!result.connected) return formatLeft(result)
  return [
    '', `Connected to iMessage as Linux user ${clean(result.linux_user)}.`,
    `Send access: ${result.access}. Change it with: ${result.change_access}`,
    ...formatSms(result),
    ...formatLeft(result)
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

const formatGrant = g => `${clean(g.id)}  ${clean(g.app)}  may ${g.access}  since ${g.created.slice(0, 10)}, last refresh ${g.last_refresh.slice(0, 10)}`

function formatRemote(result) {
  const { remote, url, reachable, problem, warning, code, allows, key, access, claude, chatgpt, header_clients, connections, keys = [], next } = result
  if (code) return [`Code: ${code}`, `Address: ${url}`, `May allow at most: ${allows}`, clean(next)].join('\n')
  if (typeof key === 'string') return [`Key: ${key}`, ...(url ? [`Address: ${url}`] : []), ...(access ? [`May: ${access}`] : []), ...(next ? [clean(next)] : [])].join('\n')
  return [
    remote === 'on' ? `Remote is on${reachable ? ' and answers from the internet' : ''}: ${url}` : 'Remote is off.',
    ...(problem ?? result.this_network ? [clean(problem ?? result.this_network)] : []), ...(warning ? [clean(warning)] : []),
    ...(claude ? ['', `Claude: ${claude}`, '', `ChatGPT: ${chatgpt}`, '', clean(result.pairing), clean(header_clients), ...(result.cloudflare ? [clean(result.cloudflare)] : [])] : []),
    ...(connections ? connections.map(formatGrant) : []), ...keys.map(k => `API key ${clean(k.name)}: may ${k.access}, made ${k.created.slice(0, 10)}`),
    ...(next ? [clean(next)] : [])
  ].join('\n')
}

export function formatOutput(command, result) {
  if (result.error) {
    const { code, message, reason, candidates = [], request_id } = result.error
    return [`${clean(code)}: ${clean(message)}${reason ? ` (reason: ${clean(reason)})` : ''}`,
      ...candidates.map(c => `  ${label(c.name, c.chat ?? c.handle)}${c.last ? `  ${clean(c.last)}` : ''}`),
      ...(request_id ? [`request_id: ${clean(request_id)}`] : []), ...formatLeft(result)].join('\n')
  }
  switch (command) {
    case 'setup':
      return formatSetup(result).join('\n')
    case 'chats':
      return result.chats.map(formatChat).join('\n') || 'No chats.'
    case 'doctor':
    case 'status':
      return formatStatus(command, result)
    case 'connect':
      return result.clients.map(formatClient).join('\n')
    case 'contacts':
      return result.contacts.map(c => `${clean(c.name)}  ${clean(c.handle)}`).join('\n') || 'No contacts.'
    case 'message':
      return result.id && [formatMessage(result),
        ...(result.reactions ?? []).map(r => `  ${clean(r.reaction)} from ${clean(r.from)}`),
        ...(result.edits ?? []).map(e => `  before the edit at ${clean(e.time)}: ${clean(e.was)}`)].join('\n')
    case 'read':
    case 'search':
    case 'wait': {
      if (!result.messages.length) return command === 'search' ? 'No matching messages.' : 'No messages.'
      const lines = result.messages.map(formatMessage)
      if (command === 'read') lines.unshift(label(result.name, result.chat))
      if (result.older) lines.push(`Older: --before ${result.older}`)
      if (result.cursor !== undefined) lines.push(`Cursor: ${result.cursor}`)
      return lines.join('\n')
    }
    case 'send':
    case 'react':
    case 'mark-read':
    case 'typing':
    case 'request':
    case 'approve':
    case 'deny':
      return [`${clean(result.state)}${result.to ? `: ${clean(result.to)}` : ''}`, `request_id: ${clean(result.request_id)}`,
        ...(result.message ? [`message: ${clean(result.message)}`] : []), ...(result.next ? [clean(result.next)] : [])].join('\n')
    case 'grants':
      return result.grants.map(formatGrant).join('\n') || 'No connections.'
    case 'remote':
      return formatRemote(result)
    case 'access':
      return `${result.access}: ${result.means}`
  }
}

export function printable(line) {
  return String(line).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069\ufeff]/g,
    ch => '\\u' + ch.charCodeAt(0).toString(16).padStart(4, '0'))
}

function clean(value) {
  return printable(String(value ?? '').replace(/[\r\n\t]+/g, ' '))
}

function formatMessage(m, includeChat = false) {
  const who = clean(m.contact && m.contact !== m.sender ? `${m.contact} (${m.sender})` : m.sender)
  const time = clean(m.time ?? '')
  const chat = includeChat ? ` [${clean(m.chat)}]` : ''
  const parts = []
  if (m.text !== null && m.text !== undefined) parts.push(clean(m.text))
  if (m.reaction) parts.push(`[reaction ${clean(m.reaction)}]`)
  if (m.reply_to) parts.push(`[reply ${clean(m.reply_to)}]`)
  if (Array.isArray(m.files) && m.files.length) {
    const names = m.files.map(f => clean(typeof f === 'string' ? f : f?.name ?? '[attachment]'))
    parts.push(`[files: ${names.join(', ')}]`)
  }
  const body = parts.join(' ') || '[no text]'
  return `#${m.seq}  ${clean(m.id)}  ${time}${chat}  ${who}: ${body}`
}

function formatChat(c) {
  const label = c.title === c.id ? clean(c.id) : `${clean(c.title)}  (${clean(c.id)})`
  const last = c.last ? `  ${clean(c.last.time)}  ${clean(c.last.text ?? '[no text]').slice(0, 80)}` : ''
  return `${label}${c.unread ? `  ${c.unread} unread` : ''}${last}`
}

export function formatOutput(command, result) {
  if (result.error) {
    const { code, message, reason } = result.error
    return `${clean(code)}: ${clean(message)}${reason ? ` (reason: ${clean(reason)})` : ''}`
  }
  switch (command) {
    case 'chats':
      return result.chats.map(formatChat).join('\n') || 'No chats.'
    case 'doctor':
    case 'status': {
      const lines = [
        `${result.mode}${result.connected ? ' (connected)' : ''}`,
        `Chats: ${result.chats}  Contacts: ${result.contacts}  Messages: ${result.messages}  Cursor: ${result.cursor}`
      ]
      if (result.skipped_events) lines.push(`Messages not saved: ${result.skipped_events}`)
      if (result.handles) lines.push(`Addresses: ${result.handles.map(clean).join(', ')}`)
      if (result.keychain && result.keychain !== 'joined') {
        const reason = result.keychain_reason ? `, reason: ${clean(result.keychain_reason)}` : ''
        lines.push(`History: ${clean(result.history)} (iCloud Keychain ${clean(result.keychain)}${reason})`)
        if (result.history_next) lines.push(clean(result.history_next))
      }
      if (command === 'doctor') {
        lines.push(`Database: ${result.database}  Version: ${result.version}  Node: ${result.node}`,
          `System: ${result.platform} ${result.arch}${result.wsl2 ? ' (WSL2)' : ''}`,
          `Remote: ${result.remote.state}`, result.next)
      }
      return lines.join('\n')
    }
    case 'handles':
      return result.handles.map(clean).join('\n')
    case 'chat':
      return `${clean(result.title)}  (${clean(result.id)})\nMembers: ${result.members.map(clean).join(', ')}`
    case 'contacts':
      return result.contacts.map(c => `${clean(c.name)}  ${clean(c.handle)}`).join('\n') || 'No contacts.'
    case 'history':
    case 'search':
    case 'watch': {
      if (!result.messages.length) return command === 'search' ? 'No matching messages.' : 'No messages.'
      const lines = result.messages.map(m => formatMessage(m, command !== 'history'))
      return [...lines, `Cursor: ${result.cursor}`].join('\n')
    }
  }
}

export const oldOptions = ['query', 'text', 'address', 'target', 'reaction']
export const replaced = { tunnel: 'remote on', review: 'remote on', authorize: 'remote on', group: 'send "ANN, BO" TEXT', file: 'send TO --file PATH', stage: 'send TO --file PATH' }

export function modern([command, ...rest], v) {
  const take = name => {
    const value = v[name]
    delete v[name]
    return value === undefined ? [] : [value]
  }
  switch (command) {
    case 'watch':
      if (!v.follow) v.timeout ??= '0'
      take('limit')
      return ['wait', ...rest]
    case 'handles':
      return ['status']
    case 'chat':
      return ['chats', ...take('chat')]
    case 'history':
      return v.chat === undefined ? [command, ...rest] : ['read', ...take('chat')]
    case 'reply':
      v['reply-to'] = v.target ?? ''
      take('target')
      return ['send', ...take('chat'), ...take('text')]
    case 'tapback':
      take('chat')
      return ['react', ...take('target'), ...take('reaction')]
    case 'direct':
    case 'send':
      return ['send', ...rest, ...take('address'), ...take('chat'), ...take('text')]
    case 'chats':
    case 'contacts':
    case 'search':
      return [command, ...rest, ...take('query')]
    case 'grants':
      return ['remote', 'status', ...rest]
    case 'revoke':
      return ['remote', 'remove', ...rest]
    case 'request':
      return [command, ...rest, ...take('request-id')]
    default:
      return command === undefined ? [] : [command, ...rest]
  }
}

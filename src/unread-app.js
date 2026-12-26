import { readFileSync } from 'node:fs'

const extension = 'io.modelcontextprotocol/ui'
const mimeType = 'text/html;profile=mcp-app'
export const digestUri = 'ui://freebubbles/inbox-v1'
export const uiCapabilities = { resources: {}, extensions: { [extension]: {} } }

export function supportsApps(capabilities) {
  const types = capabilities?.extensions?.[extension]?.mimeTypes
  return Array.isArray(types) && types.includes(mimeType)
}

export const digestResource = {
  uri: digestUri, name: 'Unread iMessages', mimeType,
  _meta: { ui: { prefersBorder: false } }
}

let html
export function readDigestResource() {
  html ??= readFileSync(new URL('./unread-app.html', import.meta.url), 'utf8')
  return { ...digestResource, text: html }
}

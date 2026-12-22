import { spawnSync } from 'node:child_process'
import { readFileSync, realpathSync, rmSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readMacHardware } from './mac-hardware.mjs'

const args = process.argv.slice(2)
const json = args.includes('--json')

function fail(code, message) {
  if (json) console.log(JSON.stringify({ error: { code, message } }))
  else console.error(`${code}: ${message}`)
  process.exitCode = 1
}

function removeNpxCopy() {
  try {
    const root = realpathSync(fileURLToPath(new URL('..', import.meta.url)))
    const cache = dirname(dirname(root))
    if (basename(dirname(root)) !== 'node_modules' || basename(dirname(cache)) !== '_npx') return
    const { dependencies } = JSON.parse(readFileSync(join(cache, 'package.json'), 'utf8'))
    if (Object.keys(dependencies).join() === 'freebubbles') rmSync(cache, { recursive: true, force: true })
  } catch {}
}

function main() {
  if (args.some(arg => !['mac-code', '--json', 'setup', '--hardware-only'].includes(arg))) return fail('usage', 'Run freebubbles mac-code with no other arguments.')
  if (process.platform !== 'darwin') {
    return fail('unsupported_platform', 'Run mac-code once on a Mac. On Linux, run freebubbles setup.')
  }
  let code
  try { code = readMacHardware() } catch {}
  if (typeof code !== 'string' || !/^[A-Za-z0-9+/=_-]+$/.test(code) ||
      Buffer.from(code, 'base64').subarray(0, 4).toString('ascii') !== 'OABS') {
    return fail('hardware_failed', 'Could not read this Mac hardware. Use a real Mac, not a VM. If Python 3 is missing, run xcode-select --install, click Install, wait until it finishes, and run this again.')
  }
  const copied = process.stdout.isTTY && spawnSync('pbcopy', { input: code }).status === 0
  console.error(`${copied ? 'Copied. This is your activation code. ' : 'Copy this activation code. '}It is private. Paste it into freebubbles setup on Linux.\n`)
  console.log(json ? JSON.stringify({ code }) : code)
}

main()
removeNpxCopy()

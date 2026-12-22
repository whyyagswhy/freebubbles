import { createInterface } from 'node:readline/promises'

export async function askLine(question) {
  const rl = createInterface({ input: process.stdin, output: process.stdout })
  try {
    return (await rl.question(question)).trim()
  } catch (error) {
    if (error.code !== 'ABORT_ERR') throw error
    const { Problem } = await import('./data.js')
    throw new Problem('cancelled', 'Stopped.')
  } finally {
    rl.close()
  }
}

export async function askYes(question) {
  const answer = (await askLine(`${question} [y/N] `)).toLowerCase()
  return { y: true, yes: true, n: false, no: false }[answer]
}

export async function askHidden(question) {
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

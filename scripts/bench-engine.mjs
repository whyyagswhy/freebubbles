import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { isDeepStrictEqual } from 'node:util'
import { openProvider } from '../src/provider.js'

const hz = Number(execFileSync('getconf', ['CLK_TCK']))
const calls = 1000

function sample(pid) {
  const stats = readFileSync(`/proc/${pid}/stat`, 'utf8').split(' ')
  const memory = readFileSync(`/proc/${pid}/smaps_rollup`, 'utf8')
  return {
    rssKiB: Number(memory.match(/^Rss:\s+(\d+)/m)[1]),
    pssKiB: Number(memory.match(/^Pss:\s+(\d+)/m)[1]),
    threads: Number(stats[19]),
    cpuMs: (Number(stats[13]) + Number(stats[14])) * 1000 / hz
  }
}

async function measure(provider) {
  const start = performance.now()
  await provider.connect()
  const connectedMs = performance.now() - start
  const { child } = provider.engine
  if (!child) throw Error('shared engine')
  const ready = sample(child.pid)
  const handles = provider.handles
  if (!handles.length) throw Error('no handles')
  const load = performance.now()
  for (let i = 0; i < calls; i++) {
    const result = await provider.engine.call('handles')
    if (!isDeepStrictEqual(result.handles, handles)) throw Error('handles changed')
  }
  const elapsedMs = performance.now() - load
  const busy = sample(child.pid)
  console.log(JSON.stringify({
    connectedMs, handles: handles.length, ready,
    load: { calls, elapsedMs, ...busy, cpuMs: busy.cpuMs - ready.cpuMs }
  }))
}

let provider
try {
  process.umask(0o077)
  provider = openProvider('live')
  await measure(provider)
} catch {
  console.error('Benchmark failed. Use a configured Linux session with no other receiver running.')
  process.exitCode = 1
} finally {
  provider?.engine.close()
}

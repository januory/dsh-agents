import { readFileSync } from 'node:fs'

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const alive = pid => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

export async function waitForChildrenExit(log, timeout = 5000) {
  const until = Date.now() + timeout
  for (;;) {
    let pids = []
    try {
      pids = readFileSync(log, 'utf8')
        .split('\n')
        .filter(line => line.startsWith('spawn '))
        .map(line => Number(line.split(' ')[1]))
        .filter(Number.isFinite)
    } catch {}
    if (pids.every(pid => !alive(pid)) || Date.now() >= until) return
    await sleep(20)
  }
}

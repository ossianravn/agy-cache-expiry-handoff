// Optional Antigravity Sidecar daemon (`sidecars/monitor/sidecar.json`).
// Runs continuously alongside Antigravity with `agentapi` on PATH so unattended
// before-expiry `/handoff` and OS notifications work even when no side panel is open.

import { runMonitorTick } from '../shared/monitor.js'

const TICK_MS = 5_000

let timer: ReturnType<typeof setInterval> | null = null
let running = false

async function tick(): Promise<void> {
  if (running) return
  running = true
  try {
    await runMonitorTick({ source: 'sidecar', canSendAgentApi: true })
  } catch (err) {
    console.error('[cache-expiry-sidecar] tick error:', err)
  } finally {
    running = false
  }
}

function shutdown(): void {
  if (timer) clearInterval(timer)
  process.exit(0)
}

process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)

console.error('[cache-expiry-sidecar] started')
void tick()
timer = setInterval(() => void tick(), TICK_MS)

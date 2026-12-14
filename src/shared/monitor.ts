// Shared background monitoring tick used by both the MCP server and the optional Sidecar.

import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

import {
  decide,
  fmtClock,
  fmtSpan,
  fmtTokens,
  hitRate,
  prefixTokens,
  pushLog,
  remainingMs,
  SIDECAR_ALIVE_MS,
  ttlMs,
} from './logic.js'
import { sendSystemNotification } from './notify.js'
import {
  publishCompanionSnapshots,
  readState,
  resolveDataDir,
  syncAllTranscripts,
  updateState,
  writeState,
} from './store.js'
import type { SessionRecord } from './types.js'

const execFileAsync = promisify(execFile)

export type MonitorOptions = {
  source: 'sidecar' | 'server'
  canSendAgentApi: boolean
  dataDir?: string
  now?: number
  /** Optional transport override for tests (defaults to `agentapi send-message`). */
  sendMessage?: (conversationId: string, prompt: string) => Promise<void>
}

function sessionLabel(rec: SessionRecord): string {
  if (rec.title) return rec.title.length > 42 ? `${rec.title.slice(0, 39)}...` : rec.title
  if (rec.cwd) {
    const parts = rec.cwd.replace(/[\\/]+$/, '').split(/[\\/]/)
    const base = parts[parts.length - 1]
    if (base) return base
  }
  return rec.conversationId.slice(0, 8)
}

async function runAgentApiSendMessage(conversationId: string, prompt: string): Promise<void> {
  const cmd = process.platform === 'win32' ? 'agentapi.exe' : 'agentapi'
  try {
    await execFileAsync(cmd, ['send-message', conversationId, prompt], {
      timeout: 30_000,
      windowsHide: true,
    })
  } catch (err) {
    // On Windows, agentapi may be a .cmd or extensionless shim on PATH; fallback to 'agentapi'.
    if (process.platform === 'win32' && (err as NodeJS.ErrnoException).code === 'ENOENT') {
      await execFileAsync('agentapi', ['send-message', conversationId, prompt], {
        timeout: 30_000,
        windowsHide: true,
        shell: true,
      })
      return
    }
    throw err
  }
}

export async function runMonitorTick(opts: MonitorOptions): Promise<void> {
  const dataDir = opts.dataDir ?? resolveDataDir()
  const now = opts.now ?? Date.now()
  let state = readState(dataDir)
  let dirty = syncAllTranscripts(state, now)

  if (opts.source === 'sidecar') {
    state.sidecarHeartbeatAt = now
    dirty = true
  } else {
    state.serverHeartbeatAt = now
    dirty = true
  }

  // When the sidecar daemon is alive, let it own notifications & unattended handoffs so nothing double-fires.
  const sidecarOwnsActions =
    opts.source === 'server' && state.sidecarHeartbeatAt > 0 && now - state.sidecarHeartbeatAt < SIDECAR_ALIVE_MS

  if (!sidecarOwnsActions) {
    const sessionIds = Object.keys(state.sessions)

    for (const convId of sessionIds) {
      const s = state.settings
      const rec = state.sessions[convId]
      if (!rec) continue
      const action = decide(now, s, rec.snap, rec.run)
      if (action.kind === 'none') continue

      const label = sessionLabel(rec)
      const tokens = prefixTokens(rec.snap)
      const hitPct = Math.round(hitRate(rec.snap) * 100)
      const ttl = ttlMs(s, rec.snap)
      const left = remainingMs(now, s, rec.snap)

      if (action.kind === 'notify') {
        rec.run.notifiedFor = rec.snap.lastAt
        rec.run.armed = false
        rec.run.phase = 'notified'
        dirty = true

        const why =
          rec.snap.family === 'gemini'
            ? `Idle reminder (${fmtClock(left)} left of ${fmtSpan(ttl)} window)`
            : `Prompt cache expires in ${fmtClock(left)}`
        const detail = `${label} · ${fmtTokens(tokens)} tokens (${hitPct}% hit)`
        const extra = action.reason === 'small' ? ' · skipped handoff (below min tokens)' : ''
        state.log = pushLog(state.log, {
          at: now,
          kind: 'notify',
          conversationId: rec.conversationId,
          text: `${why} · ${fmtTokens(tokens)} tokens${extra}`,
        })

        if (s.systemNotify) {
          sendSystemNotification('Prompt cache expiring soon', `${why} — ${detail}`)
        }
        continue
      }

      if (action.kind === 'handoff') {
        const triggerLastAt = rec.snap.lastAt
        rec.run.handoffTriggeredFor = triggerLastAt
        rec.run.armed = false
        dirty = true

        const prompt = `/${s.skill}${s.skillArgs ? ` ${s.skillArgs}` : ''}`

        if (opts.canSendAgentApi) {
          rec.run.phase = 'handed-off'
          rec.run.handoffPending = true
          rec.run.handoffRequestedAt = now
          // Persist BEFORE invoking agentapi so PreInvocation sees handoffPending immediately
          // and cannot race or re-arm while sendMessage is in flight.
          writeState(state, dataDir)
          dirty = false

          if (s.systemNotify) {
            sendSystemNotification(
              'Running handoff before cache expires',
              `${label} · ${fmtTokens(tokens)} tokens · running /${s.skill}`,
            )
          }
          try {
            const send = opts.sendMessage ?? runAgentApiSendMessage
            await send(rec.conversationId, prompt)
            updateState(fresh => {
              const freshRec = fresh.sessions[rec.conversationId]
              if (freshRec && freshRec.run.handoffTriggeredFor < triggerLastAt) {
                freshRec.run.handoffTriggeredFor = triggerLastAt
              }
              fresh.log = pushLog(fresh.log, {
                at: now,
                kind: 'handoff',
                conversationId: rec.conversationId,
                text: `Triggered /${s.skill} via sidecar (${fmtTokens(tokens)} tokens)`,
              })
            }, dataDir)
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err)
            updateState(fresh => {
              const freshRec = fresh.sessions[rec.conversationId]
              if (freshRec) {
                freshRec.run.phase = 'notified'
                freshRec.run.handoffPending = false
                freshRec.run.handoffRequestedAt = 0
                freshRec.run.notifiedFor = triggerLastAt
              }
              fresh.log = pushLog(fresh.log, {
                at: now,
                kind: 'error',
                conversationId: rec.conversationId,
                text: `Auto /${s.skill} failed: ${msg.slice(0, 120)}`,
              })
            }, dataDir)
            if (s.systemNotify) {
              sendSystemNotification(
                'Auto-handoff failed',
                `${label}: run /${s.skill} manually before cache expires.`,
              )
            }
          }
          // Refresh local view after the async send so we never clobber concurrent hook writes.
          state = readState(dataDir)
          continue
        } else {
          // MCP server without sidecar: notify user so they can trigger from the side pane or chat.
          rec.run.notifiedFor = rec.snap.lastAt
          rec.run.phase = 'notified'
          state.log = pushLog(state.log, {
            at: now,
            kind: 'notify',
            conversationId: rec.conversationId,
            text: `Handoff due (${fmtTokens(tokens)} tokens) — click Run /${s.skill} in panel or enable sidecar for unattended runs`,
          })
          if (s.systemNotify) {
            sendSystemNotification(
              `Run /${s.skill} before cache expires`,
              `${label} · ${fmtTokens(tokens)} tokens · ${fmtClock(left)} left`,
            )
          }
        }
        continue
      }

      if (action.kind === 'expired') {
        rec.run.expiredFor = rec.snap.lastAt
        rec.run.armed = false
        rec.run.phase = 'expired'
        dirty = true

        const isGemini = rec.snap.family === 'gemini'
        const msg = isGemini
          ? `Implicit cache window elapsed (${fmtSpan(ttl)} idle · ${fmtTokens(tokens)} tokens)`
          : `Prompt cache expired (${fmtSpan(ttl)} · ${fmtTokens(tokens)} tokens)`

        if (s.inlineNotice && tokens >= s.minTokens) {
          rec.run.pendingInlineNotice = isGemini
            ? `> **Cache note:** This session was idle for over ${fmtSpan(ttl)} (${fmtTokens(tokens)} tokens). Gemini implicit cache retention is best-effort and may have evicted — consider \`/compact\` or \`/handoff\` if context is large.`
            : `> **Cache expired:** ${fmtSpan(ttl)} elapsed with ${fmtTokens(tokens)} cached tokens. This turn may rewrite the prompt cache.`
        }

        state.log = pushLog(state.log, {
          at: now,
          kind: 'expired',
          conversationId: rec.conversationId,
          text: msg,
        })

        if (s.systemNotify && tokens >= s.minTokens) {
          sendSystemNotification(isGemini ? 'Cache idle window reached' : 'Prompt cache expired', `${label} · ${msg}`)
        }
      }
    }
  }

  if (dirty) {
    writeState(state, dataDir)
  }
  publishCompanionSnapshots(state, now, dataDir)
}

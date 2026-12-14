// Antigravity MCP App server (`mcp_config.json`).
// Serves the side-panel (`aux_pane`) and full-page (`global`) interactive UI,
// exposes model-callable status/control tools + app-only state tools, and runs
// a background monitor loop when the optional sidecar isn't active.

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { z } from 'zod'

import {
  COLD_CONFIRM_WINDOW_MS,
  fmtAgo,
  fmtClock,
  fmtModel,
  fmtTokens,
  fmtTtl,
  hitRate,
  normalizeSettings,
  prefixTokens,
  pushLog,
  remainingMs,
  SIDECAR_ALIVE_MS,
  ttlMs,
  ttlSource,
} from '../shared/logic.js'
import { runMonitorTick } from '../shared/monitor.js'
import { sendSystemNotification } from '../shared/notify.js'
import {
  publishCompanionSnapshots,
  readState,
  resolveDataDir,
  syncAllTranscripts,
  writeState,
} from '../shared/store.js'
import type { CacheSettings, PluginStateFile, SessionRecord } from '../shared/types.js'

const APP_URI = 'ui://cache-expiry/app.html'
const APP_MIME = 'text/html;profile=mcp-app'
const MONITOR_TICK_MS = 5_000

const __dirname = path.dirname(fileURLToPath(import.meta.url))

function loadAppHtml(): string {
  const override = process.env.CACHE_EXPIRY_APP_HTML
  const htmlPath = override || path.resolve(__dirname, 'app.html')
  try {
    return fs.readFileSync(htmlPath, 'utf8')
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    return `<!doctype html><html><body><p>Failed to load Cache Expiry UI from ${htmlPath}: ${msg}</p></body></html>`
  }
}

type DashboardPayload = {
  now: number
  settings: CacheSettings
  activeConversationId: string
  sidecarAlive: boolean
  sessions: SessionRecord[]
  log: PluginStateFile['log']
}

function buildDashboard(preferredConversationId?: string): DashboardPayload {
  const dataDir = resolveDataDir()
  const now = Date.now()
  const state = readState(dataDir)
  if (syncAllTranscripts(state, now)) {
    writeState(state, dataDir)
    publishCompanionSnapshots(state, now, dataDir)
  }

  const sessions = Object.values(state.sessions).sort(
    (a, b) => (b.snap.lastAt || b.updatedAt) - (a.snap.lastAt || a.updatedAt),
  )

  let activeConversationId = ''
  if (preferredConversationId && state.sessions[preferredConversationId]) {
    activeConversationId = preferredConversationId
  } else if (state.lastActiveId && state.sessions[state.lastActiveId]) {
    activeConversationId = state.lastActiveId
  } else if (sessions[0]) {
    activeConversationId = sessions[0].conversationId
  }

  const sidecarAlive = state.sidecarHeartbeatAt > 0 && now - state.sidecarHeartbeatAt < SIDECAR_ALIVE_MS

  return {
    now,
    settings: state.settings,
    activeConversationId,
    sidecarAlive,
    sessions,
    log: state.log.slice(0, 40),
  }
}

function formatStatusSummary(dash: DashboardPayload, targetId?: string): string {
  const rec =
    (targetId ? dash.sessions.find(s => s.conversationId === targetId) : undefined) ??
    dash.sessions.find(s => s.conversationId === dash.activeConversationId) ??
    dash.sessions[0]

  if (!rec || rec.snap.lastAt <= 0) {
    return 'Prompt cache: waiting for the first model reply in a conversation.'
  }

  const s = dash.settings
  const ttl = ttlMs(s, rec.snap)
  const left = remainingMs(dash.now, s, rec.snap)
  const tokens = prefixTokens(rec.snap)
  const hitPct = Math.round(hitRate(rec.snap) * 100)
  const when =
    rec.run.isWorking
      ? 'in use'
      : left > 0
        ? `${fmtClock(left)} left`
        : `${rec.snap.family === 'gemini' ? 'idle window passed' : 'expired'} ${fmtAgo(-left)}`

  const lines = [
    `Prompt cache (${fmtModel(rec.snap.model)}): ${when} of ${fmtTtl(ttl)} (${ttlSource(s, rec.snap)}).`,
    `Context: ${fmtTokens(tokens)} tokens (${hitPct}% cache hit, ${fmtTokens(rec.snap.read)} cached / ${fmtTokens(rec.snap.fresh)} fresh).`,
    `Before expiry: ${s.mode === 'handoff' ? `Hand off (/${s.skill})` : 'Notify'} ${Math.round(s.leadSec / 60)} min before · Guard: ${s.guard ? 'Ask first' : 'Just send'} · Sidecar: ${dash.sidecarAlive ? 'running' : 'off'}${rec.run.paused ? ' · PAUSED' : ''}.`,
  ]
  if (dash.sessions.length > 1) {
    lines.push(`Tracking ${dash.sessions.length} recent conversations.`)
  }
  return lines.join('\n')
}

const server = new McpServer({
  name: 'cache-expiry-handoff',
  version: '0.1.0',
})

// 1. Register the self-contained MCP App HTML resource.
server.registerResource(
  'cache_expiry_ui',
  APP_URI,
  {
    title: 'Cache Expiry Handoff UI',
    description: 'Interactive prompt cache countdown, settings, and multi-session monitor.',
    mimeType: APP_MIME,
    _meta: {
      ui: {
        prefersBorder: false,
      },
    },
  },
  async uri => ({
    contents: [
      {
        uri: uri.href,
        mimeType: APP_MIME,
        text: loadAppHtml(),
        _meta: {
          ui: {
            prefersBorder: false,
          },
        },
      },
    ],
  }),
)

// 2. Main UI tool — opens in Side Panel (`aux_pane`) and Full Page (`global`).
//    Entrypoint launches pass `{}` so every argument is optional.
server.registerTool(
  'open_panel',
  {
    title: 'Cache Expiry',
    description:
      'Open the Cache Expiry Handoff panel showing live prompt cache warmth, hit rate, idle timer, settings, and multi-session status.',
    inputSchema: {
      conversationId: z
        .string()
        .optional()
        .describe('Optional Antigravity conversation ID to focus in the side panel.'),
    },
    _meta: {
      ui: { resourceUri: APP_URI },
      'com.google.antigravity/ui': {
        entrypoints: [
          { type: 'aux_pane', title: 'Cache Expiry' },
          { type: 'global', title: 'Cache Expiry' },
        ],
      },
    },
  },
  async args => {
    const dash = buildDashboard(args.conversationId)
    return {
      content: [{ type: 'text', text: formatStatusSummary(dash, args.conversationId) }],
      structuredContent: dash as unknown as Record<string, unknown>,
    }
  },
)

// 3. Model-callable status & quick control tool (great for `/cache-expiry status|pause|resume|mode` and CLI).
server.registerTool(
  'status',
  {
    title: 'Cache Status & Control',
    description:
      'Read current prompt cache status or update quick session actions (pause, resume, allow_cold, set mode) without opening the UI panel.',
    inputSchema: {
      conversationId: z.string().optional().describe('Target conversation ID; defaults to most recently active.'),
      action: z
        .enum(['status', 'pause', 'resume', 'allow_cold', 'set_mode'])
        .optional()
        .describe('Action to perform (default: status).'),
      mode: z.enum(['notify', 'handoff']).optional().describe('New before-expiry mode when action is set_mode.'),
    },
  },
  async args => {
    const dataDir = resolveDataDir()
    const now = Date.now()
    const action = args.action ?? 'status'

    if (action !== 'status') {
      const state = readState(dataDir)
      syncAllTranscripts(state, now)
      const targetId = args.conversationId || state.lastActiveId
      const rec = targetId ? state.sessions[targetId] : undefined

      if (action === 'set_mode' && args.mode) {
        state.settings = normalizeSettings({ ...state.settings, mode: args.mode })
        state.log = pushLog(state.log, {
          at: now,
          kind: 'info',
          conversationId: targetId || undefined,
          text: `Before-expiry mode set to ${args.mode === 'handoff' ? 'Hand off' : 'Notify'}`,
        })
        writeState(state, dataDir)
      } else if (rec) {
        if (action === 'pause') {
          rec.run.paused = true
          state.log = pushLog(state.log, { at: now, kind: 'info', conversationId: rec.conversationId, text: 'Paused cache actions for this session' })
        } else if (action === 'resume') {
          rec.run.paused = false
          state.log = pushLog(state.log, { at: now, kind: 'info', conversationId: rec.conversationId, text: 'Resumed cache actions for this session' })
        } else if (action === 'allow_cold') {
          rec.run.coldConfirmUntil = now + 5 * 60_000
          state.log = pushLog(state.log, { at: now, kind: 'guard', conversationId: rec.conversationId, text: 'Allowed cold send for 5 minutes' })
        }
        writeState(state, dataDir)
      }
    }

    const dash = buildDashboard(args.conversationId)
    return {
      content: [{ type: 'text', text: formatStatusSummary(dash, args.conversationId) }],
      structuredContent: dash as unknown as Record<string, unknown>,
    }
  },
)

// 4. App-only tool: poll fresh dashboard state.
server.registerTool(
  'get_state',
  {
    title: 'Get Cache State',
    description: 'App-only tool that returns refreshed session snapshots, settings, and log.',
    inputSchema: {
      conversationId: z.string().optional(),
    },
    _meta: {
      ui: { visibility: ['app'] },
    },
  },
  async args => {
    const dash = buildDashboard(args.conversationId)
    return {
      content: [{ type: 'text', text: 'ok' }],
      structuredContent: dash as unknown as Record<string, unknown>,
    }
  },
)

// 5. App-only tool: save settings patch.
server.registerTool(
  'save_settings',
  {
    title: 'Save Cache Settings',
    description: 'App-only tool that persists updated plugin settings.',
    inputSchema: {
      patch: z.record(z.string(), z.unknown()),
      conversationId: z.string().optional(),
    },
    _meta: {
      ui: { visibility: ['app'] },
    },
  },
  async args => {
    const dataDir = resolveDataDir()
    const state = readState(dataDir)
    state.settings = normalizeSettings({ ...state.settings, ...args.patch })
    writeState(state, dataDir)
    const dash = buildDashboard(args.conversationId)
    return {
      content: [{ type: 'text', text: 'saved' }],
      structuredContent: dash as unknown as Record<string, unknown>,
    }
  },
)

// 6. App-only tool: session actions from UI buttons.
server.registerTool(
  'session_action',
  {
    title: 'Session Action',
    description: 'App-only tool for pause/resume, allowing cold send, logging handoff, testing OS alerts, or clearing log.',
    inputSchema: {
      conversationId: z.string().optional(),
      action: z.enum(['pause', 'resume', 'allow_cold', 'mark_handoff', 'clear_log', 'test_notify']),
    },
    _meta: {
      ui: { visibility: ['app'] },
    },
  },
  async args => {
    const dataDir = resolveDataDir()
    const now = Date.now()
    const state = readState(dataDir)
    syncAllTranscripts(state, now)

    const targetId = args.conversationId || state.lastActiveId
    const rec = targetId ? state.sessions[targetId] : undefined

    if (args.action === 'clear_log') {
      state.log = []
    } else if (args.action === 'test_notify') {
      sendSystemNotification(
        'Cache Expiry Handoff',
        'System alerts are working. You will be notified here before a prompt cache expires.',
      )
      state.log = pushLog(state.log, {
        at: now,
        kind: 'notify',
        conversationId: targetId || undefined,
        text: 'Sent test system alert',
      })
    } else if (rec) {
      if (args.action === 'pause') {
        rec.run.paused = true
        state.log = pushLog(state.log, {
          at: now,
          kind: 'info',
          conversationId: rec.conversationId,
          text: 'Paused cache actions for this session',
        })
      } else if (args.action === 'resume') {
        rec.run.paused = false
        state.log = pushLog(state.log, {
          at: now,
          kind: 'info',
          conversationId: rec.conversationId,
          text: 'Resumed cache actions for this session',
        })
      } else if (args.action === 'allow_cold') {
        rec.run.coldConfirmUntil = now + Math.max(COLD_CONFIRM_WINDOW_MS, 5 * 60_000)
        state.log = pushLog(state.log, {
          at: now,
          kind: 'guard',
          conversationId: rec.conversationId,
          text: 'Allowed next cold send (5 min window)',
        })
      } else if (args.action === 'mark_handoff') {
        rec.run.handoffPending = true
        rec.run.handoffRequestedAt = now
        rec.run.handoffTriggeredFor = rec.snap.lastAt
        rec.run.armed = false
        rec.run.phase = 'handed-off'
        state.log = pushLog(state.log, {
          at: now,
          kind: 'handoff',
          conversationId: rec.conversationId,
          text: `Sent /${state.settings.skill} from panel`,
        })
      }
    }

    writeState(state, dataDir)
    const dash = buildDashboard(args.conversationId)
    return {
      content: [{ type: 'text', text: 'ok' }],
      structuredContent: dash as unknown as Record<string, unknown>,
    }
  },
)

// Background monitor loop (yields notifications/handoff to sidecar when sidecar is active).
let monitorBusy = false
async function backgroundTick(): Promise<void> {
  if (monitorBusy) return
  monitorBusy = true
  try {
    await runMonitorTick({ source: 'server', canSendAgentApi: false })
  } catch (err) {
    console.error('[cache-expiry-mcp] monitor error:', err)
  } finally {
    monitorBusy = false
  }
}

async function main(): Promise<void> {
  const transport = new StdioServerTransport()
  await server.connect(transport)
  void backgroundTick()
  const timer = setInterval(() => void backgroundTick(), MONITOR_TICK_MS)
  timer.unref()
}

main().catch(err => {
  console.error('[cache-expiry-mcp] fatal:', err)
  process.exit(1)
})

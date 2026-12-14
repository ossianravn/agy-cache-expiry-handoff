// MCP App UI for Cache Expiry Handoff (side panel `aux_pane` & full-page `global`).

import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps'

import {
  coldMultiple,
  fmtAgo,
  fmtClock,
  fmtDurationSec,
  fmtModel,
  fmtSpan,
  fmtTokens,
  fmtTtl,
  fmtTtlShort,
  hitRate,
  idleMs,
  leadMs,
  prefixTokens,
  remainingMs,
  ttlMs,
  ttlSource,
} from '../shared/logic.js'
import type {
  AfterHandoff,
  CacheLogEntry,
  CacheMode,
  CacheSettings,
  CacheTtlChoice,
  SessionRecord,
} from '../shared/types.js'

type DashboardPayload = {
  now: number
  settings: CacheSettings
  activeConversationId: string
  sidecarAlive: boolean
  sessions: SessionRecord[]
  log: CacheLogEntry[]
}

const POLL_MS = 3_500
const TICK_MS = 1_000

const app = new App(
  { name: 'Cache Expiry Handoff', version: '0.1.0' },
  {},
  { autoResize: false },
)

let dash: DashboardPayload | null = null
let selectedId = ''
let clockOffsetMs = 0
let canSendMessage = false
let isGlobalLayout = false
let feedbackMsg = ''
let feedbackTimer: ReturnType<typeof setTimeout> | null = null
let pollInFlight = false
let lastStructureKey = ''

function nowMs(): number {
  return Date.now() + clockOffsetMs
}

function showFeedback(text: string): void {
  feedbackMsg = text
  if (feedbackTimer) clearTimeout(feedbackTimer)
  feedbackTimer = setTimeout(() => {
    feedbackMsg = ''
    renderFeedback()
  }, 4500)
  renderFeedback()
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

function applyTheme(theme?: string): void {
  if (theme === 'light' || theme === 'dark') {
    applyDocumentTheme(theme)
    document.documentElement.setAttribute('data-theme', theme)
  }
}

function applyPayload(raw: unknown): void {
  if (!raw || typeof raw !== 'object') return
  const payload = raw as Partial<DashboardPayload>
  if (!payload.settings || !Array.isArray(payload.sessions)) return
  dash = payload as DashboardPayload
  if (typeof payload.now === 'number' && payload.now > 0) {
    clockOffsetMs = payload.now - Date.now()
  }
  if (!selectedId || !dash.sessions.some(s => s.conversationId === selectedId)) {
    selectedId = dash.activeConversationId || dash.sessions[0]?.conversationId || ''
  }
  renderIfChanged()
}

function activeSession(): SessionRecord | undefined {
  if (!dash) return undefined
  return (
    dash.sessions.find(s => s.conversationId === selectedId) ??
    dash.sessions.find(s => s.conversationId === dash?.activeConversationId) ??
    dash.sessions[0]
  )
}

type VisualState = {
  tone: 'ok' | 'warn' | 'err' | 'live' | 'muted'
  headline: string
  clockText: string
  fillPct: number
  metaMain: string
  metaSub: string
  isCold: boolean
}

function computeVisual(rec: SessionRecord | undefined, s: CacheSettings, now: number): VisualState {
  if (!rec || rec.snap.lastAt <= 0) {
    return {
      tone: 'muted',
      headline: 'Waiting for first reply',
      clockText: '—',
      fillPct: 0,
      metaMain: 'Send a message in any conversation to start tracking cache warmth.',
      metaSub: 'Reads live token counts from Antigravity transcripts and hooks.',
      isCold: false,
    }
  }

  const ttl = ttlMs(s, rec.snap)
  const lead = leadMs(s, ttl)
  const left = remainingMs(now, s, rec.snap)
  const idle = idleMs(now, rec.snap)
  const tokens = prefixTokens(rec.snap)
  const hitPct = Math.round(hitRate(rec.snap) * 100)
  const isGemini = rec.snap.family === 'gemini'
  const isCold = !rec.run.isWorking && left <= 0

  let tone: VisualState['tone'] = 'ok'
  let headline = isGemini ? 'Active window' : 'Warm'
  let clockText = fmtClock(left)
  let fillPct = Math.max(0, Math.min(100, (left / ttl) * 100))

  if (rec.run.paused) {
    tone = 'muted'
    headline = 'Paused'
    clockText = isCold ? `past ${fmtAgo(-left)}` : fmtClock(left)
  } else if (rec.run.isWorking) {
    tone = 'live'
    headline = 'Working'
    clockText = 'in use'
    fillPct = 100
  } else if (isCold) {
    tone = 'err'
    headline = isGemini ? 'Idle window passed' : 'Expired'
    clockText = `${fmtAgo(-left)}`
    fillPct = 0
  } else if (left <= lead) {
    tone = 'warn'
    headline = isGemini ? 'Reminder soon' : 'Expiring soon'
    clockText = fmtClock(left)
  }

  const cacheLabel = isGemini
    ? `Gemini implicit (${fmtTtlShort(ttl)} window)`
    : `${fmtTtl(ttl)} cache (${ttlSource(s, rec.snap)})`
  const metaMain = `${cacheLabel} · ${hitPct}% hit · ${fmtTokens(tokens)} tokens`

  const planNote = rec.run.paused
    ? 'paused'
    : rec.run.phase === 'handed-off'
      ? `handed off via /${s.skill}`
      : rec.run.phase === 'notified'
        ? 'notified'
        : s.mode === 'handoff'
          ? tokens < s.minTokens
            ? `below ${fmtTokens(s.minTokens)} skip threshold`
            : `hands off at ${fmtClock(lead)}`
          : `notifies at ${fmtClock(lead)}`

  const metaSub = `${fmtModel(rec.snap.model)} · Last reply ${fmtAgo(idle)} · ${planNote}`

  return { tone, headline, clockText, fillPct, metaMain, metaSub, isCold }
}

function shortSessionName(rec: SessionRecord): string {
  if (rec.title) return rec.title
  if (rec.cwd) {
    const parts = rec.cwd.replace(/[\\/]+$/, '').split(/[\\/]/)
    const last = parts[parts.length - 1]
    if (last) return last
  }
  return rec.conversationId.slice(0, 8)
}

function fmtLogClock(at: number): string {
  const d = new Date(at)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

function structureKey(d: DashboardPayload, rec: SessionRecord | undefined): string {
  return JSON.stringify({
    wide: isGlobalLayout,
    msg: canSendMessage,
    selectedId,
    sidecar: d.sidecarAlive,
    settings: d.settings,
    sessionIds: d.sessions.map(x => `${x.conversationId}:${x.title}:${x.run.paused}:${x.run.coldConfirmUntil > nowMs()}`),
    logLen: d.log.length,
    logTop: d.log[0]?.at ?? 0,
    hasRec: Boolean(rec && rec.snap.lastAt > 0),
    paused: rec?.run.paused ?? false,
    phase: rec?.run.phase ?? 'idle',
    cold: rec ? !rec.run.isWorking && remainingMs(nowMs(), d.settings, rec.snap) <= 0 : false,
  })
}

function isEditingText(): boolean {
  const el = document.activeElement
  if (!el) return false
  const tag = el.tagName
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT'
}

function renderFeedback(): void {
  const el = document.getElementById('feedback-slot')
  if (!el) return
  if (!feedbackMsg) {
    el.innerHTML = ''
    return
  }
  el.innerHTML = `<div class="feedback-banner">${escapeHtml(feedbackMsg)}</div>`
}

function updateLiveClocks(): void {
  if (!dash) return
  const now = nowMs()
  const s = dash.settings
  const rec = activeSession()
  const vis = computeVisual(rec, s, now)

  const dot = document.getElementById('hero-dot')
  if (dot) dot.className = `dot ${vis.tone}`

  const headline = document.getElementById('hero-headline')
  if (headline) headline.textContent = vis.headline

  const clock = document.getElementById('hero-clock')
  if (clock) {
    clock.className = `clock-pill tabular ${vis.tone}`
    clock.textContent = vis.clockText
  }

  const bar = document.getElementById('hero-bar')
  if (bar) {
    bar.className = `bar-fill ${vis.tone}`
    bar.style.width = `${vis.fillPct.toFixed(1)}%`
  }

  const metaMain = document.getElementById('hero-meta-main')
  if (metaMain) metaMain.textContent = vis.metaMain

  const metaSub = document.getElementById('hero-meta-sub')
  if (metaSub) metaSub.textContent = vis.metaSub

  const beforeNotes = document.getElementById('before-notes')
  if (beforeNotes) beforeNotes.innerHTML = buildBeforeNotesHtml(rec, s, now, dash.sidecarAlive)

  const cacheNotes = document.getElementById('cache-notes')
  if (cacheNotes) cacheNotes.innerHTML = buildCacheNotesHtml(rec, s)

  // Update per-session mini timers in wide global mode.
  for (const item of dash.sessions) {
    const badge = document.getElementById(`sess-clock-${item.conversationId}`)
    const sDot = document.getElementById(`sess-dot-${item.conversationId}`)
    if (!badge && !sDot) continue
    const iv = computeVisual(item, s, now)
    if (badge) {
      badge.className = `clock-pill tabular ${iv.tone}`
      badge.textContent = iv.clockText
    }
    if (sDot) sDot.className = `dot ${iv.tone}`
  }
}

function buildBeforeNotesHtml(
  rec: SessionRecord | undefined,
  s: CacheSettings,
  now: number,
  sidecarAlive: boolean,
): string {
  const lines: string[] = []
  if (rec && rec.snap.lastAt > 0) {
    const ttl = ttlMs(s, rec.snap)
    const lead = leadMs(s, ttl)
    const left = remainingMs(now, s, rec.snap)
    const tokens = prefixTokens(rec.snap)
    const actionIn = Math.max(0, left - lead)

    if (rec.run.paused) {
      lines.push('Actions are paused for this session.')
    } else if (rec.run.isWorking) {
      lines.push('Agent is currently responding; timer starts after its reply.')
    } else if (rec.run.phase === 'handed-off') {
      lines.push(
        left <= 0
          ? `Handed off via /${escapeHtml(s.skill)} · ${rec.snap.family === 'gemini' ? `idle window elapsed ${fmtAgo(-left)}` : `cache expired ${fmtAgo(-left)}`}.`
          : `Already handed off via /${escapeHtml(s.skill)}. Send a new message to arm the next stretch.`,
      )
    } else if (left <= 0) {
      lines.push(
        rec.snap.family === 'gemini'
          ? `Idle window elapsed ${fmtAgo(-left)}.`
          : `Cache expired ${fmtAgo(-left)}.`,
      )
    } else if (s.mode === 'handoff' && tokens < s.minTokens) {
      lines.push(`Below ${fmtTokens(s.minTokens)} skip threshold — will notify instead of running /${escapeHtml(s.skill)}.`)
    } else if (s.mode === 'handoff') {
      lines.push(
        actionIn > 0
          ? `Runs /${escapeHtml(s.skill)} in ${fmtSpan(actionIn)}.`
          : `Handoff window reached.`,
      )
    } else {
      lines.push(
        actionIn > 0
          ? `Notifies you in ${fmtSpan(actionIn)}.`
          : `Notification window reached.`,
      )
    }

    const hitPct = Math.round(hitRate(rec.snap) * 100)
    lines.push(`This session: ${fmtTokens(tokens)} tokens (${hitPct}% cached).`)
  }

  if (s.mode === 'handoff') {
    lines.push(
      sidecarAlive
        ? `<span class="dim">Background sidecar: active — unattended /${escapeHtml(s.skill)} ready.</span>`
        : `<span class="dim">Background sidecar: off — you will get OS alerts; enable the sidecar for unattended /${escapeHtml(s.skill)}.</span>`,
    )
  }

  return lines.map(l => `<div>${l}</div>`).join('')
}

function buildCacheNotesHtml(rec: SessionRecord | undefined, s: CacheSettings): string {
  const lines: string[] = []
  if (rec && rec.snap.lastAt > 0) {
    const ttl = ttlMs(s, rec.snap)
    if (s.ttl === 'auto') {
      lines.push(`Detected: ${fmtTtl(rec.snap.autoTtlMs)} (${escapeHtml(rec.snap.autoTtlSource)}).`)
    }
    if (rec.snap.family === 'gemini') {
      const obs: string[] = []
      if (rec.snap.maxHitGapMs > 0) obs.push(`longest hit gap ${fmtSpan(rec.snap.maxHitGapMs)}`)
      if (rec.snap.evictions > 0) obs.push(`${rec.snap.evictions} observed miss${rec.snap.evictions === 1 ? '' : 'es'}`)
      lines.push(
        `Gemini implicit cache has no fixed server TTL (best-effort up to 24 h, no write surcharge)${obs.length ? ` · ${obs.join(', ')}` : ''}.`,
      )
    } else {
      const mult = coldMultiple(rec.snap, ttl)
      const tokens = prefixTokens(rec.snap)
      lines.push(`Cold send of ${fmtTokens(tokens)} tokens: ${mult.note}.`)
    }
  } else {
    lines.push('Auto uses 5 min for Claude (switches to 1 h if a hit survives > 5 min) and a 15 min advisory window for Gemini implicit caching.')
  }

  if (s.guard) {
    lines.push(
      `<span class="dim">Ask first: PreInvocation hook blocks the first message into a cold session (&ge; ${fmtTokens(s.minTokens)} tokens). Resend within 60 s or click Allow cold send to proceed.</span>`,
    )
  }

  return lines.map(l => `<div>${l}</div>`).join('')
}

function renderIfChanged(force = false): void {
  if (!dash) return
  const rec = activeSession()
  const key = structureKey(dash, rec)
  if (!force && (key === lastStructureKey || isEditingText())) {
    updateLiveClocks()
    return
  }
  lastStructureKey = key
  renderFull(dash, rec)
}

function renderFull(d: DashboardPayload, rec: SessionRecord | undefined): void {
  const root = document.getElementById('root')
  if (!root) return

  const now = nowMs()
  const s = d.settings
  const vis = computeVisual(rec, s, now)
  const coldAllowActive = rec ? now < rec.run.coldConfirmUntil : false

  const sessionOptionsHtml = d.sessions
    .map(item => {
      const tok = fmtTokens(prefixTokens(item.snap))
      const label = `${shortSessionName(item)} (${tok})`
      const sel = item.conversationId === rec?.conversationId ? ' selected' : ''
      return `<option value="${escapeHtml(item.conversationId)}"${sel}>${escapeHtml(label)}</option>`
    })
    .join('')

  const sessionsSidebarHtml = isGlobalLayout
    ? `<div class="sessions-panel">
        <div class="section-title">
          <span>Recent sessions (${d.sessions.length})</span>
          <span class="pill-badge ${d.sidecarAlive ? 'ok' : ''}">${d.sidecarAlive ? 'Sidecar on' : 'MCP monitor'}</span>
        </div>
        ${
          d.sessions.length === 0
            ? `<div class="empty-state">No Antigravity transcripts detected yet. Send a message in any conversation to begin tracking.</div>`
            : d.sessions
                .map(item => {
                  const iv = computeVisual(item, s, now)
                  const active = item.conversationId === rec?.conversationId ? ' selected' : ''
                  const tok = fmtTokens(prefixTokens(item.snap))
                  const hitPct = Math.round(hitRate(item.snap) * 100)
                  return `<button class="session-card${active}" data-select-session="${escapeHtml(item.conversationId)}">
                    <div class="session-card-head">
                      <div class="session-card-title">
                        <span id="sess-dot-${escapeHtml(item.conversationId)}" class="dot ${iv.tone}"></span>
                        <span>${escapeHtml(shortSessionName(item))}</span>
                      </div>
                      <span id="sess-clock-${escapeHtml(item.conversationId)}" class="clock-pill tabular ${iv.tone}">${escapeHtml(iv.clockText)}</span>
                    </div>
                    <div class="session-card-meta tabular">${escapeHtml(fmtModel(item.snap.model))} · ${tok} tokens · ${hitPct}% hit</div>
                  </button>`
                })
                .join('')
        }
      </div>`
    : ''

  const compactSwitcherHtml =
    !isGlobalLayout && d.sessions.length > 1
      ? `<div class="session-bar">
          <label for="session-picker">Session</label>
          <select id="session-picker" class="session-select">${sessionOptionsHtml}</select>
        </div>`
      : ''

  const handoffGroupHtml =
    s.mode === 'handoff'
      ? `<div class="section">
          <div class="section-title">Handoff</div>
          <div class="card">
            <div class="row">
              <div class="row-label">Skill</div>
              <div class="row-control">
                <input id="ctrl-skill" class="ctrl" type="text" value="${escapeHtml(s.skill)}" placeholder="handoff" />
              </div>
            </div>
            <div class="row">
              <div class="row-label">Afterwards</div>
              <div class="row-control">
                <div class="segmented" data-seg="afterHandoff">
                  <button data-val="stay" class="${s.afterHandoff === 'stay' ? 'active' : ''}">Keep session</button>
                  <button data-val="new-session" class="${s.afterHandoff === 'new-session' ? 'active' : ''}">New session</button>
                </div>
              </div>
            </div>
            <div class="row top">
              <div class="row-label">Instructions</div>
              <div class="row-control" style="flex-direction:column;align-items:stretch;">
                <textarea id="ctrl-skill-args" class="ctrl" placeholder="What /${escapeHtml(s.skill)} should do">${escapeHtml(s.skillArgs)}</textarea>
                <div style="display:flex;justify-content:flex-end;">
                  <button id="btn-save-handoff" class="btn">Save instructions</button>
                </div>
              </div>
            </div>
          </div>
        </div>`
      : ''

  const logHtml =
    d.log.length === 0
      ? `<div class="notes"><div class="dim">No events recorded yet.</div></div>`
      : `<div class="card"><div class="log-list">${d.log
          .slice(0, 15)
          .map(
            entry => `<div class="log-item">
              <span class="log-time tabular">${fmtLogClock(entry.at)}</span>
              <span class="log-kind-${escapeHtml(entry.kind)}">${escapeHtml(entry.text)}</span>
            </div>`,
          )
          .join('')}</div></div>`

  const leadOptions = [120, 180, 300, 600]
  const minTokOptions = [0, 10_000, 20_000, 50_000, 100_000]

  root.innerHTML = `
    <div class="layout ${isGlobalLayout ? 'wide' : ''}">
      ${sessionsSidebarHtml}
      <div class="main-col">
        <div class="hero">
          ${compactSwitcherHtml}
          <div class="hero-top">
            <div class="status-head">
              <span id="hero-dot" class="dot ${vis.tone}"></span>
              <span id="hero-headline" class="status-title">${escapeHtml(vis.headline)}</span>
            </div>
            <span id="hero-clock" class="clock-pill tabular ${vis.tone}">${escapeHtml(vis.clockText)}</span>
          </div>
          <div class="bar-track">
            <div id="hero-bar" class="bar-fill ${vis.tone}" style="width:${vis.fillPct.toFixed(1)}%"></div>
          </div>
          <div class="meta-lines">
            <div id="hero-meta-main" class="meta-main tabular">${escapeHtml(vis.metaMain)}</div>
            <div id="hero-meta-sub" class="meta-sub tabular">${escapeHtml(vis.metaSub)}</div>
          </div>
          <div class="actions-row">
            ${
              canSendMessage
                ? `<button id="btn-handoff" class="btn primary">Run /${escapeHtml(s.skill)}</button>
                   <button id="btn-new-session" class="btn">New session</button>`
                : ''
            }
            ${
              rec
                ? `<button id="btn-pause" class="btn">${rec.run.paused ? 'Resume' : 'Pause'}</button>`
                : ''
            }
            ${
              rec && vis.isCold && s.guard
                ? `<button id="btn-allow-cold" class="btn warn-btn">${coldAllowActive ? 'Cold send allowed' : 'Allow cold send'}</button>`
                : ''
            }
          </div>
          <div id="feedback-slot">${feedbackMsg ? `<div class="feedback-banner">${escapeHtml(feedbackMsg)}</div>` : ''}</div>
        </div>

        <div class="section">
          <div class="section-title">Before it expires</div>
          <div class="card">
            <div class="row">
              <div class="row-label">Action</div>
              <div class="row-control">
                <div class="segmented" data-seg="mode">
                  <button data-val="notify" class="${s.mode === 'notify' ? 'active' : ''}">Notify</button>
                  <button data-val="handoff" class="${s.mode === 'handoff' ? 'active' : ''}">Hand off</button>
                </div>
              </div>
            </div>
            <div class="row">
              <div class="row-label">When</div>
              <div class="row-control">
                <select id="ctrl-lead" class="ctrl">
                  ${leadOptions
                    .map(
                      sec =>
                        `<option value="${sec}"${s.leadSec === sec ? ' selected' : ''}>${fmtDurationSec(sec)} before</option>`,
                    )
                    .join('')}
                </select>
              </div>
            </div>
            <div class="row">
              <div class="row-label">Skip below</div>
              <div class="row-control">
                <select id="ctrl-min-tokens" class="ctrl">
                  ${minTokOptions
                    .map(
                      n =>
                        `<option value="${n}"${s.minTokens === n ? ' selected' : ''}>${n === 0 ? 'Off (0)' : `${fmtTokens(n)} tokens`}</option>`,
                    )
                    .join('')}
                </select>
              </div>
            </div>
          </div>
          <div id="before-notes" class="notes">${buildBeforeNotesHtml(rec, s, now, d.sidecarAlive)}</div>
        </div>

        ${handoffGroupHtml}

        <div class="section">
          <div class="section-title">Cache</div>
          <div class="card">
            <div class="row">
              <div class="row-label">Lifetime</div>
              <div class="row-control">
                <div class="segmented" data-seg="ttl">
                  ${(['auto', '5m', '15m', '1h'] as CacheTtlChoice[])
                    .map(v => {
                      const label = v === 'auto' ? 'Auto' : v === '1h' ? '1 hour' : v.replace('m', ' min')
                      return `<button data-val="${v}" class="${s.ttl === v ? 'active' : ''}">${label}</button>`
                    })
                    .join('')}
                </div>
              </div>
            </div>
            <div class="row">
              <div class="row-label">After expiry</div>
              <div class="row-control">
                <div class="segmented" data-seg="guard">
                  <button data-val="false" class="${!s.guard ? 'active' : ''}">Just send</button>
                  <button data-val="true" class="${s.guard ? 'active' : ''}">Ask first</button>
                </div>
              </div>
            </div>
            <div class="row">
              <div class="row-label">System alerts</div>
              <div class="row-control">
                <div class="segmented" data-seg="systemNotify">
                  <button data-val="false" class="${!s.systemNotify ? 'active' : ''}">Off</button>
                  <button data-val="true" class="${s.systemNotify ? 'active' : ''}">On</button>
                </div>
                <button id="btn-test-notify" class="btn ghost">Test</button>
              </div>
            </div>
            <div class="row">
              <div class="row-label">Inline banner</div>
              <div class="row-control">
                <div class="segmented" data-seg="inlineNotice">
                  <button data-val="false" class="${!s.inlineNotice ? 'active' : ''}">Off</button>
                  <button data-val="true" class="${s.inlineNotice ? 'active' : ''}">On</button>
                </div>
              </div>
            </div>
          </div>
          <div id="cache-notes" class="notes">${buildCacheNotesHtml(rec, s)}</div>
        </div>

        <div class="section">
          <div class="section-title">
            <span>Activity</span>
            ${d.log.length > 0 ? `<button id="btn-clear-log" class="btn ghost">Clear</button>` : ''}
          </div>
          ${logHtml}
        </div>

        <details class="note-fold">
          <summary>Why is there no Keep warm button?</summary>
          <p>Antigravity does not expose a silent prefix-fork API like Claude Code's <code>$.model.fork()</code>, so a synthetic ping would add visible turns to your conversation. For Gemini models, implicit context caching also does not guarantee retention on keep-alive pings.</p>
        </details>
      </div>
    </div>
  `

  wireEvents(root, d, rec)
}

async function savePatch(patch: Partial<CacheSettings>): Promise<void> {
  try {
    const res = await app.callServerTool({
      name: 'save_settings',
      arguments: { patch, conversationId: selectedId || undefined },
    })
    if (res.structuredContent) applyPayload(res.structuredContent)
  } catch (err) {
    showFeedback(`Could not save setting: ${err instanceof Error ? err.message : String(err)}`)
  }
}

async function runSessionAction(
  action: 'pause' | 'resume' | 'allow_cold' | 'mark_handoff' | 'clear_log' | 'test_notify',
): Promise<void> {
  try {
    const res = await app.callServerTool({
      name: 'session_action',
      arguments: { conversationId: selectedId || undefined, action },
    })
    if (res.structuredContent) applyPayload(res.structuredContent)
  } catch (err) {
    showFeedback(`Action failed: ${err instanceof Error ? err.message : String(err)}`)
  }
}

function wireEvents(root: HTMLElement, d: DashboardPayload, rec: SessionRecord | undefined): void {
  root.querySelectorAll<HTMLButtonElement>('[data-select-session]').forEach(btn => {
    btn.addEventListener('click', () => {
      selectedId = btn.dataset.selectSession ?? ''
      renderIfChanged(true)
    })
  })

  const picker = root.querySelector<HTMLSelectElement>('#session-picker')
  if (picker) {
    picker.addEventListener('change', () => {
      selectedId = picker.value
      renderIfChanged(true)
    })
  }

  root.querySelectorAll<HTMLElement>('.segmented').forEach(group => {
    const key = group.dataset.seg as keyof CacheSettings | undefined
    if (!key) return
    group.querySelectorAll<HTMLButtonElement>('button').forEach(btn => {
      btn.addEventListener('click', () => {
        const raw = btn.dataset.val ?? ''
        if (key === 'guard' || key === 'systemNotify' || key === 'inlineNotice') {
          void savePatch({ [key]: raw === 'true' })
        } else if (key === 'mode') {
          void savePatch({ mode: raw as CacheMode })
        } else if (key === 'ttl') {
          void savePatch({ ttl: raw as CacheTtlChoice })
        } else if (key === 'afterHandoff') {
          void savePatch({ afterHandoff: raw as AfterHandoff })
        }
      })
    })
  })

  const leadSel = root.querySelector<HTMLSelectElement>('#ctrl-lead')
  leadSel?.addEventListener('change', () => {
    void savePatch({ leadSec: Number(leadSel.value) })
  })

  const minTokSel = root.querySelector<HTMLSelectElement>('#ctrl-min-tokens')
  minTokSel?.addEventListener('change', () => {
    void savePatch({ minTokens: Number(minTokSel.value) })
  })

  const skillInput = root.querySelector<HTMLInputElement>('#ctrl-skill')
  const argsInput = root.querySelector<HTMLTextAreaElement>('#ctrl-skill-args')
  const saveHandoffBtn = root.querySelector<HTMLButtonElement>('#btn-save-handoff')

  const persistHandoffFields = () => {
    const patch: Partial<CacheSettings> = {}
    if (skillInput && skillInput.value.trim()) patch.skill = skillInput.value.trim().replace(/^\/+/, '')
    if (argsInput) patch.skillArgs = argsInput.value
    void savePatch(patch).then(() => showFeedback('Saved handoff settings.'))
  }

  skillInput?.addEventListener('change', persistHandoffFields)
  saveHandoffBtn?.addEventListener('click', persistHandoffFields)

  root.querySelector<HTMLButtonElement>('#btn-pause')?.addEventListener('click', () => {
    if (!rec) return
    void runSessionAction(rec.run.paused ? 'resume' : 'pause')
  })

  root.querySelector<HTMLButtonElement>('#btn-allow-cold')?.addEventListener('click', () => {
    void runSessionAction('allow_cold').then(() => showFeedback('Cold send allowed for the next 5 minutes.'))
  })

  root.querySelector<HTMLButtonElement>('#btn-test-notify')?.addEventListener('click', () => {
    void runSessionAction('test_notify').then(() => showFeedback('Sent a test OS notification.'))
  })

  root.querySelector<HTMLButtonElement>('#btn-clear-log')?.addEventListener('click', () => {
    void runSessionAction('clear_log')
  })

  root.querySelector<HTMLButtonElement>('#btn-handoff')?.addEventListener('click', async () => {
    const prompt = `/${d.settings.skill}${d.settings.skillArgs ? ` ${d.settings.skillArgs}` : ''}`
    try {
      await runSessionAction('mark_handoff')
      await app.sendMessage({
        role: 'user',
        content: [{ type: 'text', text: prompt }],
      })
      showFeedback(`Sent /${d.settings.skill} to the active conversation.`)
    } catch (err) {
      showFeedback(`Could not send /${d.settings.skill}: ${err instanceof Error ? err.message : String(err)}`)
    }
  })

  root.querySelector<HTMLButtonElement>('#btn-new-session')?.addEventListener('click', async () => {
    try {
      const result = await app.sendMessage({
        role: 'user',
        content: [
          {
            type: 'text',
            text: 'Read HANDOFF.md and continue from its Next Steps. Check the current project state before acting.',
          },
        ],
        _meta: {
          'com.google.antigravity/message': { target: 'new' },
        },
      } as Parameters<typeof app.sendMessage>[0])
      const meta = (result as { _meta?: Record<string, { conversationId?: string }> } | undefined)?._meta
      const newId = meta?.['com.google.antigravity/message']?.conversationId
      showFeedback(
        newId ? `Started fresh conversation (${newId.slice(0, 8)}).` : 'Started a fresh continuation conversation.',
      )
    } catch (err) {
      showFeedback(`Could not start a new session: ${err instanceof Error ? err.message : String(err)}`)
    }
  })
}

async function pollState(): Promise<void> {
  if (pollInFlight) return
  pollInFlight = true
  try {
    const res = await app.callServerTool({
      name: 'get_state',
      arguments: { conversationId: selectedId || undefined },
    })
    if (res.structuredContent) applyPayload(res.structuredContent)
  } catch {
    /* ignore transient poll errors while closing/reloading */
  } finally {
    pollInFlight = false
  }
}

function updateLayoutMode(): void {
  const nextWide = !canSendMessage || window.innerWidth >= 760
  if (nextWide !== isGlobalLayout) {
    isGlobalLayout = nextWide
    renderIfChanged(true)
  }
}

// Register handlers BEFORE connecting so no initial tool result or theme event is missed.
app.ontoolinput = params => {
  const args = params.arguments as { conversationId?: string } | undefined
  if (args?.conversationId) selectedId = args.conversationId
}

app.ontoolresult = result => {
  if (result.structuredContent) {
    applyPayload(result.structuredContent)
  }
}

app.onhostcontextchanged = ctx => {
  if (ctx.theme) applyTheme(ctx.theme)
  if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables)
}

window.addEventListener('resize', updateLayoutMode)

async function bootstrap(): Promise<void> {
  await app.connect()
  const ctx = app.getHostContext()
  if (ctx?.theme) applyTheme(ctx.theme)
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables)

  const caps = app.getHostCapabilities()
  canSendMessage = Boolean(caps?.message)
  isGlobalLayout = !canSendMessage || window.innerWidth >= 760

  // Fetch initial state immediately in case tool result arrived empty or before connect.
  await pollState()
  setInterval(updateLiveClocks, TICK_MS)
  setInterval(() => void pollState(), POLL_MS)
}

void bootstrap()

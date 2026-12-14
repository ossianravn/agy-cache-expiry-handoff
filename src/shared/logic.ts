// Pure domain logic: defaults, model family classification, TTL inference,
// before-expiry decisions, cost framing, and formatting.

import type {
  CacheLive,
  CacheLogEntry,
  CacheMode,
  CacheSettings,
  CacheSnapshot,
  CacheTtlChoice,
  ModelFamily,
  SessionRecord,
  SessionRun,
} from './types.js'

export const SEC = 1_000
export const MIN = 60 * SEC
export const TTL_5M = 5 * MIN
export const TTL_15M = 15 * MIN
export const TTL_1H = 60 * MIN

/** Earliest lead time before expiry (2 minutes). */
export const MIN_LEAD_SEC = 120

/** How long a two-step cold-send confirmation remains valid after blocking once. */
export const COLD_CONFIRM_WINDOW_MS = 60 * SEC

/** Consider the sidecar active if it beat within this window. */
export const SIDECAR_ALIVE_MS = 20 * SEC

export const DEFAULT_SETTINGS: CacheSettings = {
  mode: 'notify',
  leadSec: MIN_LEAD_SEC,
  minTokens: 20_000,
  skill: 'handoff',
  skillArgs: 'The prompt cache is about to expire. Write the handoff now so a fresh session can continue this work.',
  afterHandoff: 'stay',
  ttl: 'auto',
  guard: false,
  systemNotify: true,
  inlineNotice: true,
}

export const EMPTY_SNAP: CacheSnapshot = {
  lastAt: 0,
  read: 0,
  fresh: 0,
  output: 0,
  model: '',
  family: 'other',
  autoTtlMs: TTL_5M,
  autoTtlSource: 'default',
  evictions: 0,
  maxHitGapMs: 0,
  minMissGapMs: 0,
}

export const IDLE_RUN: SessionRun = {
  armed: false,
  activeSince: 0,
  isWorking: false,
  paused: false,
  notifiedFor: 0,
  expiredFor: 0,
  handoffTriggeredFor: 0,
  handoffPending: false,
  handoffRequestedAt: 0,
  coldConfirmUntil: 0,
  pendingInlineNotice: '',
  phase: 'idle',
}

export const MODES: readonly { value: CacheMode; label: string }[] = [
  { value: 'notify', label: 'Notify' },
  { value: 'handoff', label: 'Hand off' },
]

const MODE_VALUES = new Set<string>(['notify', 'handoff'])
const TTL_VALUES = new Set<string>(['auto', '5m', '15m', '1h'])

const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)

export function classifyModel(model: string): ModelFamily {
  const m = model.trim().toLowerCase()
  if (!m) return 'other'
  if (/(claude|sonnet|opus|haiku)/i.test(m)) return 'claude'
  if (/gemini/i.test(m)) return 'gemini'
  return 'other'
}

export function isHandoffCommand(text: string, skill: string): boolean {
  const cleanSkill = skill.trim().replace(/^\/+/, '').toLowerCase()
  if (!cleanSkill) return false
  const trimmed = text.trim().toLowerCase()
  const prefix = `/${cleanSkill}`
  if (!trimmed.startsWith(prefix)) return false
  const next = trimmed[prefix.length]
  return next === undefined || /\s/.test(next)
}

export function normalizeSettings(raw: unknown): CacheSettings {
  const s: CacheSettings = { ...DEFAULT_SETTINGS }
  if (raw === null || typeof raw !== 'object') return s
  const r = raw as Record<string, unknown>
  if (typeof r.mode === 'string' && MODE_VALUES.has(r.mode)) s.mode = r.mode as CacheMode
  if (isNum(r.leadSec)) s.leadSec = Math.min(Math.max(Math.round(r.leadSec), MIN_LEAD_SEC), 30 * 60)
  if (isNum(r.minTokens)) s.minTokens = Math.max(0, Math.round(r.minTokens))
  if (typeof r.skill === 'string' && r.skill.trim()) s.skill = r.skill.trim().replace(/^\/+/, '')
  if (typeof r.skillArgs === 'string') s.skillArgs = r.skillArgs.slice(0, 600)
  if (r.afterHandoff === 'stay' || r.afterHandoff === 'new-session') s.afterHandoff = r.afterHandoff
  if (typeof r.ttl === 'string' && TTL_VALUES.has(r.ttl)) s.ttl = r.ttl as CacheTtlChoice
  if (typeof r.guard === 'boolean') s.guard = r.guard
  if (typeof r.systemNotify === 'boolean') s.systemNotify = r.systemNotify
  if (typeof r.inlineNotice === 'boolean') s.inlineNotice = r.inlineNotice
  return s
}

export function prefixTokens(snap: Pick<CacheSnapshot, 'read' | 'fresh'>): number {
  return Math.max(0, snap.read) + Math.max(0, snap.fresh)
}

export function hitRate(snap: Pick<CacheSnapshot, 'read' | 'fresh'>): number {
  const total = prefixTokens(snap)
  return total > 0 ? snap.read / total : 0
}

export function defaultAutoTtl(family: ModelFamily): { ms: number; source: string } {
  if (family === 'gemini') {
    return { ms: TTL_15M, source: 'implicit cache (advisory window)' }
  }
  if (family === 'claude') {
    return { ms: TTL_5M, source: 'default (5 min until 1h hit observed)' }
  }
  return { ms: TTL_5M, source: 'default' }
}

export function ttlMs(s: CacheSettings, snap: CacheSnapshot): number {
  if (s.ttl === '5m') return TTL_5M
  if (s.ttl === '15m') return TTL_15M
  if (s.ttl === '1h') return TTL_1H
  return snap.autoTtlMs > 0 ? snap.autoTtlMs : defaultAutoTtl(snap.family).ms
}

export function ttlSource(s: CacheSettings, snap: CacheSnapshot): string {
  if (s.ttl !== 'auto') {
    return snap.family === 'gemini' ? 'advisory window set by you' : 'set by you'
  }
  return snap.autoTtlSource || defaultAutoTtl(snap.family).source
}

export function leadMs(s: CacheSettings, ttl: number): number {
  return Math.min(Math.max(s.leadSec, MIN_LEAD_SEC) * SEC, Math.max(30 * SEC, ttl - 30 * SEC))
}

export function remainingMs(now: number, s: CacheSettings, snap: CacheSnapshot): number {
  if (snap.lastAt <= 0) return 0
  return snap.lastAt + ttlMs(s, snap) - now
}

export function idleMs(now: number, snap: CacheSnapshot): number {
  if (snap.lastAt <= 0) return 0
  return Math.max(0, now - snap.lastAt)
}

export type StepObservation = {
  at: number
  model: string
  read: number
  fresh: number
  output: number
}

/**
 * Reconstructs a CacheSnapshot from a chronologically ordered sequence of
 * PLANNER_RESPONSE steps, empirically inferring cache TTL / retention and evictions.
 */
export function buildSnapshotFromSteps(steps: readonly StepObservation[]): CacheSnapshot {
  if (steps.length === 0) return { ...EMPTY_SNAP }

  let evictions = 0
  let maxHitGapMs = 0
  let minMissGapMs = 0
  let observedClaudeTtlMs = 0
  let observedClaudeSource = ''

  for (let i = 1; i < steps.length; i++) {
    const prev = steps[i - 1]!
    const cur = steps[i]!
    const gap = cur.at - prev.at
    if (gap <= 0) continue

    const prevTotal = prev.read + prev.fresh
    const curTotal = cur.read + cur.fresh
    const sameModel = prev.model !== '' && prev.model === cur.model
    const family = classifyModel(cur.model)

    // Strong hit: meaningful cache read (> 2k tokens) and at least 50% of previous prefix.
    const isHit = cur.read >= 2048 && (prevTotal === 0 || cur.read >= 0.5 * prevTotal)
    // Cold miss: same model, substantial prior context (> 8k), same-or-larger total prompt, < 10% read.
    const isColdMiss =
      sameModel &&
      prevTotal >= 8192 &&
      curTotal >= 0.75 * prevTotal &&
      cur.read < 0.1 * prevTotal

    if (isHit && gap > maxHitGapMs) {
      maxHitGapMs = gap
    }
    if (isColdMiss) {
      evictions += 1
      // Only treat misses after a genuine idle gap (>= 2 min) as TTL/idle evictions;
      // shorter mid-turn gaps are transient replica/routing misses.
      if (gap >= 2 * MIN && (minMissGapMs === 0 || gap < minMissGapMs)) {
        minMissGapMs = gap
      }
    }

    if (family === 'claude') {
      if (gap > TTL_5M + 20 * SEC && isHit) {
        observedClaudeTtlMs = TTL_1H
        observedClaudeSource = `observed (hit after ${fmtSpan(gap)})`
      } else if (
        observedClaudeTtlMs !== TTL_1H &&
        gap > TTL_5M + 20 * SEC &&
        gap < 55 * MIN &&
        isColdMiss
      ) {
        observedClaudeTtlMs = TTL_5M
        observedClaudeSource = `observed (missed after ${fmtSpan(gap)})`
      }
    }
  }

  const last = steps[steps.length - 1]!
  const family = classifyModel(last.model)

  let autoTtlMs: number
  let autoTtlSource: string

  if (family === 'claude') {
    if (observedClaudeTtlMs > 0) {
      autoTtlMs = observedClaudeTtlMs
      autoTtlSource = observedClaudeSource
    } else {
      const def = defaultAutoTtl('claude')
      autoTtlMs = def.ms
      autoTtlSource = def.source
    }
  } else if (family === 'gemini') {
    if (minMissGapMs > 0 && minMissGapMs < TTL_15M) {
      // Snap advisory window to shortest observed idle eviction (< 15m), floored at 5m.
      autoTtlMs = Math.max(TTL_5M, Math.round(minMissGapMs / MIN) * MIN)
      autoTtlSource = `implicit cache (evicted after ${fmtSpan(minMissGapMs)})`
    } else if (maxHitGapMs > TTL_15M) {
      const cap = minMissGapMs > TTL_15M ? Math.min(TTL_1H, minMissGapMs) : TTL_1H
      autoTtlMs = Math.min(cap, Math.round(maxHitGapMs / MIN) * MIN)
      autoTtlSource = `implicit cache (hit after ${fmtSpan(maxHitGapMs)})`
    } else {
      const def = defaultAutoTtl('gemini')
      autoTtlMs = def.ms
      autoTtlSource = def.source
    }
  } else {
    const def = defaultAutoTtl(family)
    autoTtlMs = def.ms
    autoTtlSource = def.source
  }

  return {
    lastAt: last.at,
    read: last.read,
    fresh: last.fresh,
    output: last.output,
    model: last.model,
    family,
    autoTtlMs,
    autoTtlSource,
    evictions,
    maxHitGapMs,
    minMissGapMs,
  }
}

export type Decision =
  | { kind: 'none' }
  | { kind: 'notify'; reason: 'lead' | 'small' }
  | { kind: 'handoff' }
  | { kind: 'expired' }

/**
 * Decides what action (if any) should fire right now for a session.
 * Runs periodically in the background monitor / sidecar.
 */
export function decide(now: number, s: CacheSettings, snap: CacheSnapshot, run: SessionRun): Decision {
  if (snap.lastAt <= 0 || run.paused || run.isWorking || run.handoffPending) return { kind: 'none' }
  if (run.phase === 'handed-off') return { kind: 'none' }

  const ttl = ttlMs(s, snap)
  const left = snap.lastAt + ttl - now

  if (left <= 0) {
    if (run.expiredFor === snap.lastAt) return { kind: 'none' }
    // Don't alert on ancient sessions discovered hours later (e.g. from yesterday).
    if (now - (snap.lastAt + ttl) > 30 * MIN && !run.armed) return { kind: 'none' }
    return { kind: 'expired' }
  }

  if (!run.armed) return { kind: 'none' }
  if (left > leadMs(s, ttl)) return { kind: 'none' }
  if (run.activeSince > 0 && snap.lastAt < run.activeSince) return { kind: 'none' }

  const isSmall = prefixTokens(snap) < s.minTokens

  if (s.mode === 'handoff' && !isSmall) {
    if (run.handoffTriggeredFor === snap.lastAt) return { kind: 'none' }
    return { kind: 'handoff' }
  }

  if (run.notifiedFor === snap.lastAt) return { kind: 'none' }
  return { kind: 'notify', reason: isSmall && s.mode === 'handoff' ? 'small' : 'lead' }
}

/** Whether a user prompt should be caught by the two-step PreInvocation cold-send guard. */
export function shouldGuardColdSend(
  now: number,
  s: CacheSettings,
  snap: CacheSnapshot,
  run: SessionRun,
  userInput: string,
): boolean {
  if (!s.guard || run.paused || run.handoffPending) return false
  if (snap.lastAt <= 0) return false
  if (now < run.coldConfirmUntil) return false

  // Never block slash commands (/compact, /handoff, /cache-expiry, /btw, etc.).
  const trimmed = userInput.trim()
  if (trimmed.startsWith('/')) return false

  const tokens = prefixTokens(snap)
  if (tokens < Math.max(s.minTokens, 1)) return false

  return remainingMs(now, s, snap) <= 0
}

/** Estimated rewrite cost ratio compared to a warm cache read. */
export function coldMultiple(snap: CacheSnapshot, ttl: number): { ratio: string; note: string } {
  if (snap.family === 'claude') {
    const mult = ttl >= TTL_1H ? '20×' : '12.5×'
    return {
      ratio: mult,
      note: `rewriting cold costs ~${mult} a warm cache read`,
    }
  }
  if (snap.family === 'gemini') {
    return {
      ratio: '10–20×',
      note: 'an implicit cache miss pays 1× standard input instead of discounted cache read (~90–95% off)',
    }
  }
  return {
    ratio: '10×',
    note: 'a cold prompt reprocesses the full context without a cache discount',
  }
}

export function toLiveRecord(
  s: CacheSettings,
  rec: SessionRecord,
  now: number,
): CacheLive {
  const ttl = ttlMs(s, rec.snap)
  return {
    v: 1,
    surface: 'antigravity',
    conversationId: rec.conversationId,
    title: rec.title,
    cwd: rec.cwd,
    model: rec.snap.model,
    family: rec.snap.family,
    tokens: prefixTokens(rec.snap),
    hit: Math.round(hitRate(rec.snap) * 1000) / 1000,
    lastAt: rec.snap.lastAt,
    ttlMs: ttl,
    ttlSource: ttlSource(s, rec.snap),
    expiresAt: rec.snap.lastAt > 0 ? rec.snap.lastAt + ttl : 0,
    mode: s.mode,
    phase: rec.run.phase,
    paused: rec.run.paused,
    working: rec.run.isWorking,
    updatedAt: now,
  }
}

export function pushLog(list: readonly CacheLogEntry[], entry: CacheLogEntry): CacheLogEntry[] {
  return [entry, ...list].slice(0, 50)
}

// ---------- human formatting ----------

export function fmtModel(model: string): string {
  const m = model.trim()
  if (!m) return 'Unknown model'

  // Claude IDs like claude-opus-5-5-thinking or claude-sonnet-4-5
  const claude = /^claude-([a-z]+)-(\d+)(?:[-.](\d+))?/i.exec(m)
  if (claude) {
    const [, family = '', major = '', minor] = claude
    const cap = family.charAt(0).toUpperCase() + family.slice(1).toLowerCase()
    return `Claude ${cap} ${major}${minor ? `.${minor}` : ''}`
  }

  // Gemini IDs: clean title case
  if (/^gemini-/i.test(m)) {
    return m
      .split('-')
      .map(part => {
        if (/^\d/.test(part)) return part
        if (part.toLowerCase() === 'xhigh') return '(Extra)'
        if (/^(low|medium|high)$/i.test(part)) {
          return `(${part.charAt(0).toUpperCase()}${part.slice(1).toLowerCase()})`
        }
        return part.charAt(0).toUpperCase() + part.slice(1).toLowerCase()
      })
      .join(' ')
  }

  return m
}

export function fmtTokens(n: number): string {
  if (n >= 999_500) return `${(n / 1_000_000).toFixed(n >= 10_000_000 ? 0 : 1)}M`
  if (n >= 1_000) return `${Math.round(n / 1_000)}k`
  return String(Math.round(n))
}

export function fmtClock(ms: number): string {
  const total = Math.max(0, Math.ceil(ms / 1000))
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const sec = String(total % 60).padStart(2, '0')
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${sec}` : `${m}:${sec}`
}

export function fmtSpan(ms: number): string {
  const m = Math.max(1, Math.round(ms / MIN))
  if (m < 60) return `${m} min`
  const h = Math.floor(m / 60)
  return m % 60 ? `${h} h ${m % 60} min` : `${h} h`
}

export function fmtAgo(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000))
  if (s < 45) return 'just now'
  const m = Math.round(s / 60)
  if (m < 60) return `${m}m ago`
  const h = Math.floor(m / 60)
  const remM = m % 60
  if (h < 24) return remM ? `${h}h ${remM}m ago` : `${h}h ago`
  const d = Math.floor(h / 24)
  return `${d}d ago`
}

export function fmtTtl(ms: number): string {
  if (ms >= TTL_1H) return '1 hour'
  return `${Math.round(ms / MIN)} min`
}

export function fmtTtlShort(ms: number): string {
  if (ms >= TTL_1H) return '1h'
  return `${Math.round(ms / MIN)}m`
}

export function fmtDurationSec(sec: number): string {
  if (sec < 60) return `${sec} s`
  const m = sec / 60
  if (m < 60) return `${Number.isInteger(m) ? m : m.toFixed(1)} min`
  const h = m / 60
  return `${Number.isInteger(h) ? h : h.toFixed(1)} h`
}

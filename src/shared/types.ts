// Shared data contracts for agy-cache-expiry-handoff.

export type CacheMode = 'notify' | 'handoff'

export type CacheTtlChoice = 'auto' | '5m' | '15m' | '1h'

export type ModelFamily = 'claude' | 'gemini' | 'other'

export type AfterHandoff = 'stay' | 'new-session'

export type CacheSettings = {
  mode: CacheMode
  /** Seconds before expiry / reminder window when the action runs. */
  leadSec: number
  /** Contexts smaller than this are not auto-handed-off or cold-guarded. */
  minTokens: number
  /** Slash command / skill run by handoff, without leading slash. */
  skill: string
  /** Instructions appended after `/<skill>`. */
  skillArgs: string
  /** What to do after the handoff turn finishes. */
  afterHandoff: AfterHandoff
  /** Cache lifetime or advisory idle window. */
  ttl: CacheTtlChoice
  /** Two-step cold-send guard in PreInvocation hook. */
  guard: boolean
  /** Native OS notifications (Windows toast, macOS, Linux). */
  systemNotify: boolean
  /** Inject a user-only inline markdown banner on PreInvocation when returning after expiry. */
  inlineNotice: boolean
}

export type CacheSnapshot = {
  /** Epoch ms of the last PLANNER_RESPONSE that touched the cache; 0 before any. */
  lastAt: number
  /** Cached input tokens read (`cache_read_tokens`). */
  read: number
  /** Uncached input tokens (`input_tokens`). */
  fresh: number
  /** Output tokens (`output_tokens`). */
  output: number
  /** Raw model identifier from transcript / hook. */
  model: string
  family: ModelFamily
  /** Detected or advisory lifetime/window in ms. */
  autoTtlMs: number
  /** Human-readable explanation of how autoTtlMs was determined. */
  autoTtlSource: string
  /** Number of observed cold misses on large context in this session. */
  evictions: number
  /** Longest idle gap (ms) observed that still produced a strong cache hit. */
  maxHitGapMs: number
  /** Shortest idle gap (ms) observed that produced a cold miss. */
  minMissGapMs: number
}

export type SessionPhase = 'idle' | 'notified' | 'handed-off' | 'expired'

export type SessionRun = {
  /** True after a user turn completes; disarmed once an action fires for that idle stretch. */
  armed: boolean
  /** Epoch ms of the last user prompt. */
  activeSince: number
  /** True while the agent is actively executing a turn. */
  isWorking: boolean
  /** Pauses alerts, auto-handoff, and cold-send guard for this session. */
  paused: boolean
  /** `lastAt` for which a before-expiry notification already fired. */
  notifiedFor: number
  /** `lastAt` for which expiry was already reported. */
  expiredFor: number
  /** `lastAt` for which handoff was already triggered. */
  handoffTriggeredFor: number
  /** True while a triggered handoff turn is still running. */
  handoffPending: boolean
  /** Epoch ms when the current/last handoff was requested (sidecar or UI panel). */
  handoffRequestedAt: number
  /** Epoch ms until which the PreInvocation cold-send guard lets a send pass. */
  coldConfirmUntil: number
  /** Pending one-shot user-only inline notice to show on next PreInvocation. */
  pendingInlineNotice: string
  phase: SessionPhase
}

export type CacheLogKind = 'handoff' | 'notify' | 'expired' | 'guard' | 'ttl' | 'error' | 'info'

export type CacheLogEntry = {
  at: number
  kind: CacheLogKind
  text: string
  conversationId?: string
}

export type SessionRecord = {
  conversationId: string
  title: string
  cwd: string
  transcriptPath: string
  snap: CacheSnapshot
  run: SessionRun
  /** Last parsed transcript file size/mtime to avoid redundant reparsing. */
  transcriptMtimeMs: number
  transcriptSize: number
  updatedAt: number
}

export type PluginStateFile = {
  version: 1
  settings: CacheSettings
  /** Most recently active conversation ID (from hooks or transcript mtime). */
  lastActiveId: string
  /** Last heartbeat (epoch ms) from the background sidecar daemon (0 if not running). */
  sidecarHeartbeatAt: number
  /** Last heartbeat (epoch ms) from the MCP server process. */
  serverHeartbeatAt: number
  sessions: Record<string, SessionRecord>
  log: CacheLogEntry[]
}

/** Companion-friendly per-session JSON snapshot (compatible in spirit with cc-cache-expiry-handoff). */
export type CacheLive = {
  v: 1
  surface: 'antigravity'
  conversationId: string
  title: string
  cwd: string
  model: string
  family: ModelFamily
  tokens: number
  hit: number
  lastAt: number
  ttlMs: number
  ttlSource: string
  expiresAt: number
  mode: CacheMode
  phase: SessionPhase
  paused: boolean
  working: boolean
  updatedAt: number
}

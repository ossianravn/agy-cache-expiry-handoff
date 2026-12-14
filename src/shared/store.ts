// Atomic JSON state store shared by hooks, MCP server, and optional sidecar.

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { DEFAULT_SETTINGS, EMPTY_SNAP, IDLE_RUN, isHandoffCommand, normalizeSettings, toLiveRecord } from './logic.js'
import { discoverRecentTranscripts, parseTranscriptFile, type ParsedTranscript } from './transcript.js'
import type { PluginStateFile, SessionRecord } from './types.js'

const MAX_SESSIONS = 30

export function resolveDataDir(): string {
  if (process.env.AGY_CACHE_EXPIRY_DIR) return process.env.AGY_CACHE_EXPIRY_DIR
  // Canonical shared path so hooks, MCP server, sidecar, and companion plugins see identical state.
  return path.join(os.homedir(), '.gemini', 'antigravity', 'cache-expiry-handoff')
}

export function stateFilePath(dataDir = resolveDataDir()): string {
  return path.join(dataDir, 'state.json')
}

export function emptyState(): PluginStateFile {
  return {
    version: 1,
    settings: { ...DEFAULT_SETTINGS },
    lastActiveId: '',
    sidecarHeartbeatAt: 0,
    serverHeartbeatAt: 0,
    sessions: {},
    log: [],
  }
}

export function emptySession(conversationId: string, transcriptPath = '', cwd = ''): SessionRecord {
  return {
    conversationId,
    title: '',
    cwd,
    transcriptPath,
    snap: { ...EMPTY_SNAP },
    run: { ...IDLE_RUN },
    transcriptMtimeMs: 0,
    transcriptSize: 0,
    updatedAt: Date.now(),
  }
}

export function readState(dataDir = resolveDataDir()): PluginStateFile {
  const file = stateFilePath(dataDir)
  try {
    const raw = fs.readFileSync(file, 'utf8')
    const parsed = JSON.parse(raw) as Partial<PluginStateFile>
    const base = emptyState()
    const sessions: Record<string, SessionRecord> = {}
    if (parsed.sessions && typeof parsed.sessions === 'object') {
      for (const [id, rec] of Object.entries(parsed.sessions)) {
        if (!rec || typeof rec !== 'object') continue
        sessions[id] = {
          ...emptySession(id),
          ...rec,
          conversationId: id,
          snap: { ...EMPTY_SNAP, ...(rec.snap ?? {}) },
          run: { ...IDLE_RUN, ...(rec.run ?? {}) },
        }
      }
    }
    return {
      ...base,
      settings: normalizeSettings(parsed.settings),
      lastActiveId: typeof parsed.lastActiveId === 'string' ? parsed.lastActiveId : '',
      sidecarHeartbeatAt: typeof parsed.sidecarHeartbeatAt === 'number' ? parsed.sidecarHeartbeatAt : 0,
      serverHeartbeatAt: typeof parsed.serverHeartbeatAt === 'number' ? parsed.serverHeartbeatAt : 0,
      sessions,
      log: Array.isArray(parsed.log) ? parsed.log.slice(0, 50) : [],
    }
  } catch {
    return emptyState()
  }
}

function renameWithRetry(tmp: string, target: string): void {
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      fs.renameSync(tmp, target)
      return
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code
      if (attempt < 4 && (code === 'EPERM' || code === 'EBUSY' || code === 'EACCES')) {
        // Brief synchronous backoff for Windows concurrent reader contention.
        const end = Date.now() + 15 * (attempt + 1)
        while (Date.now() < end) {
          /* spin */
        }
        continue
      }
      // Fallback: direct overwrite then cleanup tmp.
      try {
        fs.copyFileSync(tmp, target)
      } finally {
        try {
          fs.unlinkSync(tmp)
        } catch {
          /* ignore */
        }
      }
      return
    }
  }
}

export function writeState(state: PluginStateFile, dataDir = resolveDataDir()): void {
  fs.mkdirSync(dataDir, { recursive: true })

  // Prune to MAX_SESSIONS most recent sessions.
  const entries = Object.entries(state.sessions)
    .sort((a, b) => (b[1].snap.lastAt || b[1].updatedAt) - (a[1].snap.lastAt || a[1].updatedAt))
    .slice(0, MAX_SESSIONS)
  const pruned: PluginStateFile = {
    ...state,
    sessions: Object.fromEntries(entries),
    log: state.log.slice(0, 50),
  }

  const target = stateFilePath(dataDir)
  const tmp = path.join(dataDir, `state.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`)
  fs.writeFileSync(tmp, JSON.stringify(pruned, null, 2), 'utf8')
  renameWithRetry(tmp, target)
}

/**
 * Convenience read-modify-write helper.
 */
export function updateState(
  mutator: (state: PluginStateFile) => void,
  dataDir = resolveDataDir(),
): PluginStateFile {
  const state = readState(dataDir)
  mutator(state)
  writeState(state, dataDir)
  return state
}

export type TranscriptSyncResult = {
  changed: boolean
  parsed?: ParsedTranscript
}

/**
 * Refreshes a single SessionRecord from its transcript file if the file changed,
 * returning parsed trigger metadata so hooks can distinguish user vs handoff turns.
 */
export function syncSessionTranscriptDetailed(
  rec: SessionRecord,
  force = false,
  skill = DEFAULT_SETTINGS.skill,
  now = Date.now(),
): TranscriptSyncResult {
  if (!rec.transcriptPath) return { changed: false }
  let stat: fs.Stats
  try {
    stat = fs.statSync(rec.transcriptPath)
  } catch {
    return { changed: false }
  }
  if (!force && stat.mtimeMs === rec.transcriptMtimeMs && stat.size === rec.transcriptSize) {
    return { changed: false }
  }
  const parsed = parseTranscriptFile(rec.transcriptPath)
  if (!parsed) return { changed: false }

  const prevLastAt = rec.snap.lastAt
  rec.snap = parsed.snap
  if (parsed.title) rec.title = parsed.title
  rec.transcriptMtimeMs = parsed.mtimeMs
  rec.transcriptSize = parsed.size
  rec.updatedAt = Math.max(rec.updatedAt, parsed.mtimeMs)

  const latestTurnIsHandoff = isHandoffCommand(parsed.lastTriggerText, skill)
  const hasNewUserTurn =
    parsed.lastTriggerKind === 'user' &&
    !latestTurnIsHandoff &&
    parsed.lastUserAt > 0 &&
    parsed.lastUserAt > rec.run.activeSince

  // If a newer reply arrived (even without hooks firing), arm only for real non-handoff work.
  if (parsed.snap.lastAt > prevLastAt && parsed.snap.lastAt > 0) {
    if (latestTurnIsHandoff) {
      rec.run.armed = false
      rec.run.handoffTriggeredFor = Math.max(rec.run.handoffTriggeredFor, parsed.snap.lastAt)
      if (!rec.run.isWorking) {
        rec.run.phase = 'handed-off'
      }
    } else if (rec.run.handoffPending) {
      rec.run.armed = false
    } else if (rec.run.phase === 'handed-off') {
      if (hasNewUserTurn) {
        rec.run.activeSince = parsed.lastUserAt
        if (now - parsed.snap.lastAt < 2 * 60 * 60 * 1000) {
          rec.run.armed = true
        }
        rec.run.phase = 'idle'
      }
    } else {
      if (parsed.lastUserAt > rec.run.activeSince) {
        rec.run.activeSince = parsed.lastUserAt
      }
      if (now - parsed.snap.lastAt < 2 * 60 * 60 * 1000) {
        rec.run.armed = true
      }
      if (rec.run.phase === 'expired' || rec.run.phase === 'notified') {
        rec.run.phase = 'idle'
      }
    }
  }
  return { changed: true, parsed }
}

/**
 * Refreshes a single SessionRecord from its transcript file if the file changed.
 */
export function syncSessionTranscript(
  rec: SessionRecord,
  force = false,
  skill = DEFAULT_SETTINGS.skill,
  now = Date.now(),
): boolean {
  return syncSessionTranscriptDetailed(rec, force, skill, now).changed
}

/**
 * Scans Antigravity's brain directories and merges any recent sessions into state.
 */
export function syncAllTranscripts(state: PluginStateFile, now = Date.now()): boolean {
  let changed = false
  const skill = state.settings.skill
  const discovered = discoverRecentTranscripts(48 * 60 * 60 * 1000, MAX_SESSIONS, now)

  for (const item of discovered) {
    let rec = state.sessions[item.conversationId]
    if (!rec) {
      rec = emptySession(item.conversationId, item.transcriptPath)
      state.sessions[item.conversationId] = rec
      changed = true
    } else if (!rec.transcriptPath) {
      rec.transcriptPath = item.transcriptPath
      changed = true
    }
    if (syncSessionTranscript(rec, false, skill, now)) {
      changed = true
    }
  }

  // Also refresh any tracked sessions whose transcript paths might lie outside default brain dirs.
  for (const rec of Object.values(state.sessions)) {
    if (syncSessionTranscript(rec, false, skill, now)) {
      changed = true
    }
  }

  // Pick lastActiveId if unset or stale.
  if (!state.lastActiveId || !state.sessions[state.lastActiveId]) {
    const newest = Object.values(state.sessions).sort(
      (a, b) => (b.snap.lastAt || b.updatedAt) - (a.snap.lastAt || a.updatedAt),
    )[0]
    if (newest) {
      state.lastActiveId = newest.conversationId
      changed = true
    }
  }

  return changed
}

/**
 * Writes per-session live JSON records to `<dataDir>/sessions/<id>.json` when
 * the `sessions/` folder exists (for external companions like status lines or Orca).
 */
export function publishCompanionSnapshots(state: PluginStateFile, now = Date.now(), dataDir = resolveDataDir()): void {
  const dir = path.join(dataDir, 'sessions')
  if (!fs.existsSync(dir)) return
  for (const rec of Object.values(state.sessions)) {
    if (rec.snap.lastAt <= 0) continue
    const live = toLiveRecord(state.settings, rec, now)
    const file = path.join(dir, `${rec.conversationId}.json`)
    try {
      fs.writeFileSync(file, JSON.stringify(live), 'utf8')
    } catch {
      /* non-fatal */
    }
  }
}

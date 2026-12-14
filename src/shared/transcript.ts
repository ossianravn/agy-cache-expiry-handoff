// Parses Antigravity conversation transcripts (`transcript.jsonl`) and discovers
// recent local sessions under ~/.gemini/antigravity/brain/.

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { buildSnapshotFromSteps, EMPTY_SNAP, type StepObservation } from './logic.js'
import type { CacheSnapshot } from './types.js'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export type ParsedTranscript = {
  snap: CacheSnapshot
  title: string
  stepCount: number
  lastUserAt: number
  lastUserText: string
  lastSystemAt: number
  lastTriggerKind: 'user' | 'system' | 'none'
  lastTriggerText: string
  mtimeMs: number
  size: number
}

/** Extracts the inner user text from a USER_INPUT row (stripping <USER_REQUEST> wrapper). */
function extractUserText(rawContent: string): string {
  const match = /<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/i.exec(rawContent)
  return (match ? match[1]! : rawContent).trim()
}

/** Extracts the message payload from a SYSTEM_MESSAGE row (e.g. agentapi `content=...`). */
function extractSystemText(rawContent: string): string {
  const blockMatch = /<SYSTEM_MESSAGE>([\s\S]*?)<\/SYSTEM_MESSAGE>/i.exec(rawContent)
  const body = (blockMatch ? blockMatch[1]! : rawContent).trim()
  if (!body) return ''
  const contentMatch = /\bcontent=([^\r\n]+)/i.exec(body)
  return (contentMatch ? contentMatch[1]! : body).trim()
}

/** Extracts a concise human-readable title from the first USER_INPUT content. */
function extractTitle(rawContent: string): string {
  const inner = extractUserText(rawContent)
  const firstLine = inner
    .split(/\r?\n/)
    .map(l => l.trim())
    .find(l => l.length > 0 && !l.startsWith('<'))
  if (!firstLine) return ''
  return firstLine.length > 72 ? `${firstLine.slice(0, 69)}...` : firstLine
}

/**
 * Parses an Antigravity `transcript.jsonl` file and returns the cache snapshot,
 * derived session title, and file stat metadata.
 */
export function parseTranscriptFile(filePath: string): ParsedTranscript | null {
  let stat: fs.Stats
  try {
    stat = fs.statSync(filePath)
  } catch {
    return null
  }
  if (!stat.isFile()) return null

  let text: string
  try {
    text = fs.readFileSync(filePath, 'utf8')
  } catch {
    return null
  }

  const steps: StepObservation[] = []
  let title = ''
  let lastUserAt = 0
  let lastUserText = ''
  let lastSystemAt = 0
  let lastTriggerKind: 'user' | 'system' | 'none' = 'none'
  let lastTriggerText = ''

  const lines = text.split(/\r?\n/)
  for (const line of lines) {
    if (!line || line[0] !== '{') continue

    // Fast pre-filter before JSON.parse on potentially large tool-output lines.
    const isPlanner = line.includes('"PLANNER_RESPONSE"')
    const isUser = line.includes('"USER_INPUT"')
    const isSystem = line.includes('"SYSTEM_MESSAGE"')
    if (!isPlanner && !isUser && !isSystem) continue

    let obj: Record<string, unknown>
    try {
      obj = JSON.parse(line) as Record<string, unknown>
    } catch {
      continue
    }

    const type = obj.type
    const createdAt = typeof obj.created_at === 'string' ? Date.parse(obj.created_at) : 0

    if (type === 'USER_INPUT') {
      const userText = typeof obj.content === 'string' ? extractUserText(obj.content) : ''
      if (Number.isFinite(createdAt) && createdAt > lastUserAt) {
        lastUserAt = createdAt
      }
      lastUserText = userText
      lastTriggerKind = 'user'
      lastTriggerText = userText
      if (!title && typeof obj.content === 'string') {
        title = extractTitle(obj.content)
      }
      continue
    }

    if (type === 'SYSTEM_MESSAGE') {
      const sysText = typeof obj.content === 'string' ? extractSystemText(obj.content) : ''
      if (sysText) {
        if (Number.isFinite(createdAt) && createdAt > lastSystemAt) {
          lastSystemAt = createdAt
        }
        lastTriggerKind = 'system'
        lastTriggerText = sysText
      }
      continue
    }

    if (type === 'PLANNER_RESPONSE') {
      const inputTokens = typeof obj.input_tokens === 'number' ? obj.input_tokens : 0
      const cacheReadTokens = typeof obj.cache_read_tokens === 'number' ? obj.cache_read_tokens : 0
      const outputTokens = typeof obj.output_tokens === 'number' ? obj.output_tokens : 0
      const model = typeof obj.model === 'string' ? obj.model : ''

      // Skip incomplete streaming entries that haven't logged token usage yet.
      if (inputTokens === 0 && cacheReadTokens === 0 && outputTokens === 0) continue

      const at = Number.isFinite(createdAt) && createdAt > 0 ? createdAt : stat.mtimeMs
      steps.push({
        at,
        model,
        read: cacheReadTokens,
        fresh: inputTokens,
        output: outputTokens,
      })
    }
  }

  const snap = steps.length > 0 ? buildSnapshotFromSteps(steps) : { ...EMPTY_SNAP }
  return {
    snap,
    title,
    stepCount: steps.length,
    lastUserAt,
    lastUserText,
    lastSystemAt,
    lastTriggerKind,
    lastTriggerText,
    mtimeMs: stat.mtimeMs,
    size: stat.size,
  }
}

export function defaultBrainDirs(): string[] {
  const override = process.env.AGY_CACHE_EXPIRY_BRAIN_DIR
  if (override) return [override]
  const home = os.homedir()
  // Support Antigravity App, CLI, and IDE transcript directories.
  return [
    path.join(home, '.gemini', 'antigravity', 'brain'),
    path.join(home, '.gemini', 'antigravity-cli', 'brain'),
    path.join(home, '.gemini', 'antigravity-ide', 'brain'),
  ]
}

export type DiscoveredTranscript = {
  conversationId: string
  transcriptPath: string
  mtimeMs: number
  size: number
}

/**
 * Discovers recent conversation transcripts across Antigravity's brain folders.
 */
export function discoverRecentTranscripts(
  maxAgeMs = 48 * 60 * 60 * 1000,
  maxCount = 25,
  now = Date.now(),
): DiscoveredTranscript[] {
  const found: DiscoveredTranscript[] = []
  const cutoff = now - maxAgeMs

  for (const brainDir of defaultBrainDirs()) {
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(brainDir, { withFileTypes: true })
    } catch {
      continue
    }

    for (const entry of entries) {
      if (!entry.isDirectory() || !UUID_RE.test(entry.name)) continue
      const transcriptPath = path.join(brainDir, entry.name, '.system_generated', 'logs', 'transcript.jsonl')
      let stat: fs.Stats
      try {
        stat = fs.statSync(transcriptPath)
      } catch {
        continue
      }
      if (!stat.isFile() || stat.mtimeMs < cutoff) continue
      found.push({
        conversationId: entry.name,
        transcriptPath,
        mtimeMs: stat.mtimeMs,
        size: stat.size,
      })
    }
  }

  found.sort((a, b) => b.mtimeMs - a.mtimeMs)
  return found.slice(0, maxCount)
}

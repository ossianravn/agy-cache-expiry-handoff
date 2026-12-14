// Antigravity lifecycle hook entrypoint (`hooks.json`).
// Handles SessionStart, PreInvocation, PostInvocation, and Stop synchronously.
// Always outputs strict protojson and fails open on any unexpected error.

import {
  COLD_CONFIRM_WINDOW_MS,
  coldMultiple,
  fmtAgo,
  fmtTokens,
  fmtTtl,
  isHandoffCommand,
  MIN,
  prefixTokens,
  pushLog,
  remainingMs,
  shouldGuardColdSend,
  ttlMs,
} from '../shared/logic.js'
import {
  emptySession,
  publishCompanionSnapshots,
  readState,
  resolveDataDir,
  syncSessionTranscript,
  syncSessionTranscriptDetailed,
  writeState,
} from '../shared/store.js'
import type { SessionRecord } from '../shared/types.js'

type HookInput = {
  hookEventName?: string
  conversationId?: string
  workspacePaths?: string[]
  transcriptPath?: string
  artifactDirectoryPath?: string
  modelName?: string
  lastUserInput?: string
  cwd?: string
  invocationNum?: number
  initialNumSteps?: number
  fullyIdle?: boolean
  terminationReason?: string
}

function readStdin(): Promise<string> {
  return new Promise(resolve => {
    let data = ''
    process.stdin.setEncoding('utf8')
    process.stdin.on('data', chunk => {
      data += chunk
    })
    process.stdin.on('end', () => resolve(data))
    process.stdin.on('error', () => resolve(data))
  })
}

function emit(obj: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify(obj)}\n`)
}

function ensureSession(
  sessions: Record<string, SessionRecord>,
  input: HookInput,
  now: number,
): SessionRecord | null {
  const id = input.conversationId?.trim()
  if (!id) return null
  let rec = sessions[id]
  if (!rec) {
    rec = emptySession(id, input.transcriptPath ?? '', input.cwd ?? input.workspacePaths?.[0] ?? '')
    sessions[id] = rec
  }
  if (input.transcriptPath) rec.transcriptPath = input.transcriptPath
  if (input.cwd) rec.cwd = input.cwd
  else if (!rec.cwd && input.workspacePaths?.[0]) rec.cwd = input.workspacePaths[0]
  if (input.modelName && !rec.snap.model) rec.snap.model = input.modelName
  rec.updatedAt = now
  return rec
}

export function processHookInput(input: HookInput, now = Date.now(), dataDir = resolveDataDir()): Record<string, unknown> {
  const event = input.hookEventName ?? ''
  const state = readState(dataDir)
  const rec = ensureSession(state.sessions, input, now)

  if (!rec) {
    return event === 'Stop' ? { decision: 'allow' } : {}
  }

  state.lastActiveId = rec.conversationId

  if (event === 'SessionStart') {
    syncSessionTranscript(rec, true, state.settings.skill, now)
    writeState(state, dataDir)
    return {}
  }

  if (event === 'PreInvocation') {
    const invNum = typeof input.invocationNum === 'number' ? input.invocationNum : 0

    if (invNum === 0) {
      const sync = syncSessionTranscriptDetailed(rec, false, state.settings.skill, now)
      const userInput = input.lastUserInput ?? ''

      const isManualHandoff = isHandoffCommand(userInput, state.settings.skill)
      const hasFreshNonHandoffUserRow =
        !isManualHandoff &&
        sync.parsed?.lastTriggerKind === 'user' &&
        rec.run.handoffRequestedAt > 0 &&
        sync.parsed.lastUserAt >= rec.run.handoffRequestedAt - 1_000
      const isPendingHandoff =
        rec.run.handoffPending &&
        !hasFreshNonHandoffUserRow &&
        (rec.run.handoffRequestedAt === 0 || now - rec.run.handoffRequestedAt < 2 * MIN)
      const isHandoffTurn = isPendingHandoff || isManualHandoff

      if (rec.run.handoffPending && !isPendingHandoff) {
        rec.run.handoffPending = false
        rec.run.handoffRequestedAt = 0
      }

      if (!isHandoffTurn && shouldGuardColdSend(now, state.settings, rec.snap, rec.run, userInput)) {
        const ttl = ttlMs(state.settings, rec.snap)
        const expiredBy = Math.max(0, -remainingMs(now, state.settings, rec.snap))
        const tokens = prefixTokens(rec.snap)
        const mult = coldMultiple(rec.snap, ttl)

        rec.run.coldConfirmUntil = now + COLD_CONFIRM_WINDOW_MS
        state.log = pushLog(state.log, {
          at: now,
          kind: 'guard',
          conversationId: rec.conversationId,
          text: `Held cold send (${fmtTokens(tokens)} tokens · ${fmtAgo(expiredBy)} past ${fmtTtl(ttl)})`,
        })
        writeState(state, dataDir)

        const heading =
          rec.snap.family === 'gemini'
            ? `Cache idle window passed (${fmtAgo(expiredBy)} ago)`
            : `Prompt cache expired (${fmtAgo(expiredBy)} ago)`

        const message = [
          `${heading}. This message may reprocess ${fmtTokens(tokens)} tokens (${mult.note}).`,
          `Send again within 60 seconds to proceed anyway, or run /compact or /${state.settings.skill} first.`,
        ].join(' ')

        return {
          injectSteps: [{ errorMessage: { userMessage: message } }],
          terminationBehavior: 'terminate',
        }
      }

      if (isHandoffTurn) {
        // Handoff turn start: mark working, but keep session disarmed so it never self-loops.
        rec.run.isWorking = true
        rec.run.armed = false
        rec.run.handoffPending = true
        rec.run.coldConfirmUntil = 0
        rec.run.phase = 'handed-off'
        writeState(state, dataDir)
        return {}
      }

      // Normal turn start: mark working and arm for the next idle stretch.
      rec.run.isWorking = true
      rec.run.armed = true
      rec.run.activeSince = now
      rec.run.coldConfirmUntil = 0
      rec.run.phase = 'idle'

      const pendingNotice = state.settings.inlineNotice ? rec.run.pendingInlineNotice : ''
      if (pendingNotice) {
        rec.run.pendingInlineNotice = ''
        writeState(state, dataDir)
        return {
          injectSteps: [
            {
              systemMessage: {
                systemMessage: '',
                metadata: { user_markdown: pendingNotice },
              },
            },
          ],
        }
      }

      writeState(state, dataDir)
      return {}
    }

    // Subsequent model calls within the same turn.
    rec.run.isWorking = true
    writeState(state, dataDir)
    return {}
  }

  if (event === 'PostInvocation') {
    const prevTtl = rec.snap.autoTtlMs
    const prevSource = rec.snap.autoTtlSource
    const prevLastAt = rec.snap.lastAt

    syncSessionTranscript(rec, true, state.settings.skill, now)

    if (prevLastAt > 0 && (rec.snap.autoTtlMs !== prevTtl || rec.snap.autoTtlSource !== prevSource)) {
      state.log = pushLog(state.log, {
        at: now,
        kind: 'ttl',
        conversationId: rec.conversationId,
        text: `Cache lifetime: ${fmtTtl(rec.snap.autoTtlMs)} (${rec.snap.autoTtlSource})`,
      })
    }

    writeState(state, dataDir)
    publishCompanionSnapshots(state, now, dataDir)
    return {}
  }

  if (event === 'Stop') {
    syncSessionTranscript(rec, true, state.settings.skill, now)

    if (input.fullyIdle !== false) {
      rec.run.isWorking = false
      if (rec.run.handoffPending) {
        rec.run.handoffPending = false
        rec.run.handoffRequestedAt = 0
        rec.run.armed = false
        rec.run.phase = 'handed-off'
        if (rec.snap.lastAt > 0) {
          rec.run.handoffTriggeredFor = rec.snap.lastAt
        }
        const canceled = input.terminationReason === 'USER_CANCELED'
        state.log = pushLog(state.log, {
          at: now,
          kind: 'handoff',
          conversationId: rec.conversationId,
          text: canceled
            ? `/${state.settings.skill} was canceled`
            : `/${state.settings.skill} finished — ready for a fresh session`,
        })
      }
    }

    writeState(state, dataDir)
    publishCompanionSnapshots(state, now, dataDir)
    return { decision: 'allow' }
  }

  writeState(state, dataDir)
  return {}
}

async function main(): Promise<void> {
  let eventName = ''
  try {
    const raw = await readStdin()
    if (!raw.trim()) {
      emit({})
      return
    }
    const input = JSON.parse(raw) as HookInput
    eventName = input.hookEventName ?? ''
    const out = processHookInput(input)
    emit(out)
  } catch {
    emit(eventName === 'Stop' ? { decision: 'allow' } : {})
  }
}

// Only run main when invoked directly as a CLI script (not when imported in tests).
const isDirectRun =
  typeof process.argv[1] === 'string' &&
  (process.argv[1].toLowerCase().endsWith('hook.mjs') || process.argv[1].toLowerCase().endsWith('index.ts'))

if (isDirectRun) {
  void main()
}

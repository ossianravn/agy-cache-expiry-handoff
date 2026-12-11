import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { processHookInput } from '../src/hook/index.js'
import {
  buildSnapshotFromSteps,
  classifyModel,
  COLD_CONFIRM_WINDOW_MS,
  decide,
  DEFAULT_SETTINGS,
  EMPTY_SNAP,
  hitRate,
  IDLE_RUN,
  MIN,
  normalizeSettings,
  prefixTokens,
  shouldGuardColdSend,
  TTL_15M,
  TTL_1H,
  TTL_5M,
} from '../src/shared/logic.js'
import { runMonitorTick } from '../src/shared/monitor.js'
import { readState, writeState } from '../src/shared/store.js'
import { parseTranscriptFile } from '../src/shared/transcript.js'

function mkTempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'agy-cache-expiry-test-'))
}

test('classifyModel distinguishes Claude, Gemini, and other models', () => {
  assert.equal(classifyModel('claude-opus-5-5-thinking'), 'claude')
  assert.equal(classifyModel('claude-sonnet-4-5'), 'claude')
  assert.equal(classifyModel('gemini-4-neon-xhigh'), 'gemini')
  assert.equal(classifyModel('custom-local-model'), 'other')
})

test('buildSnapshotFromSteps infers Claude 1h TTL after a hit past 5m', () => {
  const t0 = 1_700_000_000_000
  const snap = buildSnapshotFromSteps([
    { at: t0, model: 'claude-opus-5-5', read: 0, fresh: 40_000, output: 500 },
    { at: t0 + 7 * MIN, model: 'claude-opus-5-5', read: 39_500, fresh: 1_500, output: 400 },
  ])
  assert.equal(snap.family, 'claude')
  assert.equal(snap.autoTtlMs, TTL_1H)
  assert.match(snap.autoTtlSource, /observed/)
  assert.equal(prefixTokens(snap), 41_000)
  assert.ok(hitRate(snap) > 0.95)
  assert.equal(snap.evictions, 0)
})

test('buildSnapshotFromSteps records Claude 5m eviction and Gemini implicit metrics', () => {
  const t0 = 1_700_000_000_000
  const claudeMiss = buildSnapshotFromSteps([
    { at: t0, model: 'claude-sonnet-5-5', read: 0, fresh: 50_000, output: 400 },
    { at: t0 + 8 * MIN, model: 'claude-sonnet-5-5', read: 0, fresh: 52_000, output: 400 },
  ])
  assert.equal(claudeMiss.autoTtlMs, TTL_5M)
  assert.equal(claudeMiss.evictions, 1)

  const geminiHit = buildSnapshotFromSteps([
    { at: t0, model: 'gemini-4-carbon', read: 0, fresh: 30_000, output: 500 },
    { at: t0 + 22 * MIN, model: 'gemini-4-carbon', read: 29_000, fresh: 4_000, output: 500 },
  ])
  assert.equal(geminiHit.family, 'gemini')
  assert.equal(geminiHit.maxHitGapMs, 22 * MIN)
  assert.equal(geminiHit.autoTtlMs, 22 * MIN)
  assert.equal(geminiHit.evictions, 0)
})

test('parseTranscriptFile reads Antigravity JSONL PLANNER_RESPONSE and USER_INPUT', () => {
  const dir = mkTempDir()
  const file = path.join(dir, 'transcript.jsonl')
  const lines = [
    JSON.stringify({
      step_index: 0,
      type: 'USER_INPUT',
      created_at: '2026-12-11T16:00:00Z',
      content: '<USER_REQUEST>\nRefactor the billing webhook handler\n</USER_REQUEST>',
    }),
    JSON.stringify({
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-11T16:00:05Z',
      model: 'gemini-4-hydrogen',
      input_tokens: 25_000,
      cache_read_tokens: 0,
      output_tokens: 800,
    }),
    JSON.stringify({
      step_index: 5,
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-11T16:02:05Z',
      model: 'gemini-4-hydrogen',
      input_tokens: 5_000,
      cache_read_tokens: 25_000,
      output_tokens: 600,
    }),
  ]
  fs.writeFileSync(file, lines.join('\n'), 'utf8')

  const parsed = parseTranscriptFile(file)
  assert.ok(parsed)
  assert.equal(parsed.title, 'Refactor the billing webhook handler')
  assert.equal(parsed.stepCount, 2)
  assert.equal(parsed.snap.read, 25_000)
  assert.equal(parsed.snap.fresh, 5_000)
  assert.equal(parsed.snap.family, 'gemini')
  assert.equal(parsed.snap.autoTtlMs, TTL_15M)
})

test('decide triggers notify, handoff, small fallback, and expired properly', () => {
  const t0 = 1_700_000_000_000
  const snap = {
    ...EMPTY_SNAP,
    lastAt: t0,
    read: 80_000,
    fresh: 5_000,
    model: 'claude-opus-5-5',
    family: 'claude' as const,
    autoTtlMs: TTL_1H,
    autoTtlSource: 'observed',
  }
  const run = { ...IDLE_RUN, armed: true, activeSince: t0 - 10_000 }
  const settings = normalizeSettings({ mode: 'handoff', leadSec: 300, minTokens: 20_000, ttl: '1h' })

  // 10 min left: nothing yet.
  assert.deepEqual(decide(t0 + 50 * MIN, settings, snap, run), { kind: 'none' })
  // 4 min left (inside 5m lead): handoff.
  assert.deepEqual(decide(t0 + 56 * MIN, settings, snap, run), { kind: 'handoff' })
  // Small conversation falls back to notify.
  assert.deepEqual(
    decide(t0 + 56 * MIN, settings, { ...snap, read: 5_000, fresh: 2_000 }, run),
    { kind: 'notify', reason: 'small' },
  )
  // Expired.
  assert.deepEqual(decide(t0 + 61 * MIN, settings, snap, run), { kind: 'expired' })
  // Paused suppresses everything.
  assert.deepEqual(decide(t0 + 56 * MIN, settings, snap, { ...run, paused: true }), { kind: 'none' })
})

test('PreInvocation hook enforces two-step cold-send guard and never blocks slash commands', () => {
  const dataDir = mkTempDir()
  const t0 = 1_700_000_000_000
  const transcriptPath = path.join(dataDir, 'transcript.jsonl')
  fs.writeFileSync(
    transcriptPath,
    JSON.stringify({
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      created_at: new Date(t0).toISOString(),
      model: 'claude-opus-5-5',
      input_tokens: 10_000,
      cache_read_tokens: 90_000,
      output_tokens: 500,
    }),
    'utf8',
  )

  // Enable guard and 5m TTL.
  const initial = readState(dataDir)
  initial.settings = { ...DEFAULT_SETTINGS, guard: true, ttl: '5m', minTokens: 20_000 }
  writeState(initial, dataDir)

  // Seed transcript via PostInvocation.
  const postOut = processHookInput(
    {
      hookEventName: 'PostInvocation',
      conversationId: 'conv-1',
      transcriptPath,
      cwd: 'C:\\repo',
    },
    t0 + 1_000,
    dataDir,
  )
  assert.deepEqual(postOut, {})

  // Slash command after expiry is NEVER blocked.
  const slashOut = processHookInput(
    {
      hookEventName: 'PreInvocation',
      conversationId: 'conv-1',
      transcriptPath,
      invocationNum: 0,
      lastUserInput: '/compact keep summary',
    },
    t0 + 10 * MIN,
    dataDir,
  )
  assert.equal(slashOut.terminationBehavior, undefined)

  // Regular prompt after expiry IS blocked on first attempt.
  const blocked = processHookInput(
    {
      hookEventName: 'PreInvocation',
      conversationId: 'conv-1',
      transcriptPath,
      invocationNum: 0,
      lastUserInput: 'Now update the tests',
    },
    t0 + 11 * MIN,
    dataDir,
  )
  assert.equal(blocked.terminationBehavior, 'terminate')
  assert.ok(Array.isArray(blocked.injectSteps))

  // Resending within the 60s confirm window succeeds.
  const allowed = processHookInput(
    {
      hookEventName: 'PreInvocation',
      conversationId: 'conv-1',
      transcriptPath,
      invocationNum: 0,
      lastUserInput: 'Now update the tests',
    },
    t0 + 11 * MIN + 15_000,
    dataDir,
  )
  assert.equal(allowed.terminationBehavior, undefined)

  // After confirm window passes again (and still cold), shouldGuardColdSend is true again.
  const state = readState(dataDir)
  const rec = state.sessions['conv-1']!
  assert.equal(
    shouldGuardColdSend(t0 + 11 * MIN + COLD_CONFIRM_WINDOW_MS + 5_000, state.settings, rec.snap, rec.run, 'hi'),
    true,
  )

  // Stop hook returns strict protojson decision.
  const stopOut = processHookInput(
    {
      hookEventName: 'Stop',
      conversationId: 'conv-1',
      transcriptPath,
      fullyIdle: true,
      terminationReason: 'NO_TOOL_CALL',
    },
    t0 + 12 * MIN,
    dataDir,
  )
  assert.deepEqual(stopOut, { decision: 'allow' })
})

test('runMonitorTick yields actions when sidecar heartbeat is alive', async () => {
  process.env.AGY_CACHE_EXPIRY_NO_NOTIFY = '1'
  const dataDir = mkTempDir()
  process.env.AGY_CACHE_EXPIRY_BRAIN_DIR = path.join(dataDir, 'empty-brain')
  const t0 = 1_700_000_000_000

  const state = readState(dataDir)
  state.settings = { ...DEFAULT_SETTINGS, ttl: '5m', leadSec: 120, mode: 'notify' }
  state.sidecarHeartbeatAt = t0 + 4 * MIN - 5_000
  state.sessions['c-alive'] = {
    conversationId: 'c-alive',
    title: 'Test session',
    cwd: 'C:\\repo',
    transcriptPath: '',
    snap: { ...EMPTY_SNAP, lastAt: t0, read: 50_000, fresh: 2_000, model: 'claude-sonnet-5-5', family: 'claude', autoTtlMs: TTL_5M },
    run: { ...IDLE_RUN, armed: true, activeSince: t0 - 10_000 },
    transcriptMtimeMs: 0,
    transcriptSize: 0,
    updatedAt: t0,
  }
  writeState(state, dataDir)

  // Server tick sees fresh sidecar heartbeat -> does NOT fire notify itself.
  await runMonitorTick({ source: 'server', canSendAgentApi: false, dataDir, now: t0 + 4 * MIN })
  let after = readState(dataDir)
  assert.equal(after.sessions['c-alive']!.run.phase, 'idle')

  // Once sidecar heartbeat is stale -> server tick fires notify cleanly.
  await runMonitorTick({ source: 'server', canSendAgentApi: false, dataDir, now: t0 + 4 * MIN + 30_000 })
  after = readState(dataDir)
  assert.equal(after.sessions['c-alive']!.run.phase, 'notified')
  assert.equal(after.log[0]?.kind, 'notify')
})

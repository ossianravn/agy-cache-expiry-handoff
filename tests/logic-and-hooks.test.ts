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
import { readState, syncSessionTranscript, writeState } from '../src/shared/store.js'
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

test('auto-handoff fires once while AFK, does not loop, and re-arms on the next real user turn', async () => {
  process.env.AGY_CACHE_EXPIRY_NO_NOTIFY = '1'
  const dataDir = mkTempDir()
  process.env.AGY_CACHE_EXPIRY_BRAIN_DIR = path.join(dataDir, 'empty-brain')
  const transcriptPath = path.join(dataDir, 'transcript_full.jsonl')
  const convId = 'conv-afk-loop'
  const t0 = Date.now() - 60 * MIN

  const appendRow = (row: Record<string, unknown>) => {
    fs.appendFileSync(transcriptPath, `${JSON.stringify(row)}\n`, 'utf8')
  }

  const init = readState(dataDir)
  init.settings = {
    ...DEFAULT_SETTINGS,
    mode: 'handoff',
    skill: 'handoff-v2',
    leadSec: 120,
    minTokens: 20_000,
    ttl: 'auto',
    guard: true,
  }
  writeState(init, dataDir)

  // Real user turn at t0; agent finishes at t0 + 10s.
  appendRow({
    step_index: 0,
    type: 'USER_INPUT',
    created_at: new Date(t0).toISOString(),
    content: '<USER_REQUEST>\nImprove chart types\n</USER_REQUEST>',
  })
  processHookInput(
    { hookEventName: 'PreInvocation', conversationId: convId, transcriptPath, cwd: 'C:\\repo', invocationNum: 0, lastUserInput: 'Improve chart types' },
    t0 + 200,
    dataDir,
  )
  appendRow({
    step_index: 1,
    type: 'PLANNER_RESPONSE',
    created_at: new Date(t0 + 10_000).toISOString(),
    model: 'gemini-4-neon-xhigh',
    input_tokens: 2_500,
    cache_read_tokens: 285_000,
    output_tokens: 400,
  })
  processHookInput({ hookEventName: 'PostInvocation', conversationId: convId, transcriptPath }, t0 + 10_500, dataDir)
  processHookInput({ hookEventName: 'Stop', conversationId: convId, transcriptPath, fullyIdle: true, terminationReason: 'NO_TOOL_CALL' }, t0 + 11_000, dataDir)

  // 13m 05s after reply (inside 2m lead of 15m window): sidecar triggers handoff #1.
  const sent: { id: string; prompt: string }[] = []
  const tHandoff1 = t0 + 10_000 + 13 * MIN + 5_000
  await runMonitorTick({
    source: 'sidecar',
    canSendAgentApi: true,
    dataDir,
    now: tHandoff1,
    sendMessage: async (id, prompt) => {
      sent.push({ id, prompt })
      // Simulate Antigravity delivering SYSTEM_MESSAGE and invoking PreInvocation DURING sendMessage!
      appendRow({
        step_index: 2,
        type: 'SYSTEM_MESSAGE',
        created_at: new Date(tHandoff1).toISOString(),
        content: `<SYSTEM_MESSAGE>\n[Message] timestamp=${new Date(tHandoff1).toISOString()} sender=system content=${prompt}\n</SYSTEM_MESSAGE>`,
      })
      const preOut = processHookInput(
        { hookEventName: 'PreInvocation', conversationId: convId, transcriptPath, invocationNum: 0, lastUserInput: 'Improve chart types' },
        tHandoff1 + 250,
        dataDir,
      )
      assert.equal(preOut.terminationBehavior, undefined, 'Auto-handoff must never be blocked by cold-send guard')
    },
  })

  assert.equal(sent.length, 1, 'Expected exactly one handoff trigger')
  let stateAfterSend = readState(dataDir)
  assert.equal(stateAfterSend.sessions[convId]!.run.isWorking, true, 'Monitor must not clobber isWorking set by PreInvocation during sendMessage')
  assert.equal(stateAfterSend.sessions[convId]!.run.armed, false, 'Handoff turn must not re-arm session')

  // Agent finishes the handoff turn 20s later.
  appendRow({
    step_index: 3,
    type: 'PLANNER_RESPONSE',
    created_at: new Date(tHandoff1 + 20_000).toISOString(),
    model: 'gemini-4-neon-xhigh',
    input_tokens: 2_200,
    cache_read_tokens: 295_000,
    output_tokens: 150,
  })
  processHookInput({ hookEventName: 'PostInvocation', conversationId: convId, transcriptPath }, tHandoff1 + 20_500, dataDir)
  processHookInput({ hookEventName: 'Stop', conversationId: convId, transcriptPath, fullyIdle: true, terminationReason: 'NO_TOOL_CALL' }, tHandoff1 + 21_000, dataDir)

  // Late transcript flush of another reply line from the same handoff turn must NOT re-arm.
  appendRow({
    step_index: 4,
    type: 'PLANNER_RESPONSE',
    created_at: new Date(tHandoff1 + 22_000).toISOString(),
    model: 'gemini-4-neon-xhigh',
    input_tokens: 2_100,
    cache_read_tokens: 296_000,
    output_tokens: 90,
  })

  // Multiple subsequent monitor ticks (13m later, 26m later, 40m later) must NOT trigger another handoff.
  for (const offsetMin of [13, 16, 26, 40]) {
    await runMonitorTick({
      source: 'sidecar',
      canSendAgentApi: true,
      dataDir,
      now: tHandoff1 + 22_000 + offsetMin * MIN + 5_000,
      sendMessage: async (id, prompt) => {
        sent.push({ id, prompt })
      },
    })
  }
  assert.equal(sent.length, 1, 'Must never repeat auto-handoff while user remains away')

  // Now the user comes back and sends a brand new non-handoff prompt -> session must re-arm for this new work!
  const tReturn = tHandoff1 + 45 * MIN
  appendRow({
    step_index: 5,
    type: 'USER_INPUT',
    created_at: new Date(tReturn).toISOString(),
    content: '<USER_REQUEST>\nNow add radar chart tests\n</USER_REQUEST>',
  })
  // First send hits cold-send guard (guard: true), second resend confirms within 60s.
  const guarded = processHookInput(
    { hookEventName: 'PreInvocation', conversationId: convId, transcriptPath, invocationNum: 0, lastUserInput: 'Now add radar chart tests' },
    tReturn + 200,
    dataDir,
  )
  assert.equal(guarded.terminationBehavior, 'terminate', 'Cold-send guard should still protect handed-off expired sessions')
  const confirmed = processHookInput(
    { hookEventName: 'PreInvocation', conversationId: convId, transcriptPath, invocationNum: 0, lastUserInput: 'Now add radar chart tests' },
    tReturn + 5_000,
    dataDir,
  )
  assert.equal(confirmed.terminationBehavior, undefined)

  appendRow({
    step_index: 6,
    type: 'PLANNER_RESPONSE',
    created_at: new Date(tReturn + 15_000).toISOString(),
    model: 'gemini-4-neon-xhigh',
    input_tokens: 300_000,
    cache_read_tokens: 0,
    output_tokens: 300,
  })
  processHookInput({ hookEventName: 'PostInvocation', conversationId: convId, transcriptPath }, tReturn + 15_500, dataDir)
  processHookInput({ hookEventName: 'Stop', conversationId: convId, transcriptPath, fullyIdle: true, terminationReason: 'NO_TOOL_CALL' }, tReturn + 16_000, dataDir)

  // If user walks away AGAIN after this new real turn, handoff fires ONCE for the new work.
  await runMonitorTick({
    source: 'sidecar',
    canSendAgentApi: true,
    dataDir,
    now: tReturn + 15_000 + 13 * MIN + 5_000,
    sendMessage: async (id, prompt) => {
      sent.push({ id, prompt })
    },
  })
  assert.equal(sent.length, 2, 'Expected a fresh handoff after a real new user turn')
})

test('manual /handoff turn stays disarmed and does not trigger another auto-handoff', async () => {
  process.env.AGY_CACHE_EXPIRY_NO_NOTIFY = '1'
  const dataDir = mkTempDir()
  process.env.AGY_CACHE_EXPIRY_BRAIN_DIR = path.join(dataDir, 'empty-brain')
  const transcriptPath = path.join(dataDir, 'transcript_full.jsonl')
  const convId = 'conv-manual-handoff'
  const t0 = Date.now() - 20 * MIN

  const init = readState(dataDir)
  init.settings = { ...DEFAULT_SETTINGS, mode: 'handoff', skill: 'handoff', leadSec: 120, minTokens: 20_000, ttl: '5m' }
  writeState(init, dataDir)

  fs.writeFileSync(
    transcriptPath,
    [
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', created_at: new Date(t0).toISOString(), content: '<USER_REQUEST>\n/handoff save progress\n</USER_REQUEST>' }),
      JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', created_at: new Date(t0 + 10_000).toISOString(), model: 'claude-opus-5-5', input_tokens: 2_000, cache_read_tokens: 80_000, output_tokens: 300 }),
    ].join('\n') + '\n',
    'utf8',
  )

  processHookInput(
    { hookEventName: 'PreInvocation', conversationId: convId, transcriptPath, invocationNum: 0, lastUserInput: '/handoff save progress' },
    t0 + 200,
    dataDir,
  )
  processHookInput({ hookEventName: 'PostInvocation', conversationId: convId, transcriptPath }, t0 + 10_500, dataDir)
  processHookInput({ hookEventName: 'Stop', conversationId: convId, transcriptPath, fullyIdle: true, terminationReason: 'NO_TOOL_CALL' }, t0 + 11_000, dataDir)

  const sent: string[] = []
  await runMonitorTick({
    source: 'sidecar',
    canSendAgentApi: true,
    dataDir,
    now: t0 + 10_000 + 3 * MIN + 10_000,
    sendMessage: async (_id, prompt) => {
      sent.push(prompt)
    },
  })
  assert.equal(sent.length, 0, 'Manual /handoff should not trigger a duplicate auto-handoff')
})

test('syncSessionTranscript does not re-arm a transcript whose latest turn is a handoff SYSTEM_MESSAGE', () => {
  const dir = mkTempDir()
  const file = path.join(dir, 'transcript.jsonl')
  const t0 = Date.now() - 10 * MIN
  fs.writeFileSync(
    file,
    [
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', created_at: new Date(t0).toISOString(), content: '<USER_REQUEST>\nBuild feature\n</USER_REQUEST>' }),
      JSON.stringify({ step_index: 1, type: 'SYSTEM_MESSAGE', created_at: new Date(t0 + 5 * MIN).toISOString(), content: '<SYSTEM_MESSAGE>\n[Message] sender=system content=/handoff-v2 Write handoff\n</SYSTEM_MESSAGE>' }),
      JSON.stringify({ step_index: 2, type: 'PLANNER_RESPONSE', created_at: new Date(t0 + 5 * MIN + 15_000).toISOString(), model: 'gemini-4-neon-xhigh', input_tokens: 2_000, cache_read_tokens: 150_000, output_tokens: 200 }),
    ].join('\n') + '\n',
    'utf8',
  )

  const state = readState(dir)
  state.settings = { ...DEFAULT_SETTINGS, mode: 'handoff', skill: 'handoff-v2' }
  const rec = {
    conversationId: 'c-sys',
    title: '',
    cwd: '',
    transcriptPath: file,
    snap: { ...EMPTY_SNAP },
    run: { ...IDLE_RUN },
    transcriptMtimeMs: 0,
    transcriptSize: 0,
    updatedAt: t0,
  }
  syncSessionTranscript(rec, true, state.settings.skill)
  // Even without hooks, discovering a transcript ending in a handoff must not arm another handoff.
  assert.equal(decide(t0 + 18 * MIN + 30_000, state.settings, rec.snap, rec.run).kind, 'none')
})

test('buildSnapshotFromSteps ignores short mid-turn Gemini misses when inferring advisory TTL', () => {
  const t0 = 1_700_000_000_000
  const transientMiss = buildSnapshotFromSteps([
    { at: t0, model: 'gemini-4-neon-xhigh', read: 300_707, fresh: 2_239, output: 100 },
    { at: t0 + 7_000, model: 'gemini-4-neon-xhigh', read: 0, fresh: 303_136, output: 100 },
    { at: t0 + 16_000, model: 'gemini-4-neon-xhigh', read: 301_084, fresh: 2_207, output: 100 },
  ])
  assert.equal(transientMiss.evictions, 1)
  assert.equal(transientMiss.minMissGapMs, 0)
  assert.equal(transientMiss.autoTtlMs, TTL_15M)

  // Genuine idle eviction (>= 2 min) still updates minMissGapMs and advisory TTL.
  const idleMiss = buildSnapshotFromSteps([
    { at: t0, model: 'gemini-4-neon-xhigh', read: 300_000, fresh: 2_000, output: 100 },
    { at: t0 + 6 * MIN, model: 'gemini-4-neon-xhigh', read: 0, fresh: 303_000, output: 100 },
  ])
  assert.equal(idleMiss.minMissGapMs, 6 * MIN)
  assert.equal(idleMiss.autoTtlMs, 6 * MIN)
})

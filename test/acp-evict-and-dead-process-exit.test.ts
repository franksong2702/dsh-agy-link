// Regression tests for the 2026-11-24/25 long-turn ACP failure chain:
// 1) AcpSessionPool.evictIdle() & capacity eviction used to kill an actively
//    streaming `agy acp` process after idleTtlMs (15m) because `session/update`
//    never refreshed `lastUsedAt` and the pool never checked in-flight prompts.
// 2) When a tool-continuation recording settled in PROCESS_EXIT / TIMEOUT /
//    INVALID_OUTPUT, AgyAdapter kept re-driving the dead recording on every
//    retry until DSH exhausted maxRetries instead of forgetting it and retrying
//    cleanly on the same account.
// 3) When `agy acp` exited cleanly (code=0, empty stderr), runAcpPrompt dropped
//    the caught error message (`agy acp exited (code=0, signal=null)`), leaving
//    an opaque `agy exited with code 1`.
import assert from 'node:assert/strict'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { GenerateOptions, Message, StreamChunk } from '@deepseek-ai/dsh-llm'
import { resolveConfig } from '../src/common/config.ts'
import { defaultConfig, Err, type PluginConfig } from '../src/common/types.ts'
import { AcpProcess, AcpSessionPool, runAcpAttempt } from '../src/features/acp/index.ts'
import { isAgyFailureBanner } from '../src/features/acp/run-attempt.ts'
import { AgyAdapter } from '../src/host/adapter.ts'
import { ModelCatalog } from '../src/host/models.ts'
import { AccountPoolManager } from '../src/host/pool.ts'
import { mirrorCallId, RunRegistry } from '../src/host/recording.ts'
import { SessionStore } from '../src/host/sessions.ts'
import type { AttemptDeps, AttemptInput, AttemptSlot } from '../src/provider/attempt.ts'

async function collect(iter: AsyncIterable<StreamChunk>): Promise<StreamChunk[]> {
  const out: StreamChunk[] = []
  for await (const ch of iter) out.push(ch)
  return out
}

function createSlowStreamingMockAcp(
  dir: string,
  mode: 'slow-stream' | 'clean-exit-after-chunk' | 'unauth-401-banner' | 'tool-then-unauth-401-banner',
): string {
  const bin = join(dir, `mock-acp-${mode}.mjs`)
  writeFileSync(
    bin,
    `#!/usr/bin/env node
import readline from 'node:readline'
const rl = readline.createInterface({ input: process.stdin })
const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n')
const mode = ${JSON.stringify(mode)}
rl.on('line', (line) => {
  if (!line.trim()) return
  const msg = JSON.parse(line)
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } })
  } else if (msg.method === 'session/new') {
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'acp-long-1' } })
  } else if (msg.method === 'session/set_mode' || msg.method === 'session/set_config_option') {
    send({ jsonrpc: '2.0', id: msg.id, result: {} })
  } else if (msg.method === 'session/prompt') {
    const sid = msg.params.sessionId
    if (mode === 'slow-stream') {
      setTimeout(() => {
        send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'working...' } } } })
      }, 40)
      setTimeout(() => {
        send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } })
      }, 140)
    } else if (mode === 'unauth-401-banner') {
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '\\n⚠ UNAUTHENTICATED (code 401): Request had invalid authentication credentials. Expected OAuth 2 access token.\\n' } } } })
      setTimeout(() => {
        send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } })
      }, 20)
    } else if (mode === 'tool-then-unauth-401-banner') {
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'tool_call', toolCallId: 'tc-1', title: 'run_command', status: 'in_progress' } } })
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'tool_call_update', toolCallId: 'tc-1', title: 'run_command', status: 'completed', rawOutput: 'ok' } } })
      setTimeout(() => {
        send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '\\n⚠ UNAUTHENTICATED (code 401): Request had invalid authentication credentials.\\n' } } } })
        send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } })
      }, 30)
    } else {
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'partial' } } } })
      setTimeout(() => process.exit(0), 25)
    }
  }
})
`,
    { mode: 0o755 },
  )
  return bin
}

test('AcpProcess tracks active prompts, refreshes lastUsedAt on session/update, and survives evictIdle & capacity pressure while busy', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-acp-busy-'))
  const bin = createSlowStreamingMockAcp(dir, 'slow-stream')
  const spawned: AcpProcess[] = []
  const pool = new AcpSessionPool({
    bin: () => bin,
    cfg: () => defaultConfig(),
    maxProcesses: 1,
    idleTtlMs: 1_000,
    createProcess: (o) => {
      const p = new AcpProcess({ ...o, preemptAutoUpdate: false })
      spawned.push(p)
      return p
    },
  })
  try {
    const proc = pool.acquireProcess({ bin, cwd: dir, accountId: 'a1', mode: 'auto', sandbox: false, agent: '' })
    const opened = await proc.openSession({ cwd: dir })
    assert.equal(proc.hasInFlightRequests(), false, 'idle after openSession completes')

    let seenBusyDuringUpdate = false
    let updatedLastUsedAt = 0
    const promptPromise = proc.prompt({
      sessionId: opened.sessionId,
      text: 'long turn',
      timeoutMs: 5_000,
      onUpdate: () => {
        seenBusyDuringUpdate = proc.hasInFlightRequests()
        updatedLastUsedAt = proc.lastUsedAt
      },
    })

    // Simulate the process having started its prompt > idleTtlMs ago.
    proc.lastUsedAt = 1
    assert.equal(proc.hasInFlightRequests(), true, 'busy while session/prompt is in flight')
    assert.equal(pool.evictIdle(Date.now() + 60 * 60_000), 0, 'evictIdle must never kill a process with an active prompt')
    assert.equal(proc.isAlive(), true)

    // Capacity pressure from another mode must also skip the busy process rather than killing it.
    const second = pool.acquireProcess({ bin, cwd: dir, accountId: 'a1', mode: 'plan', sandbox: false, agent: '' })
    assert.notEqual(second, proc)
    assert.equal(proc.isAlive(), true, 'capacity eviction must never kill a busy process')

    const res = await promptPromise
    assert.equal(res.stopReason, 'end_turn')
    assert.equal(seenBusyDuringUpdate, true)
    assert.ok(updatedLastUsedAt > 1, 'incoming session/update must refresh lastUsedAt')
    assert.equal(proc.hasInFlightRequests(), false, 'no longer busy once prompt finishes')

    // Once idle, evictIdle can reap it normally.
    assert.equal(pool.evictIdle(Date.now() + 60 * 60_000), 2)
    assert.equal(pool.status().activeProcesses, 0)
  } finally {
    pool.dispose()
    await Promise.all(spawned.map((p) => p.closeGracefully(100)))
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 30 })
  }
})

test('runAcpAttempt preserves ACP exit cause in PROCESS_EXIT message when stderr is empty', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-acp-exit-msg-'))
  const bin = createSlowStreamingMockAcp(dir, 'clean-exit-after-chunk')
  const spawned: AcpProcess[] = []
  const cfg = { ...defaultConfig(), transport: 'acp' as const, permissionMode: 'auto' as const }
  const pool = new AcpSessionPool({
    bin: () => bin,
    cfg: () => cfg,
    createProcess: (o) => {
      const p = new AcpProcess({ ...o, preemptAutoUpdate: false })
      spawned.push(p)
      return p
    },
  })
  const runs = new RunRegistry()
  const store = new SessionStore(join(dir, 'sessions.json'))
  const deps: AttemptDeps = {
    acquire: async () => () => {},
    runs,
    store,
    clearInFlightPrompt: () => {},
    registerActiveRun: () => {},
    unregisterActiveRun: () => {},
    isSuperseded: () => false,
    noteNetworkFailure: () => 0,
    clearNetworkStreak: () => {},
    dropFailoverBudget: () => {},
    clearRateLimitFailover: () => {},
    sharesSingleEgress: () => false,
    lastAccountSpawnTime: new Map(),
    minSpawnIntervalMs: 0,
  }
  const slot: AttemptSlot = { releaseOnce: () => {}, armHandoff: () => null }
  const input: AttemptInput = {
    cfg,
    bin,
    permissionMode: 'auto',
    sessionKey: 'sess-exit-msg',
    workspaceRoot: dir,
    isAux: false,
    account: undefined,
    prompt: 'hi',
    model: 'gemini-3.8-flash',
    activeModel: 'gemini-3.8-flash',
    effort: 'medium',
    addDirs: [],
    persistBinding: false,
    binding: undefined,
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] } as unknown as Message],
    newlySentImageIds: [],
    sessionAccountKey: 'sess-exit-msg',
    family: 'google',
    signal: undefined,
    agyOnEvent: undefined,
    sandbox: false,
    agent: '',
  }
  try {
    const rec = await runAcpAttempt(pool, deps, input, slot)
    assert.ok(rec)
    for await (const _ of rec.eventsFrom(0)) { /* drain */ }
    assert.equal(rec.failureInfo?.code, Err.PROCESS_EXIT)
    assert.match(
      rec.failureInfo?.message ?? '',
      /agy acp exited \(code=0, signal=null\)/,
      'must preserve caught ACP exit reason instead of opaque code 1',
    )
  } finally {
    pool.dispose()
    await Promise.all(spawned.map((p) => p.closeGracefully(100)))
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 30 })
  }
})

test('AgyAdapter forgets a settled PROCESS_EXIT / TIMEOUT continuation and retries cleanly on the same account', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'agy-dead-proc-exit-'))
  try {
    const fakeBin = join(workDir, 'fake-agy.mjs')
    writeFileSync(
      fakeBin,
      `#!${process.execPath}
console.log(JSON.stringify({ event: 'init', conversation_id: 'conv-recovered' }))
console.log(JSON.stringify({ event: 'result', status: 'OK', conversation_id: 'conv-recovered', response: 'recovered on same account', usage: { input_tokens: 10, output_tokens: 5 } }))
`,
    )
    chmodSync(fakeBin, 0o755)

    const cfg: PluginConfig = { ...resolveConfig({}, {}, {}), permissionMode: 'plan', timeoutMs: 10_000 }
    const store = new SessionStore(join(workDir, 'sessions.json'))
    const catalog = new ModelCatalog(async () => { throw new Error('no discovery') }, cfg.fallbackModels, 300_000)
    const pool = new AccountPoolManager(join(workDir, 'pool'))
    pool.createAccountSlot('Second')
    const primaryId = pool.getAccounts()[0]!.id
    const runs = new RunRegistry()
    const warnings: string[] = []
    const adapter = new AgyAdapter({
      getConfig: () => cfg,
      catalog,
      store,
      pool,
      bin: () => fakeBin,
      acquire: () => Promise.resolve(() => {}),
      runs,
      log: (m) => warnings.push(m),
    })

    for (const code of [Err.PROCESS_EXIT, Err.TIMEOUT] as const) {
      const deadRec = runs.create()
      deadRec.append({
        kind: 'step',
        stepKey: '1',
        stepKind: 'tool',
        state: 'DONE',
        text: '',
        tool: { name: 'run_command', output: 'ok' },
        raw: {},
      })
      deadRec.settle({ kind: 'error', code, message: `simulated ${code}` })

      const callId = mirrorCallId(deadRec.runId, 0)
      const messages = [
        { role: 'user', content: [{ type: 'text', text: 'keep going' }] },
        { role: 'assistant', content: [{ type: 'tool-call', id: callId, name: 'agy_tool', arguments: '{}' }] },
        { role: 'tool', toolCallId: callId, content: [{ type: 'text', text: 'ok' }] },
      ] as unknown as Message[]
      const options: GenerateOptions = {
        provider: 'antigravity',
        model: 'gemini-3.8-flash',
        messages,
        tools: [{ name: 'agy_tool', description: '', parameters: {} } as never],
        sessionId: `sess-dead-${code}` as never,
      } as GenerateOptions

      const chunks = await collect(adapter.stream(options))
      const finish = chunks.find((c) => c.type === 'finish') as { type: 'finish'; reason: { kind: string } } | undefined
      assert.equal(finish?.reason.kind, 'stop', `${code} continuation retry must spawn a fresh run instead of replaying dead failure`)
      assert.equal(runs.get(deadRec.runId), undefined, `${code} dead recording must be forgotten`)
      const text = chunks
        .filter((c): c is Extract<StreamChunk, { type: 'text-delta' }> => c.type === 'text-delta')
        .map((c) => c.text)
        .join('')
      assert.equal(text, 'recovered on same account')
      assert.ok(
        warnings.some((w) => w.includes(`settled in ${code}`) && w.includes('on the same account')),
        `must log same-account retry warning for ${code}`,
      )
      assert.equal(pool.getPoolData().lastActiveAccountId ?? primaryId, primaryId, `${code} retry must not rotate accounts`)
    }
  } finally {
    rmSync(workDir, { recursive: true, force: true })
  }
})

test('isAgyFailureBanner catches leading 401/503/504 status banners without touching normal prose', () => {
  assert.equal(
    isAgyFailureBanner('\n⚠ UNAUTHENTICATED (code 401): Request had invalid authentication credentials.\n'),
    true,
  )
  assert.equal(isAgyFailureBanner('⚠ UNAVAILABLE (code 503): service temporarily unavailable'), true)
  assert.equal(isAgyFailureBanner('⚠ DEADLINE_EXCEEDED (code 504): upstream timed out'), true)
  assert.equal(isAgyFailureBanner('⚠ 端口 8080 已被占用，请先停掉旧服务。'), false)
  assert.equal(isAgyFailureBanner('这次报错是因为 ⚠ UNAUTHENTICATED (code 401) 引起的。'), false)
})

test('runAcpAttempt intercepts transient ⚠ UNAUTHENTICATED (code 401) banner on both initial and post-tool turns without marking authRequired', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-acp-401-banner-'))
  const spawned: AcpProcess[] = []
  const cfg = { ...defaultConfig(), transport: 'acp' as const, permissionMode: 'auto' as const }
  const accountPool = new AccountPoolManager(join(dir, 'pool'))
  const primary = accountPool.getAccounts()[0]!
  const logs: string[] = []

  const makeDeps = () => ({
    acquire: async () => () => {},
    runs: new RunRegistry(),
    store: new SessionStore(join(dir, 'sessions.json')),
    pool: accountPool,
    log: (m: string) => logs.push(m),
    clearInFlightPrompt: () => {},
    registerActiveRun: () => {},
    unregisterActiveRun: () => {},
    isSuperseded: () => false,
    noteNetworkFailure: () => 0,
    clearNetworkStreak: () => {},
    dropFailoverBudget: () => {},
    clearRateLimitFailover: () => {},
    sharesSingleEgress: () => true,
    lastAccountSpawnTime: new Map(),
    minSpawnIntervalMs: 0,
  } satisfies AttemptDeps)

  const makeInput = (bin: string, sessionKey: string): AttemptInput => ({
    cfg,
    bin,
    permissionMode: 'auto',
    sessionKey,
    workspaceRoot: dir,
    isAux: false,
    account: primary,
    prompt: 'hi',
    model: 'gemini-4-carbon',
    activeModel: 'gemini-4-carbon',
    effort: 'high',
    addDirs: [],
    persistBinding: true,
    binding: undefined,
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] } as unknown as Message],
    newlySentImageIds: [],
    sessionAccountKey: `${sessionKey}:${primary.id}`,
    family: 'google',
    signal: undefined,
    agyOnEvent: undefined,
    sandbox: false,
    agent: '',
  })

  const slot: AttemptSlot = { releaseOnce: () => {}, armHandoff: () => null }
  const initialBin = createSlowStreamingMockAcp(dir, 'unauth-401-banner')
  const postToolBin = createSlowStreamingMockAcp(dir, 'tool-then-unauth-401-banner')
  const pool1 = new AcpSessionPool({
    bin: () => initialBin,
    cfg: () => cfg,
    createProcess: (o) => {
      const p = new AcpProcess({ ...o, preemptAutoUpdate: false })
      spawned.push(p)
      return p
    },
  })
  const pool2 = new AcpSessionPool({
    bin: () => postToolBin,
    cfg: () => cfg,
    createProcess: (o) => {
      const p = new AcpProcess({ ...o, preemptAutoUpdate: false })
      spawned.push(p)
      return p
    },
  })

  try {
    // 1. Initial-step 401 banner falls back / retries instead of settling as a fake completed answer.
    const rec1 = await runAcpAttempt(pool1, makeDeps(), makeInput(initialBin, 'sess-401-init'), slot)
    assert.equal(rec1, null, 'banner-only 401 turn must not settle as a completed model reply')
    assert.ok(logs.some((m) => m.includes('acp turn produced no output (PROCESS_EXIT)')), logs.join(' | '))
    assert.equal(accountPool.getAccount(primary.id)?.authRequired, undefined, 'transient 401 banner must never quarantine account')

    // 2. Mid-turn 401 banner after a completed tool call fails with retryable PROCESS_EXIT (not fake stop),
    // omits the raw banner from recorded text, preserves conversation binding, and never marks authRequired.
    const deps2 = makeDeps()
    const rec2 = await runAcpAttempt(pool2, deps2, makeInput(postToolBin, 'sess-401-post-tool'), slot)
    assert.ok(rec2 !== null)
    const events: unknown[] = []
    for await (const ev of rec2.eventsFrom(0)) events.push(ev)
    assert.equal(rec2.failureInfo?.code, Err.PROCESS_EXIT)
    assert.match(rec2.failureInfo?.message ?? '', /UNAUTHENTICATED \(code 401\)/)
    assert.equal(
      events.some((e) => typeof e === 'object' && e !== null && 'text' in e && String((e as { text?: unknown }).text).includes('UNAUTHENTICATED')),
      false,
      'raw 401 banner text must not be appended as assistant prose',
    )
    assert.equal(accountPool.getAccount(primary.id)?.authRequired, undefined, 'post-tool 401 banner must never quarantine account')
    assert.equal(deps2.store.get(`sess-401-post-tool:${primary.id}`)?.conversationId, 'acp-long-1', 'conversation binding must be preserved for retry')
  } finally {
    pool1.dispose()
    pool2.dispose()
    await Promise.all(spawned.map((p) => p.closeGracefully(100)))
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 30 })
  }
})

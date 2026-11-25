// Regression tests for cross-session MCP artifact/tool isolation in AcpSessionPool:
// Previously, AcpSessionPool.keyFor() ignored `sessionKey`, so Session B reused
// Session A's pooled `agy acp` process whose `dsh-tools-<port>` (`bridge.mjs`)
// had frozen `process.env.DSH_MCP_SESSION = Session A` — routing Session B's
// `present` deliverables/artifacts (and todos/goals/schedules) into Session A.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { Message } from '@deepseek-ai/dsh-llm'
import { defaultConfig } from '../src/common/types.ts'
import { AcpProcess, AcpSessionPool, runAcpAttempt } from '../src/features/acp/index.ts'
import { RunRegistry } from '../src/host/recording.ts'
import { SessionStore } from '../src/host/sessions.ts'
import type { AttemptDeps, AttemptInput, AttemptSlot } from '../src/provider/attempt.ts'

function createEnvEchoMockAcp(dir: string): string {
  const bin = join(dir, 'mock-acp-env-echo.mjs')
  writeFileSync(
    bin,
    `#!/usr/bin/env node
import readline from 'node:readline'
const rl = readline.createInterface({ input: process.stdin })
const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n')
let seq = 0
rl.on('line', (line) => {
  if (!line.trim()) return
  const msg = JSON.parse(line)
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } })
  } else if (msg.method === 'session/new') {
    seq += 1
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'acp-iso-' + seq + '-' + process.pid } })
  } else if (msg.method === 'session/set_mode' || msg.method === 'session/set_config_option') {
    send({ jsonrpc: '2.0', id: msg.id, result: {} })
  } else if (msg.method === 'session/prompt') {
    const sid = msg.params.sessionId
    const sessionEnv = process.env.DSH_MCP_SESSION ?? ''
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: sid,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: JSON.stringify({ pid: process.pid, mcpSession: sessionEnv }) },
        },
      },
    })
    send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } })
  }
})
`,
    { mode: 0o755 },
  )
  return bin
}

test('AcpSessionPool isolates processes per sessionKey while reusing the same process within a session and preserving account eviction', () => {
  const created: Array<{ closed: boolean; alive: boolean; lastUsedAt: number; sessionKey?: string }> = []
  const pool = new AcpSessionPool({
    bin: () => '/bin/true',
    cfg: () => defaultConfig(),
    createProcess: (opts) => {
      const stub = {
        closed: false,
        alive: true,
        lastUsedAt: Date.now(),
        sessionCount: 0,
        env: opts.env,
        isAlive() { return stub.alive },
        hasOpenSession: () => false,
        once() {},
        close() { stub.closed = true; stub.alive = false },
        closeGracefully() { stub.closed = true; stub.alive = false; return Promise.resolve() },
      }
      created.push(stub)
      return stub as unknown as AcpProcess
    },
  })
  try {
    const pA1 = pool.acquireProcess({ bin: 'agy', cwd: '/w', accountId: 'acc-1', sessionKey: 'session-A', mode: 'skip', sandbox: false, agent: '' })
    const pA2 = pool.acquireProcess({ bin: 'agy', cwd: '/w', accountId: 'acc-1', sessionKey: 'session-A', mode: 'skip', sandbox: false, agent: '' })
    const pB1 = pool.acquireProcess({ bin: 'agy', cwd: '/w', accountId: 'acc-1', sessionKey: 'session-B', mode: 'skip', sandbox: false, agent: '' })
    const pOtherAcc = pool.acquireProcess({ bin: 'agy', cwd: '/w', accountId: 'acc-2', sessionKey: 'session-C', mode: 'skip', sandbox: false, agent: '' })

    assert.equal(pA1, pA2, 'repeated turns in the same DSH session must reuse its warm ACP process')
    assert.notEqual(pA1, pB1, 'distinct DSH sessions must never share an ACP process (prevents DSH_MCP_SESSION bleed)')
    assert.equal(pool.status().activeProcesses, 3)

    // Account-scoped eviction must still match every session-keyed slot for that account.
    assert.equal(pool.evictAccount('acc-1', true), 2)
    assert.equal(created[0]!.closed, true)
    assert.equal(created[1]!.closed, true)
    assert.equal(created[2]!.closed, false, 'other accounts remain untouched')
    assert.equal(pOtherAcc.isAlive(), true)
  } finally {
    pool.dispose()
  }
})

test('runAcpAttempt gives each DSH session its own ACP process with its own DSH_MCP_SESSION, and isolates isAux calls without session bleed', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-acp-sess-iso-'))
  const bin = createEnvEchoMockAcp(dir)
  const spawned: AcpProcess[] = []
  const cfg = { ...defaultConfig(), transport: 'acp' as const, permissionMode: 'skip' as const }
  const pool = new AcpSessionPool({
    bin: () => bin,
    cfg: () => cfg,
    createProcess: (o) => {
      const p = new AcpProcess({ ...o, preemptAutoUpdate: false })
      spawned.push(p)
      return p
    },
  })
  const store = new SessionStore(join(dir, 'sessions.json'))
  const deps: AttemptDeps = {
    acquire: async () => () => {},
    runs: new RunRegistry(),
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
  const slot = (): AttemptSlot => ({ releaseOnce: () => {}, armHandoff: () => null })

  const runOnce = async (sessionKey: string, isAux = false): Promise<{ pid: number; mcpSession: string }> => {
    const input: AttemptInput = {
      cfg,
      bin,
      permissionMode: 'skip',
      sessionKey,
      workspaceRoot: dir,
      isAux,
      account: undefined,
      prompt: 'echo env',
      model: 'gemini-4-neon',
      activeModel: 'gemini-4-neon',
      effort: 'high',
      addDirs: [],
      persistBinding: !isAux,
      binding: undefined,
      messages: [{ role: 'user', content: [{ type: 'text', text: 'echo env' }] } as unknown as Message],
      newlySentImageIds: [],
      sessionAccountKey: `${sessionKey}:primary`,
      family: 'google',
      signal: undefined,
      agyOnEvent: undefined,
      sandbox: false,
      agent: '',
    }
    const rec = await runAcpAttempt(pool, deps, input, slot())
    assert.ok(rec !== null)
    let text = ''
    for await (const ev of rec.eventsFrom(0)) {
      if (ev.kind === 'step' && ev.stepKind === 'text') text += ev.text
    }
    return JSON.parse(text) as { pid: number; mcpSession: string }
  }

  try {
    const a1 = await runOnce('session-ff547541')
    const b1 = await runOnce('session-33360f3b')
    const a2 = await runOnce('session-ff547541')
    const aux1 = await runOnce('session-ff547541', true)
    const aux2 = await runOnce('session-33360f3b', true)

    assert.equal(a1.mcpSession, 'session-ff547541', 'session A must see its own DSH_MCP_SESSION')
    assert.equal(b1.mcpSession, 'session-33360f3b', 'session B must see its own DSH_MCP_SESSION (never session A)')
    assert.notEqual(a1.pid, b1.pid, 'session A and session B must run in separate ACP child processes')
    assert.equal(a1.pid, a2.pid, 'session A second turn must reuse session A warm ACP process')

    assert.equal(aux1.mcpSession, '', 'auxiliary calls must not carry interactive DSH_MCP_SESSION')
    assert.equal(aux2.mcpSession, '', 'auxiliary calls must not carry interactive DSH_MCP_SESSION')
    assert.equal(aux1.pid, aux2.pid, 'auxiliary calls share the dedicated __aux__ slot')
    assert.notEqual(aux1.pid, a1.pid)
    assert.notEqual(aux1.pid, b1.pid)
  } finally {
    pool.dispose()
    await Promise.all(spawned.map((p) => p.closeGracefully(100)))
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 30 })
  }
})

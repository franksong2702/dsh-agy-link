import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { ensureReviewRegistry, removeReviewRegistry } from '../../src/host/agy-review.ts'
import { createSessionMcp } from '../../src/host/session-mcp.ts'

const BRIDGE = fileURLToPath(new URL('../../src/host/bridge.mjs', import.meta.url))

function ipcCall(socketPath: string, method: string, path: string, token: string, body?: unknown): Promise<{ status: number; body: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body)
    const req = httpRequest({
      socketPath,
      method,
      path,
      headers: {
        ...(token ? { Authorization: 'Bearer ' + token } : {}),
        ...(payload === undefined ? {} : { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }),
      },
    }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (c: Buffer) => chunks.push(c))
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8')
        resolve({ status: res.statusCode ?? 500, body: raw ? (JSON.parse(raw) as Record<string, unknown>) : {} })
      })
    })
    req.on('error', reject)
    if (payload !== undefined) req.end(payload)
    else req.end()
  })
}

test('private review IPC: oneshot token/endpoint isolation, native routes, and quota enforcement', async () => {
  const mcp = createSessionMcp()
  try {
    const ctrl = new AbortController()
    const seen: unknown[] = []
    const grant = await mcp.prepare({
      signal: ctrl.signal,
      run: async (args) => {
        seen.push(args)
        return { status: 'completed', output: 'reviewed:' + String((args as { model: string }).model) }
      },
    })
    const socket = grant.env.DSH_MODEL_REVIEW_SOCKET!
    const token = grant.env.DSH_MODEL_REVIEW_TOKEN!
    assert.ok(socket && token)

    assert.equal((await ipcCall(socket, 'GET', '/ready', 'wrong')).status, 401)
    assert.equal((await ipcCall(socket, 'GET', '/ready', token)).status, 200)

    // Disallowed route (antigravity recursion) fails closed with 400
    assert.equal((await ipcCall(socket, 'POST', '/call', token, { model: 'antigravity/claude-opus-5-5', prompt: 'hi' })).status, 400)
    // Extra cwd override or invalid sandboxMode fails closed with 400
    assert.equal((await ipcCall(socket, 'POST', '/call', token, { model: 'openai-codex/gpt-6.2-astra', prompt: 'hi', cwd: '/' })).status, 400)
    assert.equal((await ipcCall(socket, 'POST', '/call', token, { model: 'openai-codex/gpt-6.2-astra', prompt: 'hi', sandboxMode: 'danger-full-access' })).status, 400)

    // Authorized native routes (Astra, Sol, DeepSeek, workspace-write) succeed up to MAX_ATTEMPTS (12)
    const r1 = await ipcCall(socket, 'POST', '/call', token, { model: 'openai-codex/gpt-6.2-astra', prompt: 'p1', sandboxMode: 'workspace-write' })
    assert.equal(r1.status, 200)
    const r2 = await ipcCall(socket, 'POST', '/call', token, { model: 'openai-codex/gpt-6.2-sol', prompt: 'p2', effort: 'high' })
    assert.equal(r2.status, 200)
    const r3 = await ipcCall(socket, 'POST', '/call', token, { model: 'deepseek-reasoner', prompt: 'p3', sandboxMode: 'read-only' })
    assert.equal(r3.status, 200)
    for (let i = 4; i <= 12; i++) {
      assert.equal((await ipcCall(socket, 'POST', '/call', token, { model: 'openai-codex/gpt-6.2-astra', prompt: `p${i}` })).status, 200)
    }
    assert.equal(seen.length, 12)

    // 13th attempt hits per-turn quota ceiling (429)
    assert.equal((await ipcCall(socket, 'POST', '/call', token, { model: 'openai-codex/gpt-6.2-astra', prompt: 'p13' })).status, 429)
    grant.dispose()
  } finally {
    mcp.dispose()
  }
})

test('persistent ACP session channel keeps one socket across turns while denying between-turn calls', async () => {
  const mcp = createSessionMcp()
  try {
    const turn1 = new AbortController()
    const g1 = await mcp.prepareSession('sess-acp-1\0/workspace', {
      signal: turn1.signal,
      run: async () => ({ status: 'completed', output: 'turn-1-ok' }),
    })
    assert.equal((await ipcCall(g1.socket, 'GET', '/ready', g1.token)).status, 200)
    const ok1 = await ipcCall(g1.socket, 'POST', '/call', g1.token, { model: 'openai-codex/gpt-6.2-astra', prompt: 'review turn 1' })
    assert.equal(ok1.status, 200)
    assert.match(String(ok1.body.text), /turn-1-ok/)

    // Turn 1 ends -> socket stays alive for cached ACP session, /ready stays 200,
    // but any between-turn /call fails closed with 403!
    turn1.abort()
    assert.equal((await ipcCall(g1.socket, 'GET', '/ready', g1.token)).status, 200)
    assert.equal((await ipcCall(g1.socket, 'POST', '/call', g1.token, { model: 'openai-codex/gpt-6.2-astra', prompt: 'between turns' })).status, 403)

    // Turn 2 on the same DSH session reuses the EXACT same socket & token!
    const turn2 = new AbortController()
    const g2 = await mcp.prepareSession('sess-acp-1\0/workspace', {
      signal: turn2.signal,
      run: async () => ({ status: 'completed', output: 'turn-2-ok' }),
    })
    assert.equal(g2.socket, g1.socket)
    assert.equal(g2.token, g1.token)
    const ok2 = await ipcCall(g2.socket, 'POST', '/call', g2.token, { model: 'openai-codex/gpt-6.1-terra', prompt: 'review turn 2' })
    assert.equal(ok2.status, 200)
    assert.match(String(ok2.body.text), /turn-2-ok/)
    g2.deactivateTurn()
    assert.equal((await ipcCall(g2.socket, 'POST', '/call', g2.token, { model: 'openai-codex/gpt-6.1-terra', prompt: 'after deactivate' })).status, 403)
  } finally {
    mcp.dispose()
  }
})

test('stdio helper exposes instructions + dsh_delegate_model, sanitizes errors, and removeReviewRegistry cleans mcp_config.json', async () => {
  const home = mkdtempSync(join(tmpdir(), 'agy-mr-home-'))
  const mcp = createSessionMcp()
  try {
    const configDir = join(home, '.gemini', 'config')
    mkdirSync(configDir, { recursive: true })
    writeFileSync(join(configDir, 'mcp_config.json'), JSON.stringify({ mcpServers: { foreign: { command: 'keep-me' } } }, null, 2))
    ensureReviewRegistry({ HOME: home, USERPROFILE: home }, BRIDGE)
    const withEntry = JSON.parse(readFileSync(join(configDir, 'mcp_config.json'), 'utf8')) as { mcpServers: Record<string, unknown> }
    assert.ok('dsh-model-review' in withEntry.mcpServers)
    assert.ok('foreign' in withEntry.mcpServers)

    removeReviewRegistry({ HOME: home, USERPROFILE: home })
    const cleaned = JSON.parse(readFileSync(join(configDir, 'mcp_config.json'), 'utf8')) as { mcpServers: Record<string, unknown> }
    assert.equal('dsh-model-review' in cleaned.mcpServers, false, 'dsh-model-review removed so agy acp does not shadow per-session mcpServers')
    assert.ok('foreign' in cleaned.mcpServers, 'foreign MCP servers preserved')

    const ctrl = new AbortController()
    const grant = await mcp.prepare({
      signal: ctrl.signal,
      formatError: (err) => (err instanceof Error && err.message.startsWith('SAFE:') ? err.message : undefined),
      run: async (args) => {
        const m = (args as { model: string }).model
        if (m === 'deepseek-chat') throw new Error('SAFE: route denied by caller policy')
        return { model: m, status: 'completed', output: 'stdio-ok' }
      },
    })
    const child = spawn(process.execPath, [BRIDGE, '--dsh-model-review'], {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', ...grant.env },
      stdio: ['pipe', 'pipe', 'inherit'],
    })
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
    let seq = 0
    const rpc = async (method: string, params: Record<string, unknown> = {}) => {
      const id = ++seq
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
      const next = await lines.next()
      assert.equal(next.done, false)
      return JSON.parse(next.value) as { id: number; result?: Record<string, unknown>; error?: unknown }
    }
    try {
      const init = await rpc('initialize')
      assert.match(String(init.result?.instructions ?? ''), /dsh_delegate_model/)
      const listed = await rpc('tools/list')
      assert.deepEqual((listed.result?.tools as Array<{ name: string }>).map((t) => t.name), ['dsh_delegate_model'])
      const ok = await rpc('tools/call', { name: 'dsh_delegate_model', arguments: { model: 'openai-codex/gpt-6.2-astra', prompt: 'check' } })
      assert.equal(ok.result?.isError, undefined)
      assert.match(String((ok.result?.content as Array<{ text: string }>)[0]?.text), /stdio-ok/)
      const safeErr = await rpc('tools/call', { name: 'dsh_delegate_model', arguments: { model: 'deepseek-chat', prompt: 'check' } })
      assert.equal(safeErr.result?.isError, true)
      assert.equal((safeErr.result?.content as Array<{ text: string }>)[0]?.text, 'SAFE: route denied by caller policy')
    } finally {
      child.stdin.end()
      await lines.return?.()
      grant.dispose()
    }
  } finally {
    mcp.dispose()
    if (existsSync(home)) rmSync(home, { recursive: true, force: true })
  }
})

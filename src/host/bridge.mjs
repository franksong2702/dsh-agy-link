#!/usr/bin/env node
// dsh-agy-link MCP bridge script: zero-dependency stdio MCP server supporting two isolated modes:
//   1. `--dsh-model-review`: capability-bound Unix socket / named-pipe client for isolated native DSH model reviews.
//   2. Default (`DSH_MCP_URL` / `DSH_MCP_TOKEN`): loopback DSH tool reverse bridge.
// Protocol: newline-delimited JSON-RPC 2.0.
import { request as httpRequest } from 'node:http'
import process from 'node:process'
import { createInterface } from 'node:readline'

const PROTOCOL = '2024-11-05'

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + '\n')
}

if (process.argv.includes('--dsh-model-review')) {
  runModelReviewStdio()
} else {
  runLegacyToolBridgeStdio()
}

function runModelReviewStdio() {
  const SOCKET = process.env.DSH_MODEL_REVIEW_SOCKET || ''
  const TOKEN = process.env.DSH_MODEL_REVIEW_TOKEN || ''
  const MAX_LINE_BYTES = 192 * 1024
  const MAX_RESPONSE_BYTES = 160 * 1024
  const INSTRUCTIONS = 'Use dsh_delegate_model ONLY when the user explicitly asks to invoke, consult, or review with another native DSH model (such as openai-codex/gpt-6.2-astra, openai-codex/gpt-6.2-sol, openai-codex/gpt-6.1-terra, or DeepSeek). Wait for the result and report the actual output or tool error without substituting another model or CLI.'

  const REVIEW_TOOL = {
    name: 'dsh_delegate_model',
    description: 'Run an isolated read-only DSH review in the current project using an authorized native DSH model (e.g. "openai-codex/gpt-6.2-astra", "openai-codex/gpt-6.2-sol", "openai-codex/gpt-6.1-terra", or "deepseek-reasoner").',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['model', 'prompt'],
      properties: {
        model: {
          type: 'string',
          description: 'Authorized native DSH model route such as "openai-codex/gpt-6.2-astra", "openai-codex/gpt-6.2-sol", "openai-codex/gpt-6.1-terra", or "deepseek-reasoner".',
        },
        prompt: {
          type: 'string',
          description: 'Specific review prompt or question for the reviewer model.',
        },
        effort: {
          type: 'string',
          description: 'Optional exact reasoning effort (for example low, medium, high, xhigh); omit unless requested.',
        },
      },
    },
  }

  function ipcRequest(method, path, body, timeoutMs) {
    return new Promise((resolve, reject) => {
      if (!SOCKET || !/^[a-f0-9]{64}$/.test(TOKEN)) {
        reject(new Error('not configured'))
        return
      }
      const payload = body === undefined ? undefined : JSON.stringify(body)
      const headers = {
        Authorization: 'Bearer ' + TOKEN,
        ...(payload === undefined ? {} : {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(payload),
        }),
      }
      const req = httpRequest({ socketPath: SOCKET, method, path, headers, timeout: timeoutMs })
      req.on('response', (res) => {
        const chunks = []
        let total = 0
        res.on('data', (c) => {
          total += c.length
          if (total > MAX_RESPONSE_BYTES) {
            req.destroy(new Error('IPC response exceeded size limit'))
            return
          }
          chunks.push(c)
        })
        res.on('end', () => {
          try {
            const raw = Buffer.concat(chunks).toString('utf8')
            resolve({ status: res.statusCode || 500, body: raw ? JSON.parse(raw) : {} })
          } catch (e) {
            reject(e)
          }
        })
      })
      req.on('timeout', () => req.destroy(new Error('model review IPC timed out')))
      req.on('error', reject)
      if (payload !== undefined) req.end(payload)
      else req.end()
    })
  }

  async function handleReviewRpc(id, method, params) {
    if (method === 'initialize') {
      send({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: PROTOCOL,
          instructions: INSTRUCTIONS,
          capabilities: { tools: {} },
          serverInfo: { name: 'dsh-model-review', version: '0.2.0' },
        },
      })
      return
    }
    if (method.startsWith('notifications/')) return
    if (method === 'ping') {
      send({ jsonrpc: '2.0', id, result: {} })
      return
    }
    if (method === 'tools/list') {
      try {
        const ready = await ipcRequest('GET', '/ready', undefined, 3_000)
        send({ jsonrpc: '2.0', id, result: { tools: ready.status === 200 && ready.body?.ok ? [REVIEW_TOOL] : [] } })
      } catch {
        send({ jsonrpc: '2.0', id, result: { tools: [] } })
      }
      return
    }
    if (method === 'tools/call') {
      const name = params && params.name
      if (name !== 'dsh_delegate_model') {
        send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: 'Unknown tool.' }], isError: true } })
        return
      }
      const args = (params && typeof params.arguments === 'object' && params.arguments !== null && !Array.isArray(params.arguments))
        ? params.arguments
        : null
      if (!args) {
        send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: 'Invalid arguments.' }], isError: true } })
        return
      }
      try {
        const res = await ipcRequest('POST', '/call', args, 9 * 60_000)
        if (res.status !== 200 || res.body?.ok !== true) {
          const errText = typeof res.body?.error === 'string' ? res.body.error : 'Model review failed.'
          send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: errText }], isError: true } })
          return
        }
        send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: String(res.body.text ?? '') }] } })
      } catch {
        send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: 'Model review channel is unavailable.' }], isError: true } })
      }
      return
    }
    send({ jsonrpc: '2.0', id, error: { code: -32601, message: 'method not found: ' + method } })
  }

  let remainder = ''
  process.stdin.setEncoding('utf8')
  process.stdin.on('data', (chunk) => {
    remainder += chunk
    if (Buffer.byteLength(remainder, 'utf8') > MAX_LINE_BYTES && !remainder.includes('\n')) {
      process.exit(1)
    }
    let idx
    while ((idx = remainder.indexOf('\n')) >= 0) {
      const rawLine = remainder.slice(0, idx)
      remainder = remainder.slice(idx + 1)
      if (Buffer.byteLength(rawLine, 'utf8') > MAX_LINE_BYTES) {
        process.exit(1)
      }
      const text = rawLine.trim()
      if (!text) continue
      let msg
      try { msg = JSON.parse(text) } catch { continue }
      if (!msg || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') continue
      if (msg.id === undefined) {
        void handleReviewRpc(null, msg.method, msg.params).catch(() => {})
        continue
      }
      void handleReviewRpc(msg.id, msg.method, msg.params).catch(() => {
        send({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: 'internal error' } })
      })
    }
  })
  process.stdin.on('end', () => process.exit(0))
}

function runLegacyToolBridgeStdio() {
  const URL_BASE = process.env.DSH_MCP_URL || ''
  const TOKEN = process.env.DSH_MCP_TOKEN || ''
  const SESSION = process.env.DSH_MCP_SESSION || ''
  const ROUTE = process.env.DSH_MCP_ROUTE || ''

  function post(path, body) {
    return new Promise((resolve, reject) => {
      if (URL_BASE === '' || TOKEN === '') {
        reject(new Error('bridge not configured (missing DSH_MCP_URL/DSH_MCP_TOKEN)'))
        return
      }
      const data = JSON.stringify(body)
      const u = new URL(URL_BASE)
      const req = httpRequest({
        hostname: u.hostname,
        port: u.port || 80,
        method: 'POST',
        path,
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(data),
          Authorization: 'Bearer ' + TOKEN,
          ...(SESSION === '' ? {} : { 'X-DSH-Session': SESSION }),
          ...(ROUTE === '' ? {} : { 'X-DSH-Route': ROUTE }),
        },
        timeout: 600000,
      })
      req.on('response', (res) => {
        const chunks = []
        res.on('data', (c) => chunks.push(c))
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8')
          if (raw.trim() === '') {
            resolve({ status: res.statusCode, body: null, raw })
            return
          }
          try {
            resolve({ status: res.statusCode, body: JSON.parse(raw), raw })
          } catch {
            resolve({ status: res.statusCode, body: null, raw })
          }
        })
      })
      req.on('timeout', () => req.destroy(new Error('bridge request timed out')))
      req.on('error', reject)
      req.end(data)
    })
  }

  function formatHttpError(res) {
    if (res.body !== null && res.body !== undefined && typeof res.body === 'object') {
      return JSON.stringify(res.body)
    }
    const text = typeof res.raw === 'string' && res.raw.trim() !== '' ? res.raw.trim() : '<empty response>'
    return 'HTTP ' + String(res.status) + ': ' + text
  }

  async function listTools() {
    const res = await post('/tools', {})
    if (res.status !== 200) throw new Error('bridge /tools failed: ' + formatHttpError(res))
    if (!res.body || typeof res.body !== 'object' || !Array.isArray(res.body.tools)) {
      throw new Error('bridge /tools returned invalid JSON payload: ' + formatHttpError(res))
    }
    return res.body.tools.map((t) => ({
      name: t.name,
      description: t.description || t.dshName,
      inputSchema: t.inputSchema || { type: 'object' },
      _meta: t._meta || { 'antigravity/alwaysLoad': true },
      _dshName: t.dshName,
    }))
  }

  async function handle(id, method, params) {
    if (method === 'initialize') {
      send({ jsonrpc: '2.0', id, result: { protocolVersion: PROTOCOL, capabilities: { tools: { listChanged: true } }, serverInfo: { name: 'dsh-agy-link-bridge', version: '0.3.0' } } })
      return
    }
    if (method.startsWith('notifications/')) return
    if (method === 'tools/list') {
      const tools = await listTools()
      send({ jsonrpc: '2.0', id, result: { tools: tools.map(({ _dshName, ...t }) => t) } })
      return
    }
    if (method === 'tools/call') {
      const name = params && params.name
      const args = (params && params.arguments) || {}
      const tools = await listTools()
      const hit = tools.find((t) => t.name === name)
      if (!hit) {
        send({ jsonrpc: '2.0', id, error: { code: -32602, message: 'unknown tool: ' + name } })
        return
      }
      try {
        const res = await post('/call', { dshName: hit._dshName, arguments: args })
        if (res.status !== 200 || !res.body || typeof res.body !== 'object' || res.body.ok !== true) {
          send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: 'ERROR: ' + formatHttpError(res) }], isError: true } })
          return
        }
        const content = Array.isArray(res.body.content) && res.body.content.length > 0
          ? res.body.content
          : [{ type: 'text', text: res.body.text || '' }]
        send({ jsonrpc: '2.0', id, result: { content } })
      } catch (e) {
        send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: 'ERROR: ' + String(e) }], isError: true } })
      }
      return
    }
    if (method === 'ping') {
      send({ jsonrpc: '2.0', id, result: {} })
      return
    }
    send({ jsonrpc: '2.0', id, error: { code: -32601, message: 'method not found: ' + method } })
  }

  const rl = createInterface({ input: process.stdin, terminal: false })
  rl.on('line', (line) => {
    const text = line.trim()
    if (text === '') return
    let msg
    try {
      msg = JSON.parse(text)
    } catch {
      return
    }
    if (!msg || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') return
    if (msg.id === undefined) {
      void handle(null, msg.method, msg.params).catch(() => {})
      return
    }
    void handle(msg.id, msg.method, msg.params).catch((e) => {
      send({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: String(e) } })
    })
  })
  process.stdin.on('end', () => process.exit(0))
}

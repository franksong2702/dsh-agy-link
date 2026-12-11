// Private local capability IPC for dsh-model-review.
// Supports both one-shot CLI (-p) invocations and persistent ACP sessions:
//   - CLI (-p): one ephemeral 0600 socket + 256-bit token per child process.
//   - ACP: one session-scoped 0600 socket + 256-bit token per (sessionKey, cwd),
//     accepting /call ONLY while an authenticated DSH turn grant is active.
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { chmodSync, mkdtempSync, rmdirSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readJsonBody } from './read-json-body.ts'

const ALLOWED_REVIEW_MODEL_RE = /^(?:(?:openai-codex|deepseek-official|deepseek-account)\/[a-z0-9._-]+|gpt-6\.[0-9]+-[a-z0-9-]+|6\.[0-9]+[\s-]+(?:astra|sol|terra)|astra|deepseek(?:-[a-z0-9._-]+)?)$/i
const MAX_JSON_BYTES = 128 * 1024
const MAX_ATTEMPTS = 12
const MAX_CONCURRENT = 3
const CALL_TIMEOUT_MS = 8 * 60_000
const GRANT_TIMEOUT_MS = 20 * 60_000
const SESSION_IDLE_TTL_MS = 2 * 60 * 60_000

export interface SessionMcpInput {
  signal: AbortSignal
  run: (args: unknown, signal: AbortSignal) => Promise<unknown>
  /** Trusted host can make known failures actionable without leaking raw errors. */
  formatError?: (error: unknown) => string | undefined
  policy?: (args: unknown) => unknown
  policySummary?: () => string
}

export interface SessionMcpGrant {
  /** Delta to merge into an agy CLI child's environment. */
  env: NodeJS.ProcessEnv
  dispose(): void
}

export interface SessionMcpChannelGrant {
  socket: string
  token: string
  deactivateTurn(): void
}

function authorized(req: IncomingMessage, token: Buffer): boolean {
  const value = req.headers.authorization
  return typeof value === 'string' && /^Bearer [a-f0-9]{64}$/.test(value)
    && timingSafeEqual(Buffer.from(value.slice(7), 'hex'), token)
}

function send(res: ServerResponse, status: number, body: object): void {
  if (res.destroyed || res.writableEnded) return
  let data = JSON.stringify(body)
  if (Buffer.byteLength(data) > MAX_JSON_BYTES) {
    status = 502
    data = JSON.stringify({ error: 'Model review result exceeds the size limit.' })
  }
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(data),
    Connection: 'close',
  })
  res.end(data)
}

function reviewError(input: SessionMcpInput, error: unknown): string {
  try {
    const text = input.formatError?.(error)?.slice(0, 512).replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').trim()
    if (text) return text
  } catch { /* formatter failures are private too */ }
  return 'Model review failed.'
}

function reviewArgs(value: Record<string, unknown>): boolean {
  return Object.keys(value).every((key) => key === 'model' || key === 'prompt' || key === 'effort' || key === 'sandboxMode')
    && typeof value.model === 'string' && Buffer.byteLength(value.model) <= 128 && ALLOWED_REVIEW_MODEL_RE.test(value.model.trim())
    && typeof value.prompt === 'string' && value.prompt.trim() !== ''
    && (!Object.hasOwn(value, 'effort') || (typeof value.effort === 'string'
      && value.effort.trim() !== '' && Buffer.byteLength(value.effort) <= 64))
    && (!Object.hasOwn(value, 'sandboxMode') || value.sandboxMode === 'read-only' || value.sandboxMode === 'workspace-write')
}

function policyArgs(value: Record<string, unknown>): boolean {
  return Object.keys(value).every((key) => key === 'action' || key === 'profile')
    && (!Object.hasOwn(value, 'action') || value.action === 'get' || value.action === 'list' || value.action === 'switch')
    && (!Object.hasOwn(value, 'profile') || (typeof value.profile === 'string' && value.profile.trim() !== '' && Buffer.byteLength(value.profile) <= 64))
}

function waitForReview(work: Promise<unknown>, signal: AbortSignal): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const cancel = () => reject(signal.reason)
    signal.addEventListener('abort', cancel, { once: true })
    if (signal.aborted) cancel()
    void work.then(resolve, reject).finally(() => signal.removeEventListener('abort', cancel))
  })
}

interface TurnSlotState {
  input: SessionMcpInput
  attempts: number
  expires: number
  abortListener: () => void
}

interface InternalSocketHandle {
  endpoint: string
  tokenHex: string
  activateTurn(input: SessionMcpInput): () => void
  revoke(): void
  isRevoked(): boolean
}

async function openPrivateReviewSocket(
  activeSet: Set<() => void>,
  mode: 'oneshot' | 'session',
): Promise<InternalSocketHandle> {
  const token = randomBytes(32)
  const tokenHex = token.toString('hex')
  const windows = process.platform === 'win32'
  const directory = windows ? undefined : mkdtempSync(join(tmpdir(), 'dsh-mr-'))
  const endpoint = directory === undefined
    ? `\\\\.\\pipe\\dsh-agy-model-review-${randomBytes(20).toString('hex')}`
    : join(directory, 's')
  const removeDirectory = (): void => {
    if (directory !== undefined) {
      try { rmdirSync(directory) } catch { /* open socket or already removed */ }
    }
  }
  if (directory !== undefined && Buffer.byteLength(endpoint) > 103) {
    removeDirectory()
    throw new Error('Temporary path is too long for private model review IPC.')
  }

  let currentTurn: TurnSlotState | null = null
  let inFlight = 0
  let revoked = false
  const pendingControllers = new Set<AbortController>()
  let rejectListen: ((error: Error) => void) | undefined
  let idleTimer: NodeJS.Timeout | undefined

  const abortPending = (error: Error): void => {
    for (const c of [...pendingControllers]) c.abort(error)
    pendingControllers.clear()
  }

  const armIdleTimer = (): void => {
    if (idleTimer) clearTimeout(idleTimer)
    const ttl = mode === 'oneshot' ? GRANT_TIMEOUT_MS : SESSION_IDLE_TTL_MS
    idleTimer = setTimeout(revoke, ttl)
    idleTimer.unref?.()
  }

  const clearTurn = (slot: TurnSlotState | null): void => {
    if (!slot || currentTurn !== slot) return
    slot.input.signal.removeEventListener('abort', slot.abortListener)
    currentTurn = null
    abortPending(new Error('Model review turn grant ended.'))
    if (mode === 'oneshot') revoke()
  }

  const activateTurn = (input: SessionMcpInput): (() => void) => {
    if (revoked || input.signal.aborted) throw new Error('Model review grant was revoked.')
    if (currentTurn !== null) clearTurn(currentTurn)
    const slot: TurnSlotState = {
      input,
      attempts: 0,
      expires: performance.now() + GRANT_TIMEOUT_MS,
      abortListener: () => clearTurn(slot),
    }
    input.signal.addEventListener('abort', slot.abortListener, { once: true })
    currentTurn = slot
    armIdleTimer()
    return () => clearTurn(slot)
  }

  const server = createServer({
    headersTimeout: 5_000, requestTimeout: 10_000, connectionsCheckingInterval: 1_000,
    keepAliveTimeout: 1_000, maxHeaderSize: 4_096,
  }, (req, res) => {
    void handle(req, res).catch(() => send(res, 502, { error: 'Model review failed.' }))
  })
  server.maxConnections = 8
  server.on('clientError', (_error, socket) => socket.destroy())
  server.on('close', removeDirectory)
  server.on('error', revoke)
  armIdleTimer()
  activeSet.add(revoke)

  function revoke(): void {
    if (revoked) return
    revoked = true
    activeSet.delete(revoke)
    if (currentTurn) {
      currentTurn.input.signal.removeEventListener('abort', currentTurn.abortListener)
      currentTurn = null
    }
    if (idleTimer) clearTimeout(idleTimer)
    token.fill(0)
    const error = new Error('Model review grant was revoked.')
    rejectListen?.(error)
    abortPending(error)
    server.close()
    server.closeAllConnections()
    removeDirectory()
  }

  async function handlePolicy(req: IncomingMessage, res: ServerResponse, turn: TurnSlotState): Promise<void> {
    if (typeof turn.input.policy !== 'function') return send(res, 404, { error: 'Compute policy channel is unavailable.' })
    const length = req.headers['content-length']
    if (typeof length !== 'string' || !/^\d+$/.test(length)) return send(res, 411, { error: 'Expected a bounded JSON body.' })
    if (Number(length) > MAX_JSON_BYTES) return send(res, 413, { error: 'Compute policy request exceeds the size limit.' })
    const { value, invalid, tooLarge } = await readJsonBody(req, { maxBytes: MAX_JSON_BYTES })
    if (revoked || res.destroyed || turn !== currentTurn || turn.input.signal.aborted) return
    if (tooLarge) return send(res, 413, { error: 'Compute policy request exceeds the size limit.' })
    if (invalid || !policyArgs(value)) return send(res, 400, { error: 'Expected action ("get" | "list" | "switch") and optional profile.' })
    try {
      const result = await turn.input.policy(value)
      const text = typeof result === 'string' ? result : JSON.stringify(result)
      send(res, 200, { ok: true, text: text ?? '{}' })
    } catch (error) {
      send(res, 502, { error: reviewError(turn.input, error) })
    }
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (revoked || !authorized(req, token)) return send(res, 401, { error: 'Model review grant is not authorized.' })
    armIdleTimer()
    if (req.method === 'GET' && req.url === '/ready') {
      const policyMeta = {
        hasPolicy: typeof currentTurn?.input.policy === 'function',
        policySummary: currentTurn?.input.policySummary?.() ?? '',
      }
      if (mode === 'session') {
        if (currentTurn && currentTurn.attempts >= MAX_ATTEMPTS) return send(res, 429, { error: 'Model review quota exhausted.' })
        return send(res, 200, { ok: true, ...policyMeta })
      }
      if (!currentTurn || currentTurn.input.signal.aborted || performance.now() >= currentTurn.expires) {
        revoke()
        return
      }
      return currentTurn.attempts < MAX_ATTEMPTS ? send(res, 200, { ok: true, ...policyMeta }) : send(res, 429, { error: 'Model review quota exhausted.' })
    }
    const turn = currentTurn
    if (req.method === 'POST' && req.url === '/policy') {
      if (!turn || turn.input.signal.aborted || performance.now() >= turn.expires) {
        if (mode === 'oneshot') { revoke(); return }
        return send(res, 403, { error: 'No active DSH turn owns this model review channel.' })
      }
      return handlePolicy(req, res, turn)
    }
    if (req.method !== 'POST' || req.url !== '/call') return send(res, 404, { error: 'Unknown route.' })
    if (!turn || turn.input.signal.aborted || performance.now() >= turn.expires) {
      if (mode === 'oneshot') { revoke(); return }
      return send(res, 403, { error: 'No active DSH turn owns this model review channel.' })
    }
    if (inFlight >= MAX_CONCURRENT) return send(res, 409, { error: 'Too many model delegations are already in progress.' })
    if (turn.attempts >= MAX_ATTEMPTS) return send(res, 429, { error: 'Model review quota exhausted.' })
    const length = req.headers['content-length']
    if (typeof length !== 'string' || !/^\d+$/.test(length)) return send(res, 411, { error: 'Expected a bounded JSON body.' })
    if (Number(length) > MAX_JSON_BYTES) return send(res, 413, { error: 'Model review request exceeds the size limit.' })

    inFlight++
    let workOwnsSlot = false
    try {
      const { value, invalid, tooLarge } = await readJsonBody(req, { maxBytes: MAX_JSON_BYTES })
      if (revoked || res.destroyed || turn !== currentTurn || turn.input.signal.aborted) return
      if (performance.now() >= turn.expires) {
        clearTurn(turn)
        return
      }
      if (tooLarge) return send(res, 413, { error: 'Model review request exceeds the size limit.' })
      if (invalid || !reviewArgs(value)) return send(res, 400, { error: 'Expected a supported DSH model and prompt, with optional effort or sandboxMode.' })
      turn.attempts++
      const controller = new AbortController()
      pendingControllers.add(controller)
      const disconnect = () => controller.abort(new Error('Model review client disconnected.'))
      res.once('close', disconnect)
      const timer = setTimeout(() => controller.abort(new Error('Model review timed out.')), CALL_TIMEOUT_MS).unref()
      const work = Promise.resolve().then(() => {
        controller.signal.throwIfAborted()
        return turn.input.run(value, controller.signal)
      }).finally(() => {
        pendingControllers.delete(controller)
        inFlight--
      })
      workOwnsSlot = true
      try {
        const result = await waitForReview(work, controller.signal)
        controller.signal.throwIfAborted()
        const text = typeof result === 'string' ? result : JSON.stringify(result)
        if (text === undefined) throw new Error('Missing model review result.')
        send(res, 200, { ok: true, text })
      } catch (error) {
        send(res, controller.signal.aborted ? 408 : 502, {
          error: controller.signal.aborted ? 'Model review cancelled or timed out.' : reviewError(turn.input, error),
        })
      } finally {
        clearTimeout(timer)
        res.off('close', disconnect)
      }
    } finally {
      if (!workOwnsSlot) inFlight--
    }
  }

  try {
    await new Promise<void>((resolve, reject) => {
      rejectListen = reject
      server.once('listening', resolve)
      server.listen(endpoint)
    })
    if (revoked) throw new Error('Model review grant was revoked.')
    if (directory !== undefined) chmodSync(endpoint, 0o600)
    server.unref()
    return { endpoint, tokenHex, activateTurn, revoke, isRevoked: () => revoked }
  } catch {
    revoke()
    throw new Error('Could not start private model review IPC.')
  } finally {
    rejectListen = undefined
  }
}

export function createSessionMcp() {
  const active = new Set<() => void>()
  const channels = new Map<string, Promise<InternalSocketHandle>>()
  let disposed = false

  async function prepare(input: SessionMcpInput): Promise<SessionMcpGrant> {
    if (disposed || input.signal.aborted) throw new Error('Model review grant was revoked.')
    const sock = await openPrivateReviewSocket(active, 'oneshot')
    try {
      sock.activateTurn(input)
      return {
        env: { DSH_MODEL_REVIEW_SOCKET: sock.endpoint, DSH_MODEL_REVIEW_TOKEN: sock.tokenHex },
        dispose: sock.revoke,
      }
    } catch (err) {
      sock.revoke()
      throw err
    }
  }

  async function prepareSession(channelKey: string, input: SessionMcpInput): Promise<SessionMcpChannelGrant> {
    if (disposed || input.signal.aborted) throw new Error('Model review grant was revoked.')
    let pending = channels.get(channelKey)
    if (pending) {
      const existing = await pending.catch(() => null)
      if (!existing || existing.isRevoked()) {
        channels.delete(channelKey)
        pending = undefined
      }
    }
    if (!pending) {
      pending = openPrivateReviewSocket(active, 'session')
      channels.set(channelKey, pending)
    }
    let sock: InternalSocketHandle
    try {
      sock = await pending
    } catch (err) {
      channels.delete(channelKey)
      throw err
    }
    const deactivateTurn = sock.activateTurn(input)
    return { socket: sock.endpoint, token: sock.tokenHex, deactivateTurn }
  }

  function dispose(): void {
    disposed = true
    channels.clear()
    for (const revoke of [...active]) revoke()
  }

  return { prepare, prepareSession, dispose }
}

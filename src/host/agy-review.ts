// Connect genuine DSH agent-loop turns to the confined dsh-model-review MCP helper
// across BOTH persistent ACP (`agy acp` session/new mcpServers) and CLI (`agy -p` env).
// Neither identity nor a secret token is ever written to disk.
import type { Context } from '@deepseek-ai/cordis'
import { isAgentLoopRequest, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { AsyncLocalStorage } from 'node:async_hooks'
import { constants, closeSync, fstatSync, lstatSync, mkdirSync, openSync, readSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { PROVIDER_ID } from '../common/types.ts'
import { createSessionMcp } from './session-mcp.ts'

interface ReviewGrant {
  workspace: string
  signal: AbortSignal
  run(args: unknown, signal: AbortSignal): Promise<unknown>
  formatError?(error: unknown): string | undefined
  policy?(args: unknown): unknown
  policySummary?(): string
}
interface ModelReviewService {
  openAgyTurn(request: GenerateOptions): ReviewGrant | undefined
}

export interface AcpMcpServerEntry {
  name: string
  command: string
  args: string[]
  env: Array<{ name: string; value: string }>
  [key: string]: unknown
}

export interface PrepareReviewHandle {
  (env: NodeJS.ProcessEnv): Promise<{ env: NodeJS.ProcessEnv; dispose(): void } | undefined>
  prepareAcp?: (env: NodeJS.ProcessEnv, sessionKey: string) => Promise<readonly AcpMcpServerEntry[] | undefined>
}

export type PrepareReviewSpawn = PrepareReviewHandle
export type ReviewForRequest = (options: Pick<GenerateOptions, 'provider' | 'sessionId' | 'signal'>, cwd: string) => PrepareReviewHandle | undefined

const key = 'dsh-model-review'
const registryCap = 256 * 1024
const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value)

function resolveGeminiConfigDir(env: NodeJS.ProcessEnv): string {
  const home = (process.platform === 'win32' ? env.USERPROFILE : env.HOME) || homedir()
  if (!isAbsolute(home)) throw new Error('Invalid MCP discovery path')
  const resolved = realpathSync(home)
  return join(resolved, '.gemini', 'config')
}

function readVerifiedRegistry(file: string): { root: Record<string, unknown>; before: ReturnType<typeof lstatSync> | undefined } {
  let root: Record<string, unknown> = {}
  let before: ReturnType<typeof lstatSync> | undefined
  try { before = lstatSync(file) } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  if (before) {
    if (!before.isFile() || before.size > registryCap) throw new Error('Invalid MCP registry')
    const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
    try {
      const st = fstatSync(fd)
      if (!st.isFile() || st.dev !== before.dev || st.ino !== before.ino) throw new Error('MCP registry changed during setup')
      const buf = Buffer.alloc(registryCap + 1)
      let size = 0
      for (let n: number; size < buf.length && (n = readSync(fd, buf, size, buf.length - size, null)) > 0;) size += n
      if (size > registryCap) throw new Error('MCP registry too large')
      const parsed: unknown = JSON.parse(buf.toString('utf8', 0, size))
      if (!isRecord(parsed) || parsed.mcpServers !== undefined && !isRecord(parsed.mcpServers)) throw new Error('Invalid MCP registry')
      root = parsed
    } finally { closeSync(fd) }
  }
  return { root, before }
}

function isOurReviewEntry(entry: unknown): boolean {
  return isRecord(entry) && entry.type === 'stdio' &&
    Array.isArray(entry.args) && entry.args.length === 2 && entry.args[1] === '--dsh-model-review'
}

/**
 * Remove our static `dsh-model-review` entry from `<home>/.gemini/config/mcp_config.json`
 * before `agy acp` starts or when a CLI `-p` turn ends. Leaving a static entry
 * in `mcp_config.json` causes `agy acp` to preload it without session env vars
 * at process start and shadow the per-session `mcpServers` entry in `session/new`.
 */
export function removeReviewRegistry(env: NodeJS.ProcessEnv): void {
  try {
    const dir = resolveGeminiConfigDir(env)
    const file = join(dir, 'mcp_config.json')
    const { root, before } = readVerifiedRegistry(file)
    if (!before || !isRecord(root.mcpServers) || !(key in root.mcpServers)) return
    if (!isOurReviewEntry(root.mcpServers[key])) return
    const nextServers = { ...root.mcpServers }
    delete nextServers[key]
    const tmp = join(dir, `.dsh-model-review-rm-${randomUUID()}.tmp`)
    const serialized = JSON.stringify({ ...root, mcpServers: nextServers }, null, 2) + '\n'
    writeFileSync(tmp, serialized, { flag: 'wx', mode: 0o600 })
    try {
      const now = lstatSync(file, { throwIfNoEntry: false })
      if (!now?.isFile() || now.dev !== before.dev || now.ino !== before.ino || now.size !== before.size || now.mtimeMs !== before.mtimeMs) {
        return
      }
      renameSync(tmp, file)
    } finally {
      try { unlinkSync(tmp) } catch { /* ignore */ }
    }
  } catch {
    // Best-effort cleanup must never block ACP or disposal.
  }
}

/** agy CLI (-p) discovers this registry through the actual HOME of the child. */
export function ensureReviewRegistry(env: NodeJS.ProcessEnv, script: string): void {
  if (!isAbsolute(script)) throw new Error('Invalid MCP discovery path')
  const home = (process.platform === 'win32' ? env.USERPROFILE : env.HOME) || homedir()
  if (!isAbsolute(home)) throw new Error('Invalid MCP discovery path')
  const resolved = realpathSync(home)
  const gemini = join(resolved, '.gemini')
  const dir = join(gemini, 'config')
  for (const path of [gemini, dir]) {
    try { mkdirSync(path, { mode: 0o700 }) } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    }
    if (!lstatSync(path).isDirectory()) throw new Error('Not a native MCP registry directory')
  }
  const file = join(dir, 'mcp_config.json')
  const entry = { type: 'stdio', command: process.execPath, args: [script, '--dsh-model-review'], env: { ELECTRON_RUN_AS_NODE: '1' } }
  const { root, before } = readVerifiedRegistry(file)
  const registered = isRecord(root.mcpServers) ? root.mcpServers : {}
  const previous = registered[key]
  if (JSON.stringify(previous) === JSON.stringify(entry)) return
  if (previous !== undefined && !isOurReviewEntry(previous)) {
    throw new Error('MCP discovery entry is already in use')
  }
  const tmp = join(dir, `.dsh-model-review-${randomUUID()}.tmp`)
  const serialized = JSON.stringify({ ...root, mcpServers: { ...registered, [key]: entry } }, null, 2) + '\n'
  if (Buffer.byteLength(serialized) > registryCap) throw new Error('MCP registry too large')
  writeFileSync(tmp, serialized, { flag: 'wx', mode: 0o600 })
  try {
    const now = lstatSync(file, { throwIfNoEntry: false })
    if (before ? !now?.isFile() || now.dev !== before.dev || now.ino !== before.ino || now.size !== before.size || now.mtimeMs !== before.mtimeMs : now) {
      throw new Error('MCP registry changed during setup')
    }
    renameSync(tmp, file)
  } finally {
    try { unlinkSync(tmp) } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
  }
}

export function attachAgyReview(ctx: Context, script: string, log: (message: string) => void): ReviewForRequest {
  const local = new AsyncLocalStorage<{ request: GenerateOptions; grant: ReviewGrant }>()
  const transport = createSessionMcp()
  removeReviewRegistry(process.env)
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => {
      transport.dispose()
      removeReviewRegistry(process.env)
    })
  }
  if (typeof ctx.on === 'function') {
    ctx.on('llm/stream', (request, next) => {
      if (request.provider !== PROVIDER_ID || !isAgentLoopRequest(request) || request.signal?.aborted) return next()
      const review = ctx.get('dshModelReview') as ModelReviewService | undefined
      const grant = review?.openAgyTurn(request)
      const source = next()
      if (!grant) return source
      return (async function* (): AsyncIterable<StreamChunk> {
        const call = (fn: () => ReturnType<AsyncIterator<StreamChunk>['next']>) => local.run({ request, grant }, fn)
        const iterator = local.run({ request, grant }, () => source[Symbol.asyncIterator]())
        let finished = false
        try {
          while (true) {
            const item = await call(() => iterator.next())
            if (item.done) { finished = true; return }
            yield item.value
          }
        } finally {
          if (!finished && iterator.return) await call(() => iterator.return!())
        }
      })()
    })
  }
  return (options, cwd) => {
    const scoped = local.getStore()
    if (!scoped || options.provider !== PROVIDER_ID || options.sessionId !== scoped.request.sessionId ||
        options.signal !== scoped.request.signal || scoped.grant.signal.aborted) return
    const prepareCli = async (env: NodeJS.ProcessEnv) => {
      if (scoped.grant.signal.aborted) return
      try {
        if (realpathSync(cwd) !== realpathSync(scoped.grant.workspace)) throw new Error('The agy workspace differs from the DSH session')
        ensureReviewRegistry(env, script)
        return await transport.prepare(scoped.grant)
      } catch {
        if (!scoped.grant.signal.aborted) log('isolated model review tool unavailable for this agy CLI invocation')
        return undefined
      }
    }
    const prepareAcp = async (env: NodeJS.ProcessEnv, sessionKey: string): Promise<readonly AcpMcpServerEntry[] | undefined> => {
      if (scoped.grant.signal.aborted || !sessionKey) return
      try {
        const realWorkspace = realpathSync(cwd)
        if (realWorkspace !== realpathSync(scoped.grant.workspace)) throw new Error('The agy workspace differs from the DSH session')
        removeReviewRegistry(env)
        const channel = await transport.prepareSession(`${sessionKey}\0${realWorkspace}`, scoped.grant)
        return [{
          name: key,
          command: process.execPath,
          args: [script, '--dsh-model-review'],
          env: [
            { name: 'ELECTRON_RUN_AS_NODE', value: '1' },
            { name: 'DSH_MODEL_REVIEW_SOCKET', value: channel.socket },
            { name: 'DSH_MODEL_REVIEW_TOKEN', value: channel.token },
          ],
        }]
      } catch {
        if (!scoped.grant.signal.aborted) log('isolated model review tool unavailable for this agy ACP session')
        return undefined
      }
    }
    return Object.assign(prepareCli, { prepareAcp })
  }
}

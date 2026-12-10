/**
 * Loopback OpenAI-compatible endpoint with multi-account failover.
 *
 * The pi-ai provider points here. Each chat request acquires an account from
 * the pool; when the upstream answers with a rate limit, the shim cools that
 * account down, takes the next one, and retries in the same request — so a
 * `429 soft_rate` never reaches the user as a turn failure.
 *
 * Security model (Host/Origin loopback checks, constant-time bearer compare,
 * random port, in-process secret, body cap, error→status mapping) follows
 * corrinehu/dsh-workbuddy-connect (MIT, Copyright (c) 2026 Corrine Hu), which
 * designed and validated it.
 *
 * @module dsh-workbuddy-xdpool/shim
 */

import { randomBytes, timingSafeEqual } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { dirname } from 'node:path'
import { Readable } from 'node:stream'
import type { WorkBuddyAccountPool } from './accounts'
import type { WorkBuddyCatalog } from './catalog'
import { parseRateLimitReset, WorkBuddyUpstreamClient, type UpstreamErrorKind, type WorkBuddyRegion } from './upstream'

export interface ShimLogger {
  info?(...args: unknown[]): void
  warn(...args: unknown[]): void
  error(...args: unknown[]): void
}

export interface WorkBuddyShim {
  ready: Promise<void>
  baseUrl(): string
  /** The bound loopback port; 0 until `ready` resolves. */
  port(): number
  /** This run's secret. It does not survive the process and the host never sees it. */
  token(): string
  /**
   * The persistent token the host is configured to send.
   *
   * PI-Desktop declares this provider with an API-key `authKind`, so the key the
   * operator pasted into the provider row arrives as `Authorization: Bearer`.
   * That key has to outlive the process, so it is the contents of `tokenPath()`
   * rather than something minted per run. Empty when no file could be used.
   */
  hostToken(): string
  /** Absolute path of the file holding the persistent token; '' when there is none. */
  tokenPath(): string
  close(): Promise<void>
}

export interface WorkBuddyShimOptions {
  pool: WorkBuddyAccountPool
  client: WorkBuddyUpstreamClient
  catalog: WorkBuddyCatalog
  logger?: ShimLogger
  /**
   * Restrict this shim to one gateway. Two shims run side by side — one
   * per region — and each must only ever draw accounts that belong to its
   * own gateway. Absent means "every account" (a single-region deployment).
   */
  region?: WorkBuddyRegion
  /**
   * Preferred loopback port, tried at listen time. The host reads this
   * provider's base URL out of the manifest before the plugin process starts,
   * so the address has to be stable across restarts — an ephemeral port would
   * leave the published provider row pointing at nothing. 0 (the default)
   * asks the OS for any free port, which is what tests want.
   */
  port?: number
  /** Max accounts to try per request before giving up. */
  maxAttempts?: number
  /**
   * File holding the persistent token the host is configured to send.
   *
   * The host cannot know this run's secret, so the plugin also accepts a token
   * that survives restarts: this file, created on first use with mode 0600 and
   * reused forever after. `ensureHostToken` mints and reads it; nothing here
   * ever deletes it, because it is the host's credential, not this process's.
   * Absent means "no persistent token", which is what the strict-auth tests want.
   */
  tokenPath?: string
}

const REQUEST_BODY_LIMIT = 64 * 1024 * 1024
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]'])

/** HTTP status each upstream failure class surfaces as. */
const KIND_STATUS: Readonly<Record<UpstreamErrorKind, number>> = {
  hard_credit: 402,
  soft_rate: 429,
  session_dead: 401,
  not_found: 502,
  server: 502,
  client: 400,
}

function hostnameOfHost(host: string): string {
  let hostname = host.trim().toLowerCase()
  if (hostname.startsWith('[')) {
    const end = hostname.indexOf(']')
    return end === -1 ? hostname : hostname.slice(0, end + 1)
  }
  const colon = hostname.lastIndexOf(':')
  if (colon !== -1 && /^\d+$/.test(hostname.slice(colon + 1))) hostname = hostname.slice(0, colon)
  return hostname
}

/** Host must name loopback; drops DNS-rebinding attempts before routing. */
function hostIsLoopback(host: string | undefined): boolean {
  if (host === undefined || host.trim() === '') return false
  return LOOPBACK_HOSTS.has(hostnameOfHost(host))
}

/** A present Origin must be loopback; non-browser clients send none and pass. */
function originIsLoopback(origin: string | undefined): boolean {
  if (origin === undefined || origin.trim() === '') return true
  try {
    const { hostname } = new URL(origin)
    return LOOPBACK_HOSTS.has(hostname) || hostname === '::1'
  } catch {
    return false
  }
}

/** Chat POSTs must carry a JSON body type (blocks simple-request CSRF). */
function isJsonContentType(req: IncomingMessage): boolean {
  const type = req.headers['content-type']
  return typeof type === 'string' && type.trim().toLowerCase().startsWith('application/json')
}

function writeJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body)
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) })
  res.end(payload)
}

function writeOpenAIError(res: ServerResponse, status: number, kind: string, message: string): void {
  writeJson(res, status, { error: { message, type: kind, code: kind } })
}
/**
 * 401 with no body.
 *
 * An unauthenticated caller gets no oracle at all: not an error shape it can
 * distinguish from any other refusal, and nothing about this endpoint's state.
 */
function writeUnauthorized(res: ServerResponse): void {
  res.writeHead(401, { 'Content-Length': '0' })
  res.end()
}


/** True when an upstream failure body means the request overran the model's
 *  context window (OpenAI `context_length_exceeded`, WorkBuddy code 11115 /
 *  "input length too long"). Surfaced as a friendly hint, never auto-truncated. */
function isContextTooLong(body: string): boolean {
  if (body.includes('context_length_exceeded')) return true
  if (body.includes('input length too long')) return true
  if (body.includes('"code":11115')) return true
  if (/exceeds?\s+(the\s+)?(model\s+)?context\s+(window|limit)/iu.test(body)) return true
  return false
}

function readBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    req.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > REQUEST_BODY_LIMIT) {
        reject(new Error('request body too large'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks)))
    req.on('error', reject)
  })
}

/**
 * Read the persistent host token, minting it on first use.
 *
 * The host cannot learn a per-process secret: it declares this provider before
 * the plugin process exists. The credential it sends therefore has to be a value
 * the operator can paste into the provider row, which means it has to survive a
 * restart - so it lives in a 0600 file rather than in memory.
 *
 * Creation uses `wx`, so two processes racing at load converge on whichever file
 * won instead of overwriting each other's credential. Any failure returns ''
 * (no persistent token): the shim then accepts only this run's secret, which is
 * the strict behaviour, never "accept anything".
 *
 * Nothing in this plugin deletes the file - not `close()`, not `onUnload`: it is
 * the host's credential, and re-minting it would silently unhook the provider.
 */
export function ensureHostToken(file: string | undefined): string {
  if (file === undefined || file === '') return ''
  try {
    mkdirSync(dirname(file), { recursive: true })
    if (existsSync(file)) return readFileSync(file, 'utf8').trim()
    const minted = randomBytes(32).toString('hex')
    // A process with no entropy source must not manufacture an empty credential.
    if (minted === '') return ''
    try {
      writeFileSync(file, minted, { mode: 0o600, flag: 'wx' })
      return minted
    } catch (error: unknown) {
      // Lost the race: the winner's token is the credential.
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      return readFileSync(file, 'utf8').trim()
    }
  } catch {
    return ''
  }
}

export function createWorkBuddyShim(options: WorkBuddyShimOptions): WorkBuddyShim {
  const { pool, client, catalog } = options
  const region = options.region
  const logger = options.logger
  const maxAttempts = options.maxAttempts ?? 8

  // Per-process secret. It is NOT the host's credential: the host cannot know a
  // value minted inside a process it starts afterwards. It stays for the
  // plugin's own probes and for the tests that pin the strict behaviour.
  const SHARED_SECRET = randomBytes(32).toString('base64url')
  // The credential the host CAN be told: a token that outlives the process, so
  // the operator pastes it into this provider's API-key field once. The
  // declaration uses an API-key `authKind`, which is what makes the host send
  // the header at all - with `none` it strips the credential before sending.
  const HOST_TOKEN = ensureHostToken(options.tokenPath)

  /**
   * Constant-time comparison of a presented value against one expected value.
   *
   * An empty expected value never matches: a run that produced no credential
   * refuses callers instead of degrading into "accept anything". Length is
   * compared first because it is not secret and keeps `timingSafeEqual` usable.
   */
  function secretMatches(presented: Buffer, expected: string): boolean {
    if (expected === '') return false
    const wanted = Buffer.from(expected)
    if (presented.length !== wanted.length) return false
    return timingSafeEqual(presented, wanted)
  }

  /**
   * True for the two credentials this endpoint accepts, and nothing else.
   *
   *  - this run's secret, which never leaves the process;
   *  - the persistent host token, which is the key the operator pasted into the
   *    provider row, and which the host therefore sends as `Authorization`.
   *
   * Accepting any bearer made the per-run secret dead: every local process that
   * can reach 127.0.0.1 could POST /v1/chat/completions and have it proxied with
   * the user's own WorkBuddy token, i.e. spend their quota. The loopback bind
   * and the Host/Origin guards above are not identity - they only stop a browser
   * page on this machine from reaching the endpoint - so the credential has to
   * do the work. A missing header, the host's `pi-desktop-no-auth` sentinel, and
   * every wrong, truncated or extended token are still refused.
   */
  function bearerOk(req: IncomingMessage): boolean {
    const header = req.headers.authorization
    if (typeof header !== 'string') return false
    const match = /^Bearer\s+(.+)$/i.exec(header.trim())
    // No header, a non-bearer scheme, or `Bearer` with an empty value.
    if (match === null) return false
    const presented = Buffer.from(match[1] as string)
    return secretMatches(presented, SHARED_SECRET) || secretMatches(presented, HOST_TOKEN)
  }

  const server: Server = createServer((req, res) => {
    void handle(req, res)
  })

  const ready = new Promise<void>((resolve, reject) => {
    server.once('listening', () => resolve())
    server.once('error', reject)
  })
  server.listen(options.port ?? 0, '127.0.0.1')

  /** The bound port, or 0 before `listening` (or after close). */
  const port = (): number => {
    const address = server.address()
    return address === null || typeof address === 'string' ? 0 : address.port
  }
  const baseUrl = (): string => {
    const address = server.address()
    if (address === null || typeof address === 'string') {
      throw new Error('workbuddy shim has no listening address')
    }
    return `http://127.0.0.1:${address.port}`
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      if (!hostIsLoopback(req.headers.host)) {
        writeOpenAIError(res, 403, 'host_not_allowed', 'Host header must name the loopback interface')
        return
      }
      if (!originIsLoopback(req.headers.origin)) {
        writeOpenAIError(res, 403, 'origin_not_allowed', 'Origin must be a loopback origin')
        return
      }
      const url = req.url ?? '/'
      // Liveness for the operator, deliberately unauthenticated: it answers
      // "the process is up and this endpoint is bound" and carries nothing
      // else - no pool state, no account labels, no model list.
      if (req.method === 'GET' && (url === '/healthz' || url === '/healthz/')) {
        writeJson(res, 200, { ok: true })
        return
      }
      // Everything else needs this run's secret. A request that cannot present
      // it is refused before any route runs, and gets a 401 with no body so the
      // caller learns nothing about what is behind this port.
      if (!bearerOk(req)) {
        writeUnauthorized(res)
        return
      }
      if (req.method === 'GET' && (url === '/v1/models' || url === '/v1/models/')) {
        // Serve the user's SELECTION, not the raw upstream roster.
        //
        // The host discovers a provider's models by calling this route (the
        // rows it writes land with `source = 'discovered'`), so whatever is
        // returned here is what the model picker offers. Publishing `current()`
        // meant a model the user disabled in the panel stayed in the picker:
        // the saved selection had nowhere to take effect. `visible()` applies
        // enable/disable, image support and the context cap.
        //
        // An empty list is never returned: the host rejects a provider whose
        // discovery came back empty, which would strip the group entirely. A
        // selection that disables everything falls back to the full roster.
        const selected = catalog.visible()
        const served = selected.length > 0 ? selected : catalog.current()
        writeJson(res, 200, {
          object: 'list',
          data: served.map(model => ({
            id: model.id,
            object: 'model',
            created: 0,
            owned_by: 'workbuddy',
          })),
        })
        return
      }
      if (req.method === 'POST' && (url === '/v1/chat/completions' || url === '/v1/chat/completions/')) {
        await chatCompletions(req, res)
        return
      }
      writeOpenAIError(res, 404, 'not_found', `no such route: ${req.method} ${url}`)
    } catch (error: unknown) {
      if (!res.headersSent) writeOpenAIError(res, 500, 'internal', String(error))
      else res.end()
    }
  }

  /**
   * Serve one chat completion, rotating accounts on rate limits.
   *
   * A rate-limited account is cooled for exactly the window the upstream
   * reports (when parseable) and the next account is tried immediately, so a
   * pool with any healthy member never surfaces a 429 to the caller.
   */
  async function chatCompletions(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!isJsonContentType(req)) {
      writeOpenAIError(res, 415, 'unsupported_media_type', 'Content-Type must be application/json')
      return
    }

    const raw = (await readBody(req)).toString('utf8')
    const prepared = client.prepareChatBody(raw)
    const controller = new AbortController()
    req.on('close', () => controller.abort())

    // The request's target model. The upstream rate limit is per-model ("可切换
    // 其他模型继续使用"), so cooldowns are keyed by (account, model): a 429 on
    // `hy4-preview` only cools that model on the account, never the whole one.
    let modelId: string | undefined
    try {
      const parsed = JSON.parse(raw) as { model?: unknown }
      modelId = typeof parsed.model === 'string' && parsed.model !== '' ? parsed.model : undefined
    } catch {
      modelId = undefined
    }

    const tried: string[] = []
    let last: { kind: UpstreamErrorKind; status: number; message: string } | undefined
    let exhaustedByRateLimit = false

    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      if (controller.signal.aborted) return

      const account = await pool.acquire(modelId, region)
      if (account === undefined) {
        // Distinguish "never signed in" from "every account is rate-limited":
        // they need opposite remedies, so they must not share a status code.
        if (exhaustedByRateLimit && last !== undefined) {
          const subject = modelId === undefined
            ? 'every WorkBuddy account is rate-limited'
            : `every account is rate-limited for model ${modelId}`
          writeOpenAIError(
            res,
            KIND_STATUS[last.kind],
            last.kind,
            `${subject} (tried ${tried.length}: ${tried.join(', ')}); ` +
              `resets at the upstream window — ${last.message.slice(0, 200)}`,
          )
          return
        }
        writeOpenAIError(
          res,
          401,
          'not_signed_in',
          'no WorkBuddy credential found; sign in on the desktop app (or set WORKBUDDY_AUTH_FILE)',
        )
        return
      }
      tried.push(account.label)

      const result = await client.chatStream(account.credential, prepared, controller.signal)

      if (result.ok) {
        logger?.info?.(`dsh-workbuddy-xdpool: served by ${account.label}`)
        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          'Connection': 'keep-alive',
          'X-Accel-Buffering': 'no',
        })
        let sawDone = false
        const body = Readable.fromWeb(result.response.body as Parameters<typeof Readable.fromWeb>[0])
        body.on('data', (chunk: Buffer) => {
          if (chunk.includes('[DONE]')) sawDone = true
        })
        body.on('error', (error: unknown) => {
          logger?.warn('dsh-workbuddy-xdpool: upstream stream failed mid-flight', error)
          if (!sawDone && res.writable) res.end('data: [DONE]\n\n')
        })
        body.pipe(res)
        return
      }

      last = { kind: result.kind, status: result.status, message: result.message }

      // A dead session is recoverable: refresh the token and retry the request.
      if (result.kind === 'session_dead') {
        logger?.warn(`dsh-workbuddy-xdpool: ${account.label} session dead; refreshing token and retrying`)
        await pool.refreshAccount(account.id)
        continue
      }

      // Rotate only on rate limits; other failures are terminal for this request.
      if (result.kind !== 'soft_rate') break

      exhaustedByRateLimit = true
      // Cool only this model on this account; the account's other models stay
      // usable (the upstream explicitly allows switching to another model).
      pool.penalize(account.id, parseRateLimitReset(result.message), modelId)
      logger?.warn(
        `dsh-workbuddy-xdpool: ${account.label} rate-limited on ${modelId ?? '(no model)'} ` +
          `(attempt ${attempt + 1}/${maxAttempts}); rotating`,
      )
    }

    if (last === undefined) {
      writeOpenAIError(res, 500, 'internal', 'chat request exhausted without a result')
      return
    }
    // A context-window overrun is a clear, actionable condition — surface a
    // friendly hint instead of a bare upstream echo. The provider must NOT
    // silently truncate or summarise the user's conversation (that drops
    // context and can answer wrongly); the right move is telling the user.
    if (isContextTooLong(last.message)) {
      const subject = modelId === undefined
        ? 'the conversation exceeds this model\'s context window'
        : `the conversation exceeds ${modelId}'s context window`
      writeOpenAIError(
        res,
        400,
        'context_length_exceeded',
        `${subject}. Shorten the conversation, start a new chat, or pick a model with a larger window ` +
          `(e.g. hy4-preview).`,
      )
      return
    }
    writeOpenAIError(
      res,
      KIND_STATUS[last.kind],
      last.kind,
      `workbuddy upstream ${last.kind} (http ${last.status}) after ${tried.length} account(s) [${tried.join(' → ')}]: ${last.message.slice(0, 400)}`,
    )
  }

  return {
    ready,
    baseUrl,
    port,
    token: () => SHARED_SECRET,
    hostToken: () => HOST_TOKEN,
    tokenPath: () => options.tokenPath ?? '',
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close(() => resolve())
        server.closeAllConnections()
        server.once('error', reject)
      }),
  }
}

//

// Derived from dsh-xai (https://github.com/MirDie/dsh-xai), Apache-2.0.

// Modified for dsh-grok-kit — see NOTICE for the full attribution.

//

/** Same-origin Web settings routes for xAI Grok OAuth. */

import type { IncomingMessage, ServerResponse } from 'node:http'
import type { AuthEvent, AuthPrompt } from '@earendil-works/pi-ai'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-host-webserver'
import { loginXaiOAuthSession, importXaiOAuthSession, xaiOAuthAuthStatus } from './auth.ts'
import type { CatalogSource } from './catalog.ts'
import { probeGrokAuth } from './grok-import.ts'
import { readXaiProxySettings, setQuotaCompatibilityMode, setXaiProxyUrl, validProxyUrl, writeStoredProxySettings } from './proxy.ts'
import { safeMessage } from './redact.ts'
import { MEDIA_TOOL_KEYS, mediaEnableNeedsConfirmation } from './media-options.ts'
import {
  presentPluginOptions,
  readStoredOptions,
  sanitizeStoredOptions,
  type StoredPluginOptions,
  writeStoredOptions,
} from './options.ts'
import type { XaiOAuthSession } from './session.ts'

export const XAI_OAUTH_AUTH_STATUS_PATH = '/plugins/dsh-grok-kit/auth/status'
export const XAI_OAUTH_AUTH_LOGIN_PATH = '/plugins/dsh-grok-kit/auth/login'
export const XAI_OAUTH_AUTH_IMPORT_PATH = '/plugins/dsh-grok-kit/auth/import'
export const XAI_OAUTH_AUTH_LOGOUT_PATH = '/plugins/dsh-grok-kit/auth/logout'
export const XAI_OAUTH_AUTH_MODELS_PATH = '/plugins/dsh-grok-kit/auth/models'
export const XAI_OAUTH_AUTH_PROXY_PATH = '/plugins/dsh-grok-kit/auth/proxy'
export const XAI_OAUTH_AUTH_OPTIONS_PATH = '/plugins/dsh-grok-kit/auth/options'

/** Known option keys; POST accepts null / '' to remove an explicit override. */
const OPTION_KEYS: ReadonlyArray<keyof StoredPluginOptions> = [
  'backendSearch',
  'nestedSearchTools',
  'statefulResponses',
  'imagineTool',
  'editTool',
  'videoTool',
  'mediaRiskAcknowledged',
  'videoModel',
  'videoMaxBytes',
  'searchModel',
  'searchMaxResults',
  'webSearchTimeoutMs',
  'xSearchTimeoutMs',
]

/** Merge a partial POST body over the stored overrides (null / '' removes). */
export function mergeStoredOptionsPatch(
  current: StoredPluginOptions,
  patch: unknown,
): StoredPluginOptions {
  if (typeof patch !== 'object' || patch === null || Array.isArray(patch)) return current
  const next: Record<string, unknown> = { ...current }
  for (const key of OPTION_KEYS) {
    if (!(key in patch)) continue
    const value = (patch as Record<string, unknown>)[key]
    // Reset revokes consent even if an old Cordis/profile config says true.
    if (key === 'mediaRiskAcknowledged' && (value === null || value === undefined || value === '')) next[key] = false
    else if (value === null || value === undefined || value === '') delete next[key]
    else next[key] = value
  }
  // Return next directly — spreading current again would resurrect deleted keys.
  return next as StoredPluginOptions
}

export type XaiOAuthWebAuthStatus =
  | { status: 'signed-out'; grokImportAvailable: boolean; sharedGrokAuth: boolean }
  | { status: 'signing-in'; url?: string; userCode?: string; grokImportAvailable: boolean; sharedGrokAuth: boolean }
  | {
    status: 'signed-in'
    models: string[]
    available: string[]
    selected: string[]
    catalogSource: CatalogSource
    catalogError?: string
    /** A failed reauthorization need not invalidate the saved account. */
    loginError?: string
    grokImportAvailable: boolean
    sharedGrokAuth: boolean
  }
  | { status: 'error'; message: string; grokImportAvailable: boolean; sharedGrokAuth: boolean }

export interface LoginChallenge {
  url: string
  userCode?: string
}

function waitForPromptAbort(prompt: AuthPrompt): Promise<string> {
  const signal = prompt.signal
  if (signal === undefined) return new Promise<string>(() => {})
  if (signal.aborted) return Promise.reject(signal.reason)
  return new Promise<string>((_resolve, reject) => {
    signal.addEventListener('abort', () => { reject(signal.reason) }, { once: true })
  })
}

async function grokImportAvailable(): Promise<boolean> {
  return (await probeGrokAuth()).available
}

/** One lifecycle owner for the device-code poller, challenge, and public status. */
export class XaiOAuthWebAuth {
  private state: XaiOAuthWebAuthStatus = { status: 'signed-out', grokImportAvailable: false, sharedGrokAuth: false }
  private operation: Promise<void> | undefined
  private cancellation: AbortController | undefined
  private challenge: LoginChallenge | undefined
  private challengeWaiters: Array<{ resolve(value: LoginChallenge): void; reject(error: unknown): void }> = []
  /** Serializes import/logout against each other and against an in-flight login. */
  private exclusive: Promise<void> = Promise.resolve()
  private exclusivePending = 0
  /** Retained across status/catalog reads; cleared by the next auth action. */
  private loginError: string | undefined

  constructor(
    private readonly session: XaiOAuthSession,
    /** Invalidate account-scoped views/cache even if catalog refresh later fails. */
    private readonly onAccountChange: () => void = () => undefined,
  ) {}

  async status(): Promise<XaiOAuthWebAuthStatus> {
    if (this.operation !== undefined) return this.state
    if (this.state.status === 'error') {
      const failed = this.state
      const stored = await this.readStoredStatus()
      // A newer login/import/logout wins over this asynchronous recovery read.
      if (this.operation !== undefined || this.state !== failed) return this.state
      if (stored.status === 'signed-in') {
        this.state = stored
        return this.state
      }
      return { ...failed, grokImportAvailable: stored.grokImportAvailable, sharedGrokAuth: stored.sharedGrokAuth }
    }
    return this.readStoredStatus()
  }

  async signIn(): Promise<LoginChallenge> {
    // Never start a login over a running import/logout (or the reverse):
    // the TOCTOU would interleave two credential writers.
    while (this.exclusivePending > 0) await this.exclusive
    if (this.operation === undefined) this.start()
    if (this.challenge !== undefined) return this.challenge
    return new Promise<LoginChallenge>((resolve, reject) => {
      this.challengeWaiters.push({ resolve, reject })
    })
  }

  async importGrok(): Promise<void> {
    await this.runExclusive(async () => {
      await importXaiOAuthSession(this.session)
      this.challenge = undefined
      this.state = await this.readStoredStatus()
    })
  }

  async setModels(ids: readonly string[]): Promise<void> {
    await this.session.setSelectedModels(ids)
    this.state = await this.readStoredStatus()
  }

  async signOut(): Promise<void> {
    await this.runExclusive(async () => {
      await this.session.logout()
      this.state = {
        status: 'signed-out',
        grokImportAvailable: await grokImportAvailable() && !this.session.store.sharedWithGrokCli,
        sharedGrokAuth: this.session.store.sharedWithGrokCli,
      }
      this.challenge = undefined
    })
  }

  async dispose(): Promise<void> {
    this.cancellation?.abort(new Error('xAI Grok plugin disposed'))
    await this.operation?.catch(() => undefined)
  }

  /** Cancel any running login, then run one credential-mutating action exclusively. */
  private runExclusive(fn: () => Promise<void>): Promise<void> {
    const run = this.exclusive.then(async () => {
      this.cancellation?.abort(new Error('xAI Grok sign-in cancelled'))
      await this.operation?.catch(() => undefined)
      this.loginError = undefined
      this.onAccountChange()
      try { await fn() } finally { this.onAccountChange() }
    })
    this.exclusivePending += 1
    this.exclusive = run.catch(() => undefined)
    return run.finally(() => { this.exclusivePending -= 1 })
  }

  private start(): void {
    this.loginError = undefined
    this.onAccountChange()
    const cancellation = new AbortController()
    this.cancellation = cancellation
    this.challenge = undefined
    this.state = { status: 'signing-in', grokImportAvailable: false, sharedGrokAuth: this.session.store.sharedWithGrokCli }
    this.operation = loginXaiOAuthSession({
      signal: cancellation.signal,
      prompt: prompt => prompt.type === 'select'
        ? Promise.resolve(prompt.options.some(option => option.id === 'oauth') ? 'oauth' : prompt.options[0]?.id ?? 'oauth')
        : waitForPromptAbort(prompt),
      notify: event => { this.onEvent(event) },
    }, this.session).then(
      async () => {
        this.state = await this.readStoredStatus()
      },
      (error: unknown) => {
        this.rejectChallenge(error)
        const message = safeMessage(error)
        this.loginError = message
        this.state = {
          status: 'error',
          message,
          grokImportAvailable: false,
          sharedGrokAuth: this.session.store.sharedWithGrokCli,
        }
      },
    ).finally(() => {
      this.onAccountChange()
      this.operation = undefined
      this.cancellation = undefined
    })
  }

  private onEvent(event: AuthEvent): void {
    if (event.type === 'device_code') {
      this.acceptChallenge({
        url: event.verificationUri,
        ...event.userCode.length > 0 ? { userCode: event.userCode } : {},
      })
      return
    }
    if (event.type === 'auth_url') {
      this.acceptChallenge({ url: event.url })
    }
  }

  private acceptChallenge(challenge: LoginChallenge): void {
    try {
      const url = new URL(challenge.url)
      if (url.protocol !== 'https:') {
        const error = new Error('xAI returned an unsafe authorization URL')
        this.cancellation?.abort(error)
        this.rejectChallenge(error)
        return
      }
    } catch {
      const error = new Error('xAI returned an invalid authorization URL')
      this.cancellation?.abort(error)
      this.rejectChallenge(error)
      return
    }
    this.challenge = challenge
    this.state = {
      status: 'signing-in',
      url: challenge.url,
      grokImportAvailable: false,
      sharedGrokAuth: this.session.store.sharedWithGrokCli,
      ...challenge.userCode === undefined ? {} : { userCode: challenge.userCode },
    }
    for (const waiter of this.challengeWaiters.splice(0)) waiter.resolve(challenge)
  }

  private async readStoredStatus(): Promise<XaiOAuthWebAuthStatus> {
    const [stored, grok] = await Promise.all([xaiOAuthAuthStatus(this.session.store), grokImportAvailable()])
    const shared = this.session.store.sharedWithGrokCli
    if (!stored.authenticated) {
      return { status: 'signed-out', grokImportAvailable: grok && !shared, sharedGrokAuth: shared }
    }
    const available = this.session.availableModels().map(model => model.id)
    const selected = this.session.selectedModelIds()
    return {
      status: 'signed-in',
      models: this.session.visibleModels().map(model => model.id),
      available,
      selected: selected ?? available,
      catalogSource: this.session.catalogSource,
      grokImportAvailable: grok && !shared,
      sharedGrokAuth: shared,
      ...this.session.catalogError === undefined ? {} : { catalogError: this.session.catalogError },
      ...this.loginError === undefined ? {} : { loginError: this.loginError },
    }
  }

  private rejectChallenge(error: unknown): void {
    for (const waiter of this.challengeWaiters.splice(0)) waiter.reject(error)
  }
}

function loopbackHostname(hostHeader: string): string | undefined {
  // Handles `127.0.0.1:3080`, `localhost:3080`, `[::1]:3080`.
  const hostname = hostHeader.startsWith('[')
    ? hostHeader.slice(1, hostHeader.indexOf(']'))
    : hostHeader.split(':')[0]
  if (hostname === undefined || hostname.length === 0) return undefined
  const lower = hostname.toLowerCase()
  return lower === '127.0.0.1' || lower === 'localhost' || lower === '::1' ? lower : undefined
}

function trustedRequest(req: IncomingMessage): boolean {
  return isTrustedRequest(req.socket.remoteAddress, req.headers, req.method ?? 'GET')
}

/**
 * Owner-only gate for plugin Web routes. `peer === undefined` keeps
 * compatibility with 0.3 hosts and direct handler calls; on 0.4+ a defined
 * peer is allowed only when its principal is the local owner (not, e.g., a
 * shared-viewer principal).
 */
export function isOwnerPeer(peer: unknown): boolean {
  if (peer === undefined) return true
  if (typeof peer !== 'object' || peer === null) return false
  const principal = (peer as { principal?: unknown }).principal
  if (typeof principal !== 'object' || principal === null) return false
  return (principal as { kind?: unknown }).kind === 'owner'
}

/** Trust header/remote shape for the plugin's Web routes. Exported for tests. */
export function isTrustedRequest(
  remote: string | undefined,
  headers: {
    host?: string | undefined
    origin?: string | undefined
    'sec-fetch-site'?: string | undefined
    'sec-fetch-mode'?: string | undefined
  },
  method: string,
): boolean {
  if (remote !== '127.0.0.1' && remote !== '::1' && remote !== '::ffff:127.0.0.1') return false
  const host = headers.host
  if (host === undefined) return false
  // PIN the Host header to an explicit loopback name on every trust path
  // below, including the desktop-shell allowances. Otherwise a DNS-rebinding
  // page (attacker domain resolving to 127.0.0.1) satisfies the same-origin
  // check with a same-host origin while the request really originates from a
  // hostile page — enough to CSRF login/import/logout or to install a proxy
  // URL that later captures the x.ai bearer.
  if (loopbackHostname(host) === undefined) return false
  const origin = headers.origin
  // The DeepSeek desktop shell serves its renderer over the custom `dsh-app`
  // scheme and forwards UI requests to the local HTTP server carrying that
  // Origin. It can never satisfy the HTTP same-origin check below, and a
  // browser page cannot forge this value (browsers only emit their own
  // http(s) origin), so an exact allow-list entry is safe. Some shell proxy
  // paths also forward `sec-fetch-site: cross-site`, which is not meaningful
  // for a custom-scheme page; the desktop origin is accepted before both.
  if (origin !== undefined && origin.trim().toLowerCase() === 'dsh-app://app') return true
  if (headers['sec-fetch-site'] === 'cross-site') return false
  if (origin === undefined) {
    if (method === 'GET') return true
    // The DeepSeek desktop shell forwards UI requests after stripping `origin`
    // and `sec-fetch-site` but keeping the renderer's `sec-fetch-mode` (a
    // fetch shows `cors`). A legacy browser without Fetch Metadata sends
    // cross-site form POSTs carrying neither Origin nor any sec-fetch-* header;
    // requiring the marker blocks that while the shell-forwarded shape passes.
    //
    // Declared trade-offs (reviewed): accepting the marker re-opens the
    // local-process write slot the old Origin-on-writes rule closed. Note the
    // marker is NOT a shell identity proof — Node's default undici fetch sends
    // exactly this shape (`sec-fetch-mode: cors`, no origin, no site), so any
    // local fetch-based client passes too. That is accepted: a local process
    // gains no new capability, since it can already read `~/.grok/auth.json`
    // (the bearer itself) directly. And trusting the `dsh-app://app` origin
    // means the desktop renderer is trusted to the same extent as the
    // same-origin page on the supported `dsh web` path.
    return (headers['sec-fetch-mode'] ?? '') !== ''
  }
  try {
    return new URL(origin).host === new URL(`http://${host}`).host
  } catch {
    return false
  }
}

/** Client-side request error (bad content-type / bad body); reported as 400. */
class BadRequestError extends Error {}

/** Request body exceeded the read ceiling; reported as 413. */
class PayloadTooLargeError extends Error {}

const MAX_JSON_BODY_BYTES = 1024 * 1024

/**
 * Accept a JSON body: no content-type header (no body) or application/json.
 * A cross-site form cannot send application/json, so this rejects form posts;
 * same-origin checks in trustedRequest() are the primary CSRF gate.
 */
export function jsonContentTypeAccepted(contentType: string): boolean {
  if (contentType === '') return true
  return contentType.toLowerCase().split(';')[0].trim() === 'application/json'
}

/** Shared JSON admission error classification for plugin-owned Web routes. */
export function errorStatus(error: unknown): number {
  if (error instanceof PayloadTooLargeError) return 413
  if (error instanceof BadRequestError) return 400
  if (error instanceof SyntaxError) return 400
  return 500
}

/** Read a JSON body with a hard size ceiling (exported for tests). */
export async function readJson(req: IncomingMessage): Promise<unknown> {
  if (!jsonContentTypeAccepted(req.headers['content-type'] ?? '')) {
    throw new BadRequestError('content-type must be application/json')
  }
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    size += buf.byteLength
    if (size > MAX_JSON_BODY_BYTES) throw new PayloadTooLargeError('request body too large')
    chunks.push(buf)
  }
  const text = Buffer.concat(chunks).toString('utf8').trim()
  if (text.length === 0) return {}
  return JSON.parse(text) as unknown
}

function json(res: ServerResponse, status: number, value: unknown): void {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  })
  res.end(JSON.stringify(value))
}

function optionsResponse(cordisConfig: Record<string, unknown>, stored: StoredPluginOptions) {
  const presented = presentPluginOptions(cordisConfig, stored)
  return {
    options: presented.effective,
    stored: presented.stored,
    effective: presented.effective,
    sources: presented.sources,
  }
}

/** Register the plugin-owned OAuth routes when the Web server is composed. */
export function registerXaiOAuthAuthRoutes(
  ctx: Context,
  session: XaiOAuthSession,
  cordisConfig: Record<string, unknown> = {},
  onAccountChange?: () => void,
  onNetworkChange?: () => void,
): void {
  const auth = new XaiOAuthWebAuth(session, onAccountChange)
  const configProxyUrl = typeof cordisConfig.proxyUrl === 'string' ? cordisConfig.proxyUrl : undefined
  // Serialize the persisted pair and apply only after the atomic write succeeds.
  // URL-only clients preserve the mode selected in another tab.
  let proxyWrite = Promise.resolve()
  let disposed = false
  const networkActive = () => !disposed
  const saveProxySettings = (proxyUrl: string, mode: boolean | undefined) => {
    const pending = proxyWrite.then(async () => {
      if (!networkActive()) throw new Error('Network settings are no longer active')
      const settings = {
        proxyUrl,
        quotaCompatibilityMode: mode ?? readXaiProxySettings(configProxyUrl).quotaCompatibilityMode,
      }
      await writeStoredProxySettings(settings)
      // A write already in progress may finish, but unloading must not let a
      // late completion recreate a closed agent or mutate a new plugin owner.
      if (networkActive()) {
        setXaiProxyUrl(settings.proxyUrl)
        setQuotaCompatibilityMode(settings.quotaCompatibilityMode)
        onNetworkChange?.()
      }
      return settings
    })
    proxyWrite = pending.then(() => undefined, () => undefined)
    return pending
  }
  // Keep merge/check/write in order across tabs: a stale unrelated save must
  // not resurrect switches that another request just closed.
  let optionsWrite = Promise.resolve()
  const saveOptionsPatch = (body: unknown): Promise<StoredPluginOptions> => {
    const pending = optionsWrite.then(async () => {
      const current = readStoredOptions()
      const previous = presentPluginOptions(cordisConfig, current).effective
      const merged = sanitizeStoredOptions({ version: 1, options: mergeStoredOptionsPatch(current, body) })
      if (!previous.mediaRiskAcknowledged && typeof body === 'object' && body !== null
        && !Array.isArray(body) && 'mediaRiskAcknowledged' in body && body.mediaRiskAcknowledged === true) {
        // A first confirmation starts with all media off, ignoring old stored
        // and Cordis true switches. Only choices explicit in this request win.
        for (const key of MEDIA_TOOL_KEYS) merged[key] = key in body && (body as Record<string, unknown>)[key] === true
      }
      if (mediaEnableNeedsConfirmation(
        previous,
        presentPluginOptions(cordisConfig, merged).effective,
        body,
      )) throw new BadRequestError('Enabling media tools requires explicit mediaRiskAcknowledged: true in this request after reviewing the media risks.')
      await writeStoredOptions(merged)
      return merged
    })
    optionsWrite = pending.then(() => undefined, () => undefined)
    return pending
  }
  ctx.effect(() => {
    const routes = [
      ctx.webServer.register({
        kind: 'exact',
        path: XAI_OAUTH_AUTH_STATUS_PATH,
        handler: async (req, res, peer) => {
          if (req.method !== 'GET') return json(res, 405, { error: 'method not allowed' })
          if (!isOwnerPeer(peer) || !trustedRequest(req)) return json(res, 403, { error: 'forbidden' })
          json(res, 200, await auth.status())
        },
      }),
      ctx.webServer.register({
        kind: 'exact',
        path: XAI_OAUTH_AUTH_LOGIN_PATH,
        handler: async (req, res, peer) => {
          if (req.method !== 'POST') return json(res, 405, { error: 'method not allowed' })
          if (!isOwnerPeer(peer) || !trustedRequest(req)) return json(res, 403, { error: 'forbidden' })
          try {
            json(res, 200, await auth.signIn())
          } catch (error: unknown) {
            json(res, errorStatus(error), { error: safeMessage(error) })
          }
        },
      }),
      ctx.webServer.register({
        kind: 'exact',
        path: XAI_OAUTH_AUTH_IMPORT_PATH,
        handler: async (req, res, peer) => {
          if (req.method !== 'POST') return json(res, 405, { error: 'method not allowed' })
          if (!isOwnerPeer(peer) || !trustedRequest(req)) return json(res, 403, { error: 'forbidden' })
          try {
            await auth.importGrok()
            json(res, 200, await auth.status())
          } catch (error: unknown) {
            json(res, errorStatus(error), { error: safeMessage(error) })
          }
        },
      }),
      ctx.webServer.register({
        kind: 'exact',
        path: XAI_OAUTH_AUTH_MODELS_PATH,
        handler: async (req, res, peer) => {
          if (req.method !== 'POST') return json(res, 405, { error: 'method not allowed' })
          if (!isOwnerPeer(peer) || !trustedRequest(req)) return json(res, 403, { error: 'forbidden' })
          try {
            const body = await readJson(req)
            const selected = typeof body === 'object' && body !== null && 'selected' in body
              ? body.selected
              : undefined
            if (!Array.isArray(selected) || selected.some(id => typeof id !== 'string')) {
              return json(res, 400, { error: 'selected must be an array of model ids' })
            }
            await auth.setModels(selected)
            json(res, 200, await auth.status())
          } catch (error: unknown) {
            json(res, errorStatus(error), { error: safeMessage(error) })
          }
        },
      }),
      ctx.webServer.register({
        kind: 'exact',
        path: XAI_OAUTH_AUTH_PROXY_PATH,
        handler: async (req, res, peer) => {
          if (!isOwnerPeer(peer) || !trustedRequest(req)) return json(res, 403, { error: 'forbidden' })
          if (req.method === 'GET') {
            return json(res, 200, readXaiProxySettings(configProxyUrl))
          }
          if (req.method !== 'POST') return json(res, 405, { error: 'method not allowed' })
          try {
            const body = await readJson(req)
            const proxyUrl = typeof body === 'object' && body !== null && 'proxyUrl' in body
              ? body.proxyUrl
              : undefined
            if (typeof proxyUrl !== 'string') {
              return json(res, 400, { error: 'proxyUrl must be a string' })
            }
            const normalized = validProxyUrl(proxyUrl)
            if (normalized === undefined) {
              return json(res, 400, { error: 'proxyUrl must be a valid http:// or https:// URL' })
            }
            const mode = typeof body === 'object' && body !== null && 'quotaCompatibilityMode' in body
              ? body.quotaCompatibilityMode : undefined
            if (mode !== undefined && typeof mode !== 'boolean') {
              return json(res, 400, { error: 'quotaCompatibilityMode must be a boolean' })
            }
            json(res, 200, await saveProxySettings(normalized, mode))
          } catch (error: unknown) {
            json(res, errorStatus(error), { error: safeMessage(error) })
          }
        },
      }),
      ctx.webServer.register({
        kind: 'exact',
        path: XAI_OAUTH_AUTH_OPTIONS_PATH,
        handler: async (req, res, peer) => {
          if (!isOwnerPeer(peer) || !trustedRequest(req)) return json(res, 403, { error: 'forbidden' })
          if (req.method === 'GET') {
            return json(res, 200, optionsResponse(cordisConfig, readStoredOptions()))
          }
          if (req.method !== 'POST') return json(res, 405, { error: 'method not allowed' })
          try {
            const body = await readJson(req)
            const merged = await saveOptionsPatch(body)
            // Respond with effective values so the UI matches runtime, plus
            // the sanitized stored document (invalid/out-of-range dropped).
            json(res, 200, optionsResponse(cordisConfig, merged))
          } catch (error: unknown) {
            json(res, errorStatus(error), { error: safeMessage(error) })
          }
        },
      }),
      ctx.webServer.register({
        kind: 'exact',
        path: XAI_OAUTH_AUTH_LOGOUT_PATH,
        handler: async (req, res, peer) => {
          if (req.method !== 'POST') return json(res, 405, { error: 'method not allowed' })
          if (!isOwnerPeer(peer) || !trustedRequest(req)) return json(res, 403, { error: 'forbidden' })
          try {
            await auth.signOut()
            json(res, 200, await auth.status())
          } catch (error: unknown) {
            json(res, errorStatus(error), { error: safeMessage(error) })
          }
        },
      }),
    ]
    return async () => {
      disposed = true
      for (const dispose of routes) dispose()
      // Drain admitted disk writes before a replacement owner can save newer
      // settings. Cancel auth promptly while waiting for the settled queue.
      await Promise.all([proxyWrite, auth.dispose()])
    }
  }, 'dsh-grok-kit: Web OAuth routes')
}

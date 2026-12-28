/** Same-origin observed capabilities and account-scoped local video task routes. */
import type { IncomingMessage, ServerResponse } from 'node:http'
import { createHash } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-host-webserver'
import { errorStatus, isOwnerPeer, isTrustedRequest, readJson } from './auth-routes.ts'
import { sanitizeDiagnosticMessage, type CapabilityTracker } from './capabilities.ts'
import { VideoIdentityConflictError } from './video-core.ts'

export const GROK_CAPABILITIES_PATH = '/plugins/dsh-grok-kit/capabilities'
export const GROK_VIDEO_TASKS_PATH = '/plugins/dsh-grok-kit/video/tasks'
export const GROK_VIDEO_RESUME_PATH = '/plugins/dsh-grok-kit/video/resume'
export const GROK_VIDEO_CLEAR_PATH = '/plugins/dsh-grok-kit/video/tasks/clear'

export interface GrokCapabilityRouteOptions {
  tracker: CapabilityTracker
  videoEnabled: boolean | (() => boolean)
  authenticated: () => Promise<boolean>
  /** Optional for legacy callers; production supplies the stable OAuth partition. */
  identity?: () => Promise<string | undefined>
  /** Local-only, already account-partitioned task summaries; never performs upstream probes. */
  tasks: (identity?: string) => Promise<unknown[]>
  /** Queries/downloads one task already owned by the current account, never generates. */
  resume: (taskId: string, signal?: AbortSignal, identity?: string) => Promise<unknown>
  /**
   * Removes finished (`scope: 'done'`) or all (`scope: 'all'`) tasks of the
   * signed-in identity from the local store; never contacts the upstream and
   * never touches another account's records. Returns the count removed.
   * For `done` the rows are archived (hidden, still downloadable), so the
   * returned count means "hidden or removed" depending on the scope.
   * The route-captured identity is passed through and re-verified under the
   * manager's file lock before any mutation, so an OAuth switch mid-request
   * cannot delete the newly active account's records.
   */
  clear: (scope: 'done' | 'all', identity?: string) => Promise<number>
}

function trustedRequest(req: IncomingMessage): boolean {
  return isTrustedRequest(req.socket.remoteAddress, req.headers, req.method ?? 'GET')
}
function json(res: ServerResponse, status: number, value: unknown): void {
  if (res.destroyed) return
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  })
  res.end(JSON.stringify(value))
}

type Handler = (req: IncomingMessage, res: ServerResponse, peer?: unknown) => Promise<void>
function guarded(handler: Handler): Handler {
  return async (req, res, peer) => {
    try { await handler(req, res, peer) } catch (error) {
      // An identity conflict is a retryable 403, not a server fault: the
      // manager aborted before mutating anything, so the client can re-read
      // the current account's list and repeat the action if still intended.
      const status = error instanceof VideoIdentityConflictError ? 403 : errorStatus(error)
      const message = status === 413 ? 'request body too large'
        : status === 400 ? 'invalid video task request'
          : 'video task request failed'
      // Never echo JSON parse snippets, store paths, or arbitrary upstream errors.
      json(res, status, { error: message })
    }
  }
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
export function parseResumeBody(body: unknown): { taskId: string } | undefined {
  if (!isRecord(body) || Object.keys(body).length !== 1 || !('taskId' in body)) return undefined
  return typeof body.taskId === 'string' && UUID_PATTERN.test(body.taskId) ? { taskId: body.taskId } : undefined
}

/** Body of the clear route: scope plus an optional list-issued partition token. */
export function parseClearBody(body: unknown): { scope: 'done' | 'all'; partition?: string } | undefined {
  if (!isRecord(body) || !('scope' in body)) return undefined
  const keys = Object.keys(body)
  if (keys.length < 1 || keys.length > 2 || keys.some(key => key !== 'scope' && key !== 'partition')) return undefined
  const scope = body.scope
  if (scope !== 'done' && scope !== 'all') return undefined
  if (!('partition' in body)) return { scope }
  return typeof body.partition === 'string' && /^[a-f0-9]{64}$/.test(body.partition)
    ? { scope, partition: body.partition }
    : undefined
}

/** Irreversible opaque partition token; never exposes the stable identity. */
function partitionFor(identity: string | undefined): string | undefined {
  return identity === undefined ? undefined
    : createHash('sha256').update('dsh-grok-kit-video-partition:').update(identity).digest('hex')
}

/** Defense-in-depth projection: adding internal task fields must never expand the Web response. */
function publicTask(value: unknown): Record<string, unknown> {
  if (!isRecord(value) || typeof value.taskId !== 'string' || !UUID_PATTERN.test(value.taskId)) {
    throw new Error('invalid task summary')
  }
  const result: Record<string, unknown> = {}
  for (const key of ['taskId', 'state', 'model', 'createdAt', 'updatedAt', 'prompt', 'resolution'] as const) {
    if (typeof value[key] === 'string') result[key] = value[key]
  }
  if (typeof value.duration === 'number' && Number.isSafeInteger(value.duration)) result.duration = value.duration
  if (typeof value.error === 'string') result.error = sanitizeDiagnosticMessage(value.error)
  if (value.cleared === true) result.cleared = true
  const ref = value.attachment
  if (isRecord(ref) && typeof ref.attachmentId === 'string' && typeof ref.name === 'string'
    && typeof ref.bytes === 'number' && Number.isSafeInteger(ref.bytes) && ref.bytes > 0) {
    result.attachment = { attachmentId: ref.attachmentId, name: ref.name, bytes: ref.bytes }
  }
  return result
}

export function registerGrokCapabilityRoutes(ctx: Context, options: GrokCapabilityRouteOptions): void {
  const { tracker } = options
  const videoEnabled = (): boolean => typeof options.videoEnabled === 'function' ? options.videoEnabled() : options.videoEnabled
  const resumeAborts = new Set<AbortController>()
  const unchanged = async (identity: string | undefined): Promise<boolean> =>
    options.identity === undefined || (identity !== undefined && await options.identity() === identity)
  ctx.effect(() => {
    const routes = [
      ctx.webServer.register({
        kind: 'exact', path: GROK_CAPABILITIES_PATH,
        handler: guarded(async (req, res, peer) => {
          if (req.method !== 'GET') return json(res, 405, { error: 'method not allowed' })
          if (!isOwnerPeer(peer) || !trustedRequest(req)) return json(res, 403, { error: 'forbidden' })
          if (!await options.authenticated()) tracker.reset()
          json(res, 200, tracker.snapshot(videoEnabled()))
        }),
      }),
      ctx.webServer.register({
        kind: 'exact', path: GROK_VIDEO_TASKS_PATH,
        handler: guarded(async (req, res, peer) => {
          if (req.method !== 'GET') return json(res, 405, { error: 'method not allowed' })
          if (!isOwnerPeer(peer) || !trustedRequest(req)) return json(res, 403, { error: 'forbidden' })
          if (!videoEnabled()) return json(res, 409, { error: 'video is disabled by the plugin configuration' })
          // Capture the partition before any asynchronous admission/body work.
          // Otherwise a switch while authenticated() or readJson() is pending
          // could silently clear the newly active account instead of the one
          // that initiated the request.
          const identity = await options.identity?.()
          if (!await unchanged(identity)) return json(res, 403, { error: 'account cannot be identified' })
          if (!await options.authenticated()) {
            tracker.reset()
            return json(res, 403, { error: 'forbidden' })
          }
          const tasks = await options.tasks(identity)
          if (!await unchanged(identity)) return json(res, 403, { error: 'account changed or cannot be identified' })
          json(res, 200, {
            tasks: tasks.map(publicTask),
            ...partitionFor(identity) === undefined ? {} : { partition: partitionFor(identity) },
          })
        }),
      }),
      ctx.webServer.register({
        kind: 'exact', path: GROK_VIDEO_RESUME_PATH,
        handler: guarded(async (req, res, peer) => {
          if (req.method !== 'POST') return json(res, 405, { error: 'method not allowed' })
          if (!isOwnerPeer(peer) || !trustedRequest(req)) return json(res, 403, { error: 'forbidden' })
          if (!videoEnabled()) return json(res, 409, { error: 'video is disabled by the plugin configuration' })
          const identity = await options.identity?.()
          if (!await unchanged(identity)) return json(res, 403, { error: 'account cannot be identified' })
          if (!await options.authenticated()) {
            tracker.reset()
            return json(res, 403, { error: 'forbidden' })
          }
          const parsed = parseResumeBody(await readJson(req))
          if (parsed === undefined) return json(res, 400, { error: 'body must be exactly { taskId: <uuid> }' })
          if (!await unchanged(identity)) return json(res, 403, { error: 'account changed' })
          if (!videoEnabled()) return json(res, 409, { error: 'video is disabled by the plugin configuration' })
          const abort = new AbortController()
          resumeAborts.add(abort)
          const onClose = () => { if (!res.writableEnded) abort.abort(new Error('client disconnected')) }
          res.on('close', onClose)
          try {
            const result = await options.resume(parsed.taskId, abort.signal, identity)
            if (!await unchanged(identity)) return json(res, 403, { error: 'account changed' })
            json(res, 200, publicTask(result))
          } finally {
            res.off('close', onClose)
            resumeAborts.delete(abort)
          }
        }),
      }),
      ctx.webServer.register({
        kind: 'exact', path: GROK_VIDEO_CLEAR_PATH,
        handler: guarded(async (req, res, peer) => {
          if (req.method !== 'POST') return json(res, 405, { error: 'method not allowed' })
          if (!isOwnerPeer(peer) || !trustedRequest(req)) return json(res, 403, { error: 'forbidden' })
          if (!videoEnabled()) return json(res, 409, { error: 'video is disabled by the plugin configuration' })
          // Capture the partition before any asynchronous admission/body work.
          // Otherwise a switch while authenticated() or readJson() is pending
          // could silently clear the newly active account instead of the one
          // that initiated the request.
          const identity = await options.identity?.()
          if (!await unchanged(identity)) return json(res, 403, { error: 'account cannot be identified' })
          if (!await options.authenticated()) {
            tracker.reset()
            return json(res, 403, { error: 'forbidden' })
          }
          const parsed = parseClearBody(await readJson(req))
          if (parsed === undefined) return json(res, 400, { error: 'body must contain scope and an optional partition token' })
          if (!await unchanged(identity)) return json(res, 403, { error: 'account changed' })
          if (parsed.partition !== undefined && parsed.partition !== partitionFor(identity)) {
            return json(res, 403, { error: 'account changed since the task list was loaded' })
          }
          // Re-check like resume: config may have changed while the async
          // identity read was in flight.
          if (!videoEnabled()) return json(res, 409, { error: 'video is disabled by the plugin configuration' })
          const removed = await options.clear(parsed.scope, identity)
          if (!await unchanged(identity)) return json(res, 403, { error: 'account changed' })
          json(res, 200, { removed })
        }),
      }),
    ]
    return () => {
      for (const abort of resumeAborts) abort.abort(new Error('capability routes disposed'))
      resumeAborts.clear()
      for (const dispose of routes) dispose()
    }
  }, 'dsh-grok-kit: capability routes')
}

import { mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import type { AttachmentStore } from '@deepseek-ai/dsh-attachment'
import {
  ALLOWED_VIDEO_DOWNLOAD_HOSTS,
  VideoTaskManager,
  XAI_VIDEO_GENERATIONS_URL,
  isClearedTaskResult,
  isAllowedVideoDownloadUrl,
  type VideoCapabilityEvent,
} from '../src/video-core.ts'
import { MAX_VIDEO_MAX_BYTES } from '../src/video-config.ts'
import type { XaiOAuthTokenSource } from '../src/token-source.ts'

const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0])
const MP4 = Uint8Array.from([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0, 0, 0, 0])
const PNG_DATA_URI = `data:image/png;base64,${Buffer.from(PNG).toString('base64')}`
const PNG_REF = JSON.stringify({
  attachmentId: `sha256:${'a'.repeat(64)}`,
  mediaType: 'image/png',
  bytes: PNG.byteLength,
  width: 2,
  height: 2,
})

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

function deferred<T = void>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}

interface FetchHandlers {
  submit?: (init?: RequestInit) => Response | Promise<Response>
  poll?: (init?: RequestInit) => Response | Promise<Response>
  download?: (init?: RequestInit) => Response | Promise<Response>
}

/** URL-routed fetch mock: submission / status poll / video download. */
function routeFetch(handlers: FetchHandlers) {
  return vi.fn(async (input: unknown, init?: RequestInit): Promise<Response> => {
    const url = String(input)
    if (url === XAI_VIDEO_GENERATIONS_URL) return handlers.submit?.(init) ?? json({ request_id: 'req-1' })
    if (url.startsWith('https://api.x.ai/v1/videos/')) return handlers.poll?.(init) ?? json({ status: 'pending' })
    return handlers.download?.(init) ?? new Response(MP4, { status: 200 })
  })
}

/** saveFileStream mock that CONSUMES the stream like the real store does. */
function saver(options: { fail?: boolean; failBeforeRead?: boolean; failAfterFirstChunk?: boolean } = {}) {
  const chunkCounts = { chunks: 0 }
  const fn = vi.fn(async (input: { data: AsyncIterable<Uint8Array>; name?: string; signal?: AbortSignal }) => {
    if (options.failBeforeRead) throw new Error('attachment store write failed')
    let bytes = 0
    for await (const chunk of input.data) {
      chunkCounts.chunks += 1
      bytes += chunk.byteLength
      if (options.failAfterFirstChunk) throw new Error('attachment store write failed')
    }
    if (options.fail) throw new Error('attachment store write failed')
    return { attachmentId: `sha256:${'b'.repeat(64)}`, name: input.name ?? 'grok-video-test.mp4', bytes }
  })
  return Object.assign(fn, chunkCounts)
}

interface Harness {
  manager: VideoTaskManager
  fetchMock: ReturnType<typeof routeFetch>
  saveFileStream: ReturnType<typeof saver>
  refresh: ReturnType<typeof vi.fn>
  resolve: ReturnType<typeof vi.fn>
  events: VideoCapabilityEvent[]
}

function makeHarness(overrides: {
  fetchMock?: ReturnType<typeof routeFetch>
  saveFileStream?: ReturnType<typeof saver>
  identity?: () => Promise<string | undefined>
  storePath?: string
  maxVideoBytes?: number
  resolveToken?: (signal?: AbortSignal) => Promise<string | undefined>
  refresh?: (rejected: string, signal?: AbortSignal) => Promise<string | undefined>
  attachments?: unknown
} = {}): Harness {
  const saveFileStream = overrides.saveFileStream ?? saver()
  const resolve = vi.fn(async (signal?: AbortSignal) => overrides.resolveToken?.(signal) ?? 'tok')
  const refresh = vi.fn(async (rejected: string, signal?: AbortSignal) => overrides.refresh?.(rejected, signal))
  const tokens: XaiOAuthTokenSource = {
    available: () => true,
    resolve,
    refresh,
  }
  const events: VideoCapabilityEvent[] = []
  const fetchMock = overrides.fetchMock ?? routeFetch({})
  const manager = new VideoTaskManager({
    tokens,
    resolveAttachments: () => (overrides.attachments ?? { saveFileStream }) as unknown as AttachmentStore,
    identity: overrides.identity ?? (async () => 'acc-a'),
    fetch: fetchMock as unknown as typeof fetch,
    ...overrides.storePath === undefined ? {} : { storePath: overrides.storePath },
    ...overrides.maxVideoBytes === undefined ? {} : { maxVideoBytes: overrides.maxVideoBytes },
    onCapability: event => { events.push(event) },
  })
  return { manager, fetchMock, saveFileStream, refresh, resolve, events }
}

async function newStorePath(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'grok-video-'))
  return join(dir, 'tasks.json')
}

describe('isAllowedVideoDownloadUrl', () => {
  it('allows only the exact official https host', () => {
    expect(isAllowedVideoDownloadUrl('https://vidgen.x.ai/xai-vidgen-bucket/v.mp4')).toBe(true)
    expect(isAllowedVideoDownloadUrl('https://vidgen.x.ai:443/v.mp4')).toBe(true)
    expect(isAllowedVideoDownloadUrl('http://vidgen.x.ai/v.mp4')).toBe(false)
    expect(isAllowedVideoDownloadUrl('https://evil.example.com/v.mp4')).toBe(false)
    expect(isAllowedVideoDownloadUrl('https://vidgen.x.ai.evil.com/v.mp4')).toBe(false)
    expect(isAllowedVideoDownloadUrl('https://user:pass@vidgen.x.ai/v.mp4')).toBe(false)
    expect(isAllowedVideoDownloadUrl('https://vidgen.x.ai:8443/v.mp4')).toBe(false)
    expect(isAllowedVideoDownloadUrl('https://127.0.0.1/v.mp4')).toBe(false)
    expect(isAllowedVideoDownloadUrl('not a url')).toBe(false)
  })
  it('never includes a non-allowlisted host in the constant set', () => {
    expect([...ALLOWED_VIDEO_DOWNLOAD_HOSTS]).toEqual(['vidgen.x.ai'])
  })
})

describe('generate', () => {
  it('rejects missing file storage before a paid submission or token resolution', async () => {
    const harness = makeHarness({ storePath: await newStorePath(), attachments: {} })
    await expect(harness.manager.generate({ prompt: 'p', image: PNG_DATA_URI })).rejects.toThrow(/file attachment storage/)
    expect(harness.fetchMock).not.toHaveBeenCalled()
    expect(harness.resolve).not.toHaveBeenCalled()
    expect(await harness.manager.list()).toEqual([])
  })
  it('redacts transport credentials before returning or persisting an unknown submission', async () => {
    const storePath = await newStorePath()
    const harness = makeHarness({ storePath, fetchMock: routeFetch({ submit: () => {
      throw new Error('transport {"api_key":"private-api-key","key":"private-oauth-key"} https://vidgen.x.ai/v?sig=private-signature')
    } }) })
    const result = await harness.manager.generate({ prompt: 'p', image: PNG_DATA_URI })
    expect(result.state).toBe('submission-unknown')
    expect(JSON.stringify(result)).not.toMatch(/private-api-key|private-oauth-key|private-signature/)
    expect(await readFile(storePath, 'utf8')).not.toMatch(/private-api-key|private-oauth-key|private-signature/)
  })

  it('refuses streamless JSON without calling an unbounded text fallback', async () => {
    const text = vi.fn(async () => JSON.stringify({ request_id: 'req-unbounded' }))
    const streamless = { ok: true, status: 200, headers: new Headers(), body: null, text } as unknown as Response
    const harness = makeHarness({ storePath: await newStorePath(), fetchMock: routeFetch({ submit: () => streamless }) })
    const result = await harness.manager.generate({ prompt: 'p', image: PNG_DATA_URI })
    expect(result.state).toBe('submission-unknown')
    expect(result.error).toMatch(/not streamable/)
    expect(text).not.toHaveBeenCalled()
    await expect(harness.manager.status(result.taskId)).resolves.toMatchObject({ state: 'submission-unknown' })
    expect(harness.fetchMock).toHaveBeenCalledOnce()
  })

  it('submits once and files a pending task under the current identity', async () => {
    const storePath = await newStorePath()
    let sent: Record<string, unknown> | undefined
    let auth = ''
    const harness = makeHarness({
      storePath,
      fetchMock: routeFetch({
        submit: init => {
          sent = JSON.parse(String(init?.body))
          auth = String((init?.headers as Record<string, string>).authorization)
          return json({ request_id: 'req-1' })
        },
      }),
    })
    const result = await harness.manager.generate({ prompt: 'make it move', image: PNG_DATA_URI, duration: 6, resolution: '480p' })
    expect(result).toMatchObject({ state: 'pending', model: 'grok-imagine-video-1.5', prompt: 'make it move', duration: 6, resolution: '480p' })
    expect(result.taskId).toMatch(/^[0-9a-f-]{36}$/u)
    expect(result.error).toBeUndefined()
    expect(auth).toBe('Bearer tok')
    expect(sent).toEqual({
      model: 'grok-imagine-video-1.5',
      prompt: 'make it move',
      image: { url: PNG_DATA_URI },
      duration: 6,
      resolution: '480p',
    })
    // Internal request id is persisted but never exposed on the result.
    expect(JSON.stringify(result)).not.toContain('req-1')
    const stored = JSON.parse(await readFile(storePath, 'utf8')) as { tasks: Array<Record<string, unknown>> }
    expect(stored.tasks).toHaveLength(1)
    expect(stored.tasks[0]).toMatchObject({ taskId: result.taskId, identity: 'acc-a', state: 'pending', requestId: 'req-1' })
    expect(stored.tasks[0]?.error).toBeUndefined()
    const listed = await harness.manager.list()
    expect(listed).toEqual([expect.objectContaining({ taskId: result.taskId, state: 'pending' })])
  })

  it('keeps one task id from the pre-POST placeholder to the final state (billing context)', async () => {
    const storePath = await newStorePath()
    const harness = makeHarness({ storePath })
    const result = await harness.manager.generate({ prompt: 'p', image: PNG_DATA_URI })
    const stored = JSON.parse(await readFile(storePath, 'utf8')) as { tasks: Array<{ taskId: string; state: string }> }
    expect(stored.tasks).toHaveLength(1)
    expect(stored.tasks[0].taskId).toBe(result.taskId)
    expect(stored.tasks[0].state).toBe('pending')
  })

  it.each([
    ['bad duration', { prompt: 'p', image: PNG_DATA_URI, duration: 7 }, /duration must be one of 6, 10/],
    ['bad resolution', { prompt: 'p', image: PNG_DATA_URI, resolution: '1080p' }, /resolution must be one of 480p, 720p/],
    ['empty prompt', { prompt: '  ', image: PNG_DATA_URI }, /prompt must be a non-empty string/],
    ['empty image', { prompt: 'p', image: '' }, /image must be a non-empty source/],
    ['remote image URL', { prompt: 'p', image: 'https://example.com/x.png' }, /not accepted in this version/],
    ['bare path without host fs', { prompt: 'p', image: 'input.png' }, /host filesystem/],
  ])('rejects %s before any token, network or store write', async (_name, input, error) => {
    const storePath = await newStorePath()
    const harness = makeHarness({ storePath })
    await expect(harness.manager.generate(input as { prompt: string; image: string })).rejects.toThrow(error as RegExp)
    expect(harness.fetchMock).not.toHaveBeenCalled()
    expect(harness.resolve).not.toHaveBeenCalled()
    expect((JSON.parse(await readFile(storePath, 'utf8').catch(() => '{"tasks":[]}')) as { tasks: unknown[] }).tasks ?? []).toHaveLength(0)
  })

  it('reads a full attachment reference through the store and sends a data URI', async () => {
    const readImage = vi.fn(async () => ({ data: PNG }))
    const saveFileStream = saver()
    let sent: Record<string, unknown> | undefined
    const harness = makeHarness({
      attachments: { readImage, saveFileStream },
      fetchMock: routeFetch({ submit: init => { sent = JSON.parse(String(init?.body)); return json({ request_id: 'req-1' }) } }),
    })
    await harness.manager.generate({ prompt: 'p', image: PNG_REF })
    expect(readImage).toHaveBeenCalledOnce()
    expect(sent?.image).toEqual({ url: PNG_DATA_URI })
  })

  it('refreshes exactly once after a 401 and retries the POST once (401 is an explicit rejection)', async () => {
    const seen: string[] = []
    const harness = makeHarness({
      refresh: async rejected => (rejected === 'tok1' ? 'tok2' : undefined),
      resolveToken: async () => 'tok1',
      fetchMock: routeFetch({
        submit: init => {
          seen.push(String((init?.headers as Record<string, string>).authorization))
          return seen.length === 1 ? new Response('expired', { status: 401 }) : json({ request_id: 'req-1' })
        },
      }),
    })
    const result = await harness.manager.generate({ prompt: 'p', image: PNG_DATA_URI })
    expect(result.state).toBe('pending')
    expect(seen).toEqual(['Bearer tok1', 'Bearer tok2'])
    expect(harness.refresh).toHaveBeenCalledWith('tok1', harness.fetchMock.mock.calls[0][1]?.signal, 'acc-a')
  })

  it.each(['deadline', 'dispose', 'caller'])('settles stalled credential resolution on %s without submitting', async mode => {
    const storePath = await newStorePath()
    let finish: ((token: string) => void) | undefined
    const harness = makeHarness({ storePath, resolveToken: () => new Promise<string>(resolve => { finish = resolve }) })
    const controller = new AbortController()
    if (mode === 'deadline') vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const pending = harness.manager.generate({ prompt: 'p', image: PNG_DATA_URI }, controller.signal)
      const rejected = expect(pending).rejects.toThrow(mode === 'deadline' ? /timed out/ : mode === 'dispose' ? /disposed/ : /cancelled/)
      await vi.waitFor(() => expect(finish).toBeDefined())
      if (mode === 'deadline') await vi.advanceTimersByTimeAsync(120_000)
      else if (mode === 'dispose') await harness.manager.dispose()
      else controller.abort(new Error('cancelled'))
      await rejected
      expect(harness.resolve.mock.calls[0][0]?.aborted).toBe(true)
      finish?.('late-token')
      await Promise.resolve()
      await Promise.resolve()
      expect(harness.fetchMock).not.toHaveBeenCalled()
      expect(harness.events).toEqual([])
      await expect(readFile(storePath, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
    } finally {
      vi.useRealTimers()
    }
  })

  it('maps a definite rejection to failed with a stable status-only message and no body echo', async () => {
    const storePath = await newStorePath()
    const harness = makeHarness({
      storePath,
      fetchMock: routeFetch({ submit: () => new Response('{"error":"secret-body-detail"}', { status: 403 }) }),
    })
    const result = await harness.manager.generate({ prompt: 'p', image: PNG_DATA_URI })
    expect(result).toMatchObject({ state: 'failed', error: 'xAI video submission failed (HTTP 403)' })
    expect(result.error).not.toContain('secret-body-detail')
    expect(harness.refresh).not.toHaveBeenCalled()
    expect(harness.events).toContainEqual(expect.objectContaining({ state: 'restricted', httpStatus: 403 }))
    const stored = JSON.parse(await readFile(storePath, 'utf8')) as { tasks: Array<Record<string, unknown>> }
    expect(stored.tasks[0]).toMatchObject({ taskId: result.taskId, state: 'failed' })
  })

  it.each([500, 502, 503, 504])('keeps HTTP %s submission ambiguous and never resubmits through status/resume', async status => {
    const storePath = await newStorePath()
    const harness = makeHarness({ storePath,
      fetchMock: routeFetch({ submit: () => new Response('secret upstream detail', { status }) }),
    })
    const result = await harness.manager.generate({ prompt: 'p', image: PNG_DATA_URI })
    expect(result.state).toBe('submission-unknown')
    expect(result.error).toContain(`HTTP ${String(status)}`)
    expect(result.error).toContain('never re-POSTed automatically to avoid double billing')
    expect(result.error).not.toContain('secret upstream detail')
    expect(harness.refresh).not.toHaveBeenCalled()
    const stored = JSON.parse(await readFile(storePath, 'utf8'))
    expect(stored.tasks[0]).toMatchObject({ taskId: result.taskId, state: 'submission-unknown' })
    expect(await harness.manager.status(result.taskId)).toEqual(result)
    expect(await harness.manager.resume(result.taskId)).toEqual(result)
    expect(harness.fetchMock).toHaveBeenCalledTimes(1)
  })

  it('never treats 429 as a token fault', async () => {
    const harness = makeHarness({ fetchMock: routeFetch({ submit: () => new Response('rate limited', { status: 429 }) }) })
    const result = await harness.manager.generate({ prompt: 'p', image: PNG_DATA_URI })
    expect(result).toMatchObject({ state: 'failed', error: 'xAI video submission failed (HTTP 429)' })
    expect(harness.refresh).not.toHaveBeenCalled()
    expect(harness.events).toContainEqual(expect.objectContaining({ state: 'temporary-error', httpStatus: 429 }))
  })

  it('records submission-unknown on a network failure and never re-POSTs', async () => {
    const submit = vi.fn(async () => { throw new Error('socket hang up') })
    const fetchMock = vi.fn(async (input: unknown) => {
      const url = String(input)
      if (url === XAI_VIDEO_GENERATIONS_URL) return submit()
      return json({ status: 'pending' })
    })
    const harness = makeHarness({ fetchMock: fetchMock as unknown as ReturnType<typeof routeFetch> })
    const result = await harness.manager.generate({ prompt: 'p', image: PNG_DATA_URI })
    expect(result.state).toBe('submission-unknown')
    expect(result.error).toMatch(/never re-POSTed automatically/)
    expect(submit).toHaveBeenCalledTimes(1)
    // status must not POST again and cannot poll without a request id.
    const again = await harness.manager.status(result.taskId)
    expect(again.state).toBe('submission-unknown')
    expect(submit).toHaveBeenCalledTimes(1)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('keeps submission-unknown when the response carries no usable request id', async () => {
    const harness = makeHarness({ fetchMock: routeFetch({ submit: () => json({}) }) })
    const result = await harness.manager.generate({ prompt: 'p', image: PNG_DATA_URI })
    expect(result.state).toBe('submission-unknown')
    expect(result.error).toMatch(/no usable request id/)
  })

  it('persists submission-unknown and rethrows when the caller aborts mid-submission', async () => {
    const storePath = await newStorePath()
    const controller = new AbortController()
    let enteredSubmit!: () => void
    const submitted = new Promise<void>(resolve => { enteredSubmit = resolve })
    const harness = makeHarness({
      storePath,
      fetchMock: routeFetch({
        submit: init => new Promise<Response>((_resolvePromise, rejectPromise) => {
          init?.signal?.addEventListener('abort', () => rejectPromise((init.signal as AbortSignal).reason))
          enteredSubmit()
        }),
      }),
    })
    const pending = harness.manager.generate({ prompt: 'p', image: PNG_DATA_URI }, controller.signal)
    await submitted
    controller.abort(new Error('cancelled by user'))
    await expect(pending).rejects.toThrow('cancelled by user')
    const listed = await harness.manager.list()
    expect(listed).toHaveLength(1)
    expect(listed[0]).toMatchObject({ state: 'submission-unknown' })
    expect(listed[0].error).toMatch(/never re-POSTed automatically/)
  })
})

describe('status / resume', () => {
  async function pendingTask(overrides: Parameters<typeof makeHarness>[0] = {}): Promise<{ harness: Harness; storePath: string; taskId: string }> {
    const storePath = await newStorePath()
    const harness = makeHarness({ storePath, ...overrides })
    const result = await harness.manager.generate({ prompt: 'p', image: PNG_DATA_URI })
    expect(result.state).toBe('pending')
    return { harness, storePath, taskId: result.taskId }
  }

  it('recovers after restart: a fresh manager polls once, downloads once, stores the MP4', async () => {
    const { storePath, taskId } = await pendingTask()
    const inits: RequestInit[] = []
    const urls: string[] = []
    const fetchMock = vi.fn(async (input: unknown, init?: RequestInit) => {
      urls.push(String(input))
      inits.push(init ?? {})
      const url = String(input)
      if (url === XAI_VIDEO_GENERATIONS_URL) return json({ request_id: 'req-1' })
      if (url.startsWith('https://api.x.ai/v1/videos/')) {
        return json({ status: 'done', video: { url: 'https://vidgen.x.ai/xai-vidgen-bucket/test.mp4' } })
      }
      return new Response(MP4, { status: 200 })
    })
    const restarted = makeHarness({ storePath, fetchMock: fetchMock as unknown as ReturnType<typeof routeFetch> })
    const result = await restarted.manager.status(taskId)
    expect(result).toMatchObject({ state: 'done', taskId })
    expect(result.attachment).toMatchObject({ attachmentId: `sha256:${'b'.repeat(64)}`, bytes: MP4.byteLength })
    expect(result.attachment?.name).toMatch(/^grok-video-[0-9a-f-]*\.mp4$/u)
    expect(urls).toEqual([
      `https://api.x.ai/v1/videos/req-1`,
      'https://vidgen.x.ai/xai-vidgen-bucket/test.mp4',
    ])
    // The poll carries the bearer; the signed download must not.
    expect((inits[0].headers as Record<string, string>).authorization).toBe('Bearer tok')
    const downloadHeaders = inits[1].headers as Record<string, string>
    expect(downloadHeaders.authorization).toBeUndefined()
    expect(inits[1].redirect).toBe('error')
  })

  it('merges concurrent status calls into one poll and one download, then done never downloads again', async () => {
    let polls = 0
    let downloads = 0
    const fetchMock = vi.fn(async (input: unknown) => {
      const url = String(input)
      if (url === XAI_VIDEO_GENERATIONS_URL) return json({ request_id: 'req-1' })
      if (url.startsWith('https://api.x.ai/v1/videos/')) {
        polls += 1
        return json({ status: 'done', video: { url: 'https://vidgen.x.ai/v.mp4' } })
      }
      downloads += 1
      return new Response(MP4, { status: 200 })
    })
    const one = await pendingTask()
    const harness = makeHarness({ storePath: one.storePath, fetchMock: fetchMock as unknown as ReturnType<typeof routeFetch> })
    const [first, second] = await Promise.all([harness.manager.status(one.taskId), harness.manager.status(one.taskId)])
    expect(first.taskId).toBe(one.taskId)
    expect(second.taskId).toBe(one.taskId)
    expect(first.state).toBe('done')
    expect(second.state).toBe('done')
    expect(polls).toBe(1)
    expect(downloads).toBe(1)
    const again = await harness.manager.status(one.taskId)
    expect(again.state).toBe('done')
    expect(polls).toBe(1)
    expect(downloads).toBe(1)
  })

  it('maps failed/expired to failed and terminal states never poll again', async () => {
    let polls = 0
    const fetchMock = vi.fn(async (input: unknown) => {
      const url = String(input)
      if (url === XAI_VIDEO_GENERATIONS_URL) return json({ request_id: 'req-1' })
      polls += 1
      return json({ status: 'expired' })
    })
    const one = await pendingTask()
    const harness = makeHarness({ storePath: one.storePath, fetchMock: fetchMock as unknown as ReturnType<typeof routeFetch> })
    const result = await harness.manager.status(one.taskId)
    expect(result).toMatchObject({ state: 'failed', error: 'video generation expired' })
    const again = await harness.manager.resume(one.taskId)
    expect(again.state).toBe('failed')
    expect(polls).toBe(1)
  })

  it('retries the poll once with a refreshed token after a 401', async () => {
    const seen: string[] = []
    let phase = 0
    const one = await pendingTask()
    const fetchMock = vi.fn(async (input: unknown, init?: RequestInit) => {
      const url = String(input)
      if (url === XAI_VIDEO_GENERATIONS_URL) return json({ request_id: 'req-1' })
      if (url.startsWith('https://api.x.ai/v1/videos/')) {
        seen.push(String((init?.headers as Record<string, string>).authorization))
        phase += 1
        return phase === 1
          ? new Response('expired', { status: 401 })
          : json({ status: 'done', video: { url: 'https://vidgen.x.ai/v.mp4' } })
      }
      return new Response(MP4, { status: 200 })
    })
    const harness = makeHarness({
      storePath: one.storePath,
      fetchMock: fetchMock as unknown as ReturnType<typeof routeFetch>,
      resolveToken: async () => 'tok1',
      refresh: async rejected => (rejected === 'tok1' ? 'tok2' : undefined),
    })
    const result = await harness.manager.status(one.taskId)
    expect(result.state).toBe('done')
    expect(seen).toEqual(['Bearer tok1', 'Bearer tok2'])
  })

  it('marks interrupted on a poll 429 without touching the token source, and resume retries', async () => {
    let polls = 0
    const one = await pendingTask()
    const fetchMock = vi.fn(async (input: unknown) => {
      const url = String(input)
      if (url === XAI_VIDEO_GENERATIONS_URL) return json({ request_id: 'req-1' })
      if (url.startsWith('https://vidgen.x.ai/')) return new Response(MP4, { status: 200 })
      polls += 1
      return polls === 1
        ? new Response('rate limited', { status: 429 })
        : json({ status: 'done', video: { url: 'https://vidgen.x.ai/v.mp4' } })
    })
    const harness = makeHarness({ storePath: one.storePath, fetchMock: fetchMock as unknown as ReturnType<typeof routeFetch> })
    const result = await harness.manager.status(one.taskId)
    expect(result).toMatchObject({ state: 'interrupted' })
    expect(result.error).toBe('status check failed (HTTP 429); call resume to retry')
    expect(harness.refresh).not.toHaveBeenCalled()
    expect(harness.events).toContainEqual(expect.objectContaining({ state: 'temporary-error', httpStatus: 429 }))
    const resumed = await harness.manager.resume(one.taskId)
    expect(resumed.state).toBe('done')
  })

  it('dispose aborts a stalled submission refresh without retrying the POST', async () => {
    let refreshSignal: AbortSignal | undefined
    const harness = makeHarness({ storePath: await newStorePath(),
      fetchMock: routeFetch({ submit: () => json({}, 401) }),
      refresh: async (_token, signal) => new Promise<string>((_resolve, reject) => {
        refreshSignal = signal
        signal?.addEventListener('abort', () => reject(signal.reason), { once: true })
      }),
    })
    const generated = harness.manager.generate({ prompt: 'wave', image: PNG_DATA_URI })
    await vi.waitFor(() => expect(refreshSignal).toBeDefined())
    await harness.manager.dispose()
    expect(refreshSignal?.aborted).toBe(true)
    expect((await generated).state).toBe('submission-unknown')
    expect(harness.fetchMock).toHaveBeenCalledTimes(1)
  })

  it('the submission deadline aborts a stalled 401 refresh', async () => {
    const path = await newStorePath()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      let refreshSignal: AbortSignal | undefined
      const harness = makeHarness({ storePath: path,
        fetchMock: routeFetch({ submit: () => json({}, 401) }),
        refresh: async (_token, signal) => new Promise<string>((_resolve, reject) => {
          refreshSignal = signal
          signal?.addEventListener('abort', () => reject(signal.reason), { once: true })
        }),
      })
      const generated = harness.manager.generate({ prompt: 'wave', image: PNG_DATA_URI })
      await vi.waitFor(() => expect(refreshSignal).toBeDefined())
      await vi.advanceTimersByTimeAsync(120_000)
      expect(refreshSignal?.aborted).toBe(true)
      expect((await generated).state).toBe('submission-unknown')
      expect(harness.fetchMock).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it.each([429, 503])('restores pending and clears task/capability errors after HTTP %s', async status => {
    const one = await pendingTask()
    let polls = 0
    const harness = makeHarness({ storePath: one.storePath, fetchMock: routeFetch({
      poll: () => ++polls === 1 ? json({}, status) : json({ status: 'pending' }),
    }) })
    expect((await harness.manager.status(one.taskId)).state).toBe('interrupted')
    const resumed = await harness.manager.resume(one.taskId)
    expect(resumed.state).toBe('pending')
    expect(resumed.error).toBeUndefined()
    expect(harness.events.at(-2)).toMatchObject({ identity: 'acc-a', state: 'temporary-error', httpStatus: status })
    expect(harness.events.at(-1)).toMatchObject({ identity: 'acc-a', state: 'available', httpStatus: 200 })
    expect(harness.events.at(-1)).not.toHaveProperty('message')
    const stored = JSON.parse(await readFile(one.storePath, 'utf8'))
    expect(stored.tasks[0].state).toBe('pending')
    expect(stored.tasks[0]).not.toHaveProperty('error')
  })

  it('isolates the first caller cancellation while a second waiter still needs the poll', async () => {
    const one = await pendingTask()
    let finish: ((response: Response) => void) | undefined
    let sharedSignal: AbortSignal | undefined
    const harness = makeHarness({ storePath: one.storePath, fetchMock: routeFetch({
      poll: init => new Promise<Response>(resolve => {
        finish = resolve
        sharedSignal = init?.signal ?? undefined
      }),
    }) })
    const firstController = new AbortController()
    const secondController = new AbortController()
    const listener = vi.spyOn(secondController.signal, 'addEventListener')
    const first = harness.manager.status(one.taskId, firstController.signal)
    const rejected = expect(first).rejects.toThrow('first cancelled')
    await vi.waitFor(() => expect(finish).toBeDefined())
    const second = harness.manager.status(one.taskId, secondController.signal)
    await vi.waitFor(() => expect(listener).toHaveBeenCalled())
    firstController.abort(new Error('first cancelled'))
    await rejected
    expect(sharedSignal?.aborted).toBe(false)
    finish?.(json({ status: 'pending' }))
    expect((await second).state).toBe('pending')
    expect(harness.fetchMock).toHaveBeenCalledTimes(1)
  })

  it('aborts the shared poll only after every waiter cancels', async () => {
    const one = await pendingTask()
    let sharedSignal: AbortSignal | undefined
    const harness = makeHarness({ storePath: one.storePath, fetchMock: routeFetch({
      poll: init => new Promise<Response>((_resolve, reject) => {
        sharedSignal = init?.signal ?? undefined
        sharedSignal?.addEventListener('abort', () => reject(sharedSignal?.reason), { once: true })
      }),
    }) })
    const firstController = new AbortController()
    const secondController = new AbortController()
    const listener = vi.spyOn(secondController.signal, 'addEventListener')
    const first = harness.manager.status(one.taskId, firstController.signal)
    const firstRejected = expect(first).rejects.toThrow('cancel first')
    await vi.waitFor(() => expect(sharedSignal).toBeDefined())
    const second = harness.manager.status(one.taskId, secondController.signal)
    const secondRejected = expect(second).rejects.toThrow('cancel second')
    await vi.waitFor(() => expect(listener).toHaveBeenCalled())
    firstController.abort(new Error('cancel first'))
    await firstRejected
    expect(sharedSignal?.aborted).toBe(false)
    secondController.abort(new Error('cancel second'))
    await secondRejected
    expect(sharedSignal?.aborted).toBe(true)
    await vi.waitFor(async () => expect((await harness.manager.list())[0].state).toBe('interrupted'))
    expect(harness.fetchMock).toHaveBeenCalledTimes(1)
  })

  it.each(['transport', 'malformed', 'token'])('reports a temporary capability error on a %s poll failure', async mode => {
    const one = await pendingTask()
    const harness = makeHarness({ storePath: one.storePath,
      resolveToken: async () => { if (mode === 'token') throw new Error('credential unavailable'); return 'tok' },
      fetchMock: routeFetch({ poll: () => {
        if (mode === 'transport') throw new Error('socket failed')
        return new Response('invalid JSON', { headers: { 'content-type': 'application/json' } })
      } }),
    })
    expect((await harness.manager.status(one.taskId)).state).toBe('interrupted')
    expect(harness.events.at(-1)).toMatchObject({ identity: 'acc-a', state: 'temporary-error', message: 'video status check failed' })
  })

  it('times out stalled poll credentials and records a temporary observation', async () => {
    const one = await pendingTask()
    let entered = false
    const harness = makeHarness({ storePath: one.storePath, resolveToken: () => {
      entered = true
      return new Promise<string>(() => undefined)
    } })
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const pending = harness.manager.status(one.taskId)
      await vi.waitFor(() => expect(entered).toBe(true))
      await vi.advanceTimersByTimeAsync(30_000)
      expect((await pending).state).toBe('interrupted')
      expect(harness.events.at(-1)).toMatchObject({ state: 'temporary-error' })
      expect(harness.fetchMock).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })

  it('never persists or returns an unfamiliar upstream status value', async () => {
    const one = await pendingTask()
    const secretStatus = 'https://example.invalid/video?token=synthetic-secret&sig=synthetic-signature' + 'x'.repeat(200_000)
    const harness = makeHarness({ storePath: one.storePath, fetchMock: routeFetch({ poll: () => json({ status: secretStatus }) }) })
    const result = await harness.manager.status(one.taskId)
    expect(result.error).toBe('unexpected video status; call resume to retry')
    expect(harness.events.at(-1)).toMatchObject({ state: 'temporary-error', message: 'unexpected video status' })
    const stored = await readFile(one.storePath, 'utf8')
    expect(stored).not.toContain('synthetic-secret')
    expect(stored).not.toContain('synthetic-signature')
    expect(stored.length).toBeLessThan(2000)
  })

  it.each(['caller', 'dispose'])('does not report an upstream failure for local %s cancellation', async mode => {
    const one = await pendingTask()
    let entered = false
    const harness = makeHarness({ storePath: one.storePath, fetchMock: routeFetch({
      poll: init => new Promise<Response>((_resolve, reject) => {
        entered = true
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true })
      }),
    }) })
    const controller = new AbortController()
    const pending = harness.manager.status(one.taskId, controller.signal)
    const rejected = expect(pending).rejects.toThrow(mode === 'dispose' ? /disposed/ : /cancelled/)
    await vi.waitFor(() => expect(entered).toBe(true))
    if (mode === 'dispose') await harness.manager.dispose()
    else controller.abort(new Error('cancelled'))
    await rejected
    expect(harness.events).toEqual([])
  })

  it('rejects unknown task ids locally', async () => {
    const harness = makeHarness({ storePath: await newStorePath() })
    await expect(harness.manager.status('missing-task')).rejects.toThrow(/unknown video task/)
    expect(harness.fetchMock).not.toHaveBeenCalled()
  })

  it('refuses non-allowlisted download hosts without leaking the signed URL', async () => {
    const one = await pendingTask()
    const download = vi.fn()
    const fetchMock = vi.fn(async (input: unknown) => {
      const url = String(input)
      if (url === XAI_VIDEO_GENERATIONS_URL) return json({ request_id: 'req-1' })
      return json({ status: 'done', video: { url: 'https://evil.example.com/signed.mp4?X-Amz-Signature=zzz' } })
    })
    const harness = makeHarness({ storePath: one.storePath, fetchMock: fetchMock as unknown as ReturnType<typeof routeFetch> })
    const result = await harness.manager.status(one.taskId)
    expect(result.state).toBe('interrupted')
    expect(result.error).toMatch(/allowed official host/)
    expect(JSON.stringify(result)).not.toMatch(/evil\.example\.com|X-Amz|signed\.mp4/)
    expect(download).not.toHaveBeenCalled()
  })

  it('enforces the streamed download byte cap', async () => {
    const one = await pendingTask()
    const big = new Uint8Array(MP4.byteLength + 4096)
    big.set(MP4, 0)
    const fetchMock = vi.fn(async (input: unknown) => {
      const url = String(input)
      if (url === XAI_VIDEO_GENERATIONS_URL) return json({ request_id: 'req-1' })
      if (url.startsWith('https://api.x.ai/v1/videos/')) return json({ status: 'done', video: { url: 'https://vidgen.x.ai/v.mp4' } })
      return new Response(big, { status: 200 })
    })
    const harness = makeHarness({ storePath: one.storePath, fetchMock: fetchMock as unknown as ReturnType<typeof routeFetch>, maxVideoBytes: 1024 })
    const result = await harness.manager.status(one.taskId)
    expect(result.state).toBe('interrupted')
    expect(result.error).toMatch(/byte download limit/)
    expect(result.attachment).toBeUndefined()
  })

  it('rejects non-MP4 payloads before the store sees a byte', async () => {
    const one = await pendingTask()
    const saveFileStream = saver()
    const fetchMock = vi.fn(async (input: unknown) => {
      const url = String(input)
      if (url === XAI_VIDEO_GENERATIONS_URL) return json({ request_id: 'req-1' })
      if (url.startsWith('https://api.x.ai/v1/videos/')) return json({ status: 'done', video: { url: 'https://vidgen.x.ai/v.mp4' } })
      return new Response(new TextEncoder().encode('hello world, definitely not an mp4!'), { status: 200 })
    })
    const harness = makeHarness({ storePath: one.storePath, fetchMock: fetchMock as unknown as ReturnType<typeof routeFetch>, saveFileStream })
    const result = await harness.manager.status(one.taskId)
    expect(result.state).toBe('interrupted')
    expect(result.error).toMatch(/not an MP4/)
    expect(saveFileStream.chunks).toBe(0)
    expect(result.attachment).toBeUndefined()
  })

  it('keeps an attachment write failure recoverable through resume', async () => {
    const one = await pendingTask()
    const failing = saver({ fail: true })
    const fetchMock = vi.fn(async (input: unknown) => {
      const url = String(input)
      if (url === XAI_VIDEO_GENERATIONS_URL) return json({ request_id: 'req-1' })
      if (url.startsWith('https://vidgen.x.ai/')) return new Response(MP4, { status: 200 })
      return json({ status: 'done', video: { url: 'https://vidgen.x.ai/v.mp4' } })
    })
    const harness = makeHarness({ storePath: one.storePath, fetchMock: fetchMock as unknown as ReturnType<typeof routeFetch>, saveFileStream: failing })
    const result = await harness.manager.status(one.taskId)
    expect(result).toMatchObject({ state: 'interrupted' })
    expect(result.error).toMatch(/attachment store write failed/)
    const okSaver = saver()
    const recovered = makeHarness({ storePath: one.storePath, fetchMock: fetchMock as unknown as ReturnType<typeof routeFetch>, saveFileStream: okSaver })
    const resumed = await recovered.manager.resume(one.taskId)
    expect(resumed.state).toBe('done')
    expect(resumed.attachment).toMatchObject({ bytes: MP4.byteLength })
  })

  it.each(['before first read', 'after first chunk'] as const)('cancels and releases an unfinished download when the saver fails %s', async stage => {
    const read = vi.fn(async () => ({ done: false, value: MP4 }))
    const cancel = vi.fn(async () => undefined)
    const releaseLock = vi.fn()
    const response = { ok: true, status: 200, body: { getReader: () => ({ read, cancel, releaseLock }) } } as unknown as Response
    const failing = saver({ failBeforeRead: stage === 'before first read', failAfterFirstChunk: stage === 'after first chunk' })
    const harness = makeHarness({
      storePath: await newStorePath(),
      saveFileStream: failing,
      fetchMock: routeFetch({
        poll: () => json({ status: 'done', video: { url: 'https://vidgen.x.ai/v.mp4' } }),
        download: () => response,
      }),
    })
    const submitted = await harness.manager.generate({ prompt: 'p', image: PNG_DATA_URI })
    const result = await harness.manager.status(submitted.taskId)
    expect(result.state).toBe('interrupted')
    expect(result.error).toMatch(/attachment store write failed/)
    expect(result.attachment).toBeUndefined()
    expect(read).toHaveBeenCalledTimes(stage === 'before first read' ? 0 : 1)
    expect(cancel).toHaveBeenCalledOnce()
    expect(releaseLock).toHaveBeenCalledOnce()
    expect(harness.fetchMock.mock.calls.filter(call => String(call[0]) === XAI_VIDEO_GENERATIONS_URL)).toHaveLength(1)
    expect(harness.fetchMock).toHaveBeenCalledTimes(3)
  })

  it('releases a completely consumed download without cancelling it', async () => {
    const read = vi.fn()
      .mockResolvedValueOnce({ done: false, value: MP4 })
      .mockResolvedValueOnce({ done: false, value: new Uint8Array([0, 1, 2, 3]) })
      .mockResolvedValueOnce({ done: true })
    const cancel = vi.fn(async () => undefined)
    const releaseLock = vi.fn()
    const response = { ok: true, status: 200, body: { getReader: () => ({ read, cancel, releaseLock }) } } as unknown as Response
    const one = await pendingTask()
    const harness = makeHarness({ storePath: one.storePath, fetchMock: routeFetch({
      poll: () => json({ status: 'done', video: { url: 'https://vidgen.x.ai/v.mp4' } }),
      download: () => response,
    }) })
    expect((await harness.manager.status(one.taskId)).state).toBe('done')
    expect(read).toHaveBeenCalledTimes(3)
    expect(cancel).not.toHaveBeenCalled()
    expect(releaseLock).toHaveBeenCalledOnce()
  })

  it('keeps tokens and signed URLs out of the store, results and errors', async () => {
    const one = await pendingTask()
    const fetchMock = vi.fn(async (input: unknown) => {
      const url = String(input)
      if (url === XAI_VIDEO_GENERATIONS_URL) return json({ request_id: 'req-1' })
      if (url.startsWith('https://vidgen.x.ai/')) return new Response(MP4, { status: 200 })
      return json({ status: 'done', video: { url: 'https://vidgen.x.ai/bucket/signed.mp4?X-Amz-Signature=super-secret' } })
    })
    const harness = makeHarness({ storePath: one.storePath, fetchMock: fetchMock as unknown as ReturnType<typeof routeFetch> })
    const result = await harness.manager.status(one.taskId)
    expect(result.state).toBe('done')
    const stored = await readFile(one.storePath, 'utf8')
    expect(stored).not.toMatch(/tok|Bearer|vidgen|X-Amz|super-secret|signed\.mp4/u)
    expect(JSON.stringify(result)).not.toMatch(/tok|Bearer|vidgen|X-Amz|super-secret/u)
    // Error text redacts URL-shaped strings and token-like strings alike.
    const network = makeHarness({
      storePath: await newStorePath(),
      fetchMock: vi.fn(async () => { throw new Error('probe https://vidgen.x.ai/signed.mp4?X-Amz-Signature=abc Bearer sekret-token') }) as unknown as ReturnType<typeof routeFetch>,
    })
    const unknown = await network.manager.generate({ prompt: 'p', image: PNG_DATA_URI })
    expect(unknown.state).toBe('submission-unknown')
    expect(unknown.error).toContain('[link redacted]')
    expect(unknown.error).not.toMatch(/sekret-token|X-Amz|abc/u)
    expect(unknown.error).toContain('[redacted]')
  })
})

describe('identity partitioning', () => {
  it('fails closed when no stable identity is available', async () => {
    const storePath = await newStorePath()
    const harness = makeHarness({ storePath })
    const noIdentity = new VideoTaskManager({
      tokens: { available: () => true, resolve: async () => 'tok' },
      resolveAttachments: () => ({ saveFileStream: saver() }) as unknown as AttachmentStore,
      fetch: harness.fetchMock as unknown as typeof fetch,
      storePath,
    })
    await expect(noIdentity.generate({ prompt: 'p', image: PNG_DATA_URI })).rejects.toThrow(/stable OAuth identity/)
    await expect(noIdentity.status('any')).rejects.toThrow(/stable OAuth identity/)
    await expect(noIdentity.list()).resolves.toEqual([])
    expect(harness.fetchMock).not.toHaveBeenCalled()
  })

  it('never shows or resumes another account\'s tasks', async () => {
    const storePath = await newStorePath()
    const mine = makeHarness({ storePath, identity: async () => 'acc-a' })
    const result = await mine.manager.generate({ prompt: 'p', image: PNG_DATA_URI })
    const theirs = makeHarness({ storePath, identity: async () => 'acc-b' })
    await expect(theirs.manager.list()).resolves.toEqual([])
    await expect(theirs.manager.status(result.taskId)).rejects.toThrow(/unknown video task/)
    expect(theirs.fetchMock).not.toHaveBeenCalled()
  })

  it('aborts when the identity switches mid-operation and files nothing under the new identity', async () => {
    const storePath = await newStorePath()
    let calls = 0
    const harness = makeHarness({
      storePath,
      identity: async () => {
        calls += 1
        return calls <= 3 ? 'acc-a' : 'acc-b'
      },
    })
    await expect(harness.manager.generate({ prompt: 'p', image: PNG_DATA_URI })).rejects.toThrow(/identity changed during the operation/)
    const underB = makeHarness({ storePath, identity: async () => 'acc-b' })
    await expect(underB.manager.list()).resolves.toEqual([])
    const underA = makeHarness({ storePath, identity: async () => 'acc-a' })
    const listed = await underA.manager.list()
    // The pre-POST billing placeholder stays under the original identity only.
    expect(listed).toHaveLength(1)
    expect(listed[0].state).toBe('submission-unknown')
  })

  it('does not hand a joined poll result to an account that switched away', async () => {
    const storePath = await newStorePath()
    const submit = makeHarness({ storePath, identity: async () => 'acc-a' })
    const result = await submit.manager.generate({ prompt: 'p', image: PNG_DATA_URI })
    let current = 'acc-a'
    const harness = makeHarness({
      storePath,
      identity: async () => current,
      fetchMock: routeFetch({
        poll: () => {
          // The signed-in account flips while the poll is on the wire.
          current = 'acc-b'
          return json({ status: 'done', video: { url: 'https://vidgen.x.ai/v.mp4' } })
        },
      }),
    })
    await expect(harness.manager.status(result.taskId)).rejects.toThrow(/identity changed during the operation/)
    expect(harness.events).toContainEqual(expect.objectContaining({ identity: 'acc-a', state: 'available' }))
    expect(harness.events.some(event => event.identity === 'acc-b')).toBe(false)
  })
})

describe('dispose and restart', () => {
  it('dispose cancels only local work, keeps the record, and restart resumes it', async () => {
    const storePath = await newStorePath()
    const submitHarness = makeHarness({ storePath })
    const { taskId } = await submitHarness.manager.generate({ prompt: 'p', image: PNG_DATA_URI })
    await submitHarness.manager.dispose()

    const downloadEntered = deferred()
    const hanging = makeHarness({
      storePath,
      fetchMock: routeFetch({
        poll: () => json({ status: 'done', video: { url: 'https://vidgen.x.ai/v.mp4' } }),
        download: init => new Promise<Response>((_resolvePromise, rejectPromise) => {
          const signal = init?.signal
          signal?.throwIfAborted()
          signal?.addEventListener('abort', () => rejectPromise(signal.reason), { once: true })
          downloadEntered.resolve()
        }),
      }),
    })
    const inFlight = hanging.manager.status(taskId)
    const cancelled = expect(inFlight).rejects.toThrow(/disposed/)
    await downloadEntered.promise
    await hanging.manager.dispose()
    await cancelled
    await expect(hanging.manager.list()).rejects.toThrow(/disposed/)

    const restarted = makeHarness({
      storePath,
      fetchMock: routeFetch({ poll: () => json({ status: 'done', video: { url: 'https://vidgen.x.ai/v.mp4' } }) }),
    })
    const result = await restarted.manager.status(taskId)
    expect(result.state).toBe('done')
  })
})

describe('store bounds', () => {
  it('shards the default store under DSH_HOME/dsh-grok-kit per identity', async () => {
    const harness = makeHarness({ identity: async () => 'acc-shard' })
    await harness.manager.generate({ prompt: 'p', image: PNG_DATA_URI })
    const dir = join(process.env.DSH_HOME ?? '', 'dsh-grok-kit')
    const files = await readdir(dir)
    expect(files).toContainEqual(expect.stringMatching(/^video-tasks-[0-9a-f]{16}\.json$/u))
  })

  it('retains only the newest 50 tasks', async () => {
    const storePath = await newStorePath()
    const harness = makeHarness({
      storePath,
      fetchMock: routeFetch({ submit: init => {
        const body = JSON.parse(String(init?.body)) as { prompt: string }
        return json({ request_id: `req-${body.prompt}` })
      } }),
    })
    for (let index = 0; index < 55; index += 1) {
      await harness.manager.generate({ prompt: `p${String(index)}`, image: PNG_DATA_URI })
    }
    const listed = await harness.manager.list()
    expect(listed).toHaveLength(50)
    const stored = JSON.parse(await readFile(storePath, 'utf8')) as { tasks: Array<{ prompt: string }> }
    expect(stored.tasks).toHaveLength(50)
    expect(stored.tasks.some(task => task.prompt === 'p54')).toBe(true)
    expect(stored.tasks.some(task => task.prompt === 'p0')).toBe(false)
  })

  it('does not evict another account when an explicit storePath is shared', async () => {
    const storePath = await newStorePath()
    let identity = 'acc-b'
    const harness = makeHarness({ storePath, identity: async () => identity })
    const protectedTask = await harness.manager.generate({ prompt: 'keep-b', image: PNG_DATA_URI })
    identity = 'acc-a'
    for (let index = 0; index < 55; index += 1) {
      await harness.manager.generate({ prompt: `a${String(index)}`, image: PNG_DATA_URI })
    }
    expect(await harness.manager.list()).toHaveLength(50)
    identity = 'acc-b'
    expect(await harness.manager.list()).toEqual([protectedTask])
    const stored = JSON.parse(await readFile(storePath, 'utf8')) as { tasks: unknown[] }
    expect(stored.tasks).toHaveLength(51)
  })

  it('rejects oversized store files instead of reading them unbounded', async () => {
    const storePath = await newStorePath()
    await writeFile(storePath, `{"version":1,"tasks":[${'"x",'.repeat(700_000)}"x"]}`)
    const harness = makeHarness({ storePath })
    await expect(harness.manager.list()).rejects.toThrow(/read limit/)
  })
})

describe('maxVideoBytes bounds', () => {
  it('accepts the configured range and rejects values above the shared cap', async () => {
    expect(() => makeHarness({ maxVideoBytes: 1 })).not.toThrow()
    expect(() => makeHarness({ maxVideoBytes: MAX_VIDEO_MAX_BYTES })).not.toThrow()
    expect(() => makeHarness({ maxVideoBytes: MAX_VIDEO_MAX_BYTES + 1 })).toThrow(/maxVideoBytes/)
    expect(() => makeHarness({ maxVideoBytes: 0 })).toThrow(/maxVideoBytes/)
  })
})

describe('clear', () => {
  const ISO = '2026-01-02T03:04:05.000Z'
  const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
  function writeStore(storePath: string, rows: ReadonlyArray<{ identity: string; id: number; state: string }>): Promise<void> {
    const tasks = rows.map(({ identity, id, state }) => ({
      taskId: uuid(id), identity, state, model: 'grok-imagine-video-1.5',
      createdAt: ISO, updatedAt: ISO, prompt: 'animate',
    }))
    return writeFile(storePath, `${JSON.stringify({ version: 1, tasks }, null, 2)}\n`)
  }

  it('removes only finished tasks of the current identity and keeps the rest', async () => {
    const storePath = await newStorePath()
    await writeStore(storePath, [
      { identity: 'acc-a', id: 1, state: 'done' },
      { identity: 'acc-a', id: 2, state: 'pending' },
      { identity: 'acc-a', id: 3, state: 'failed' },
      { identity: 'acc-b', id: 9, state: 'done' },
    ])
    const harness = makeHarness({ storePath, identity: async () => 'acc-a' })
    const removed = await harness.manager.clear('done')
    expect(removed).toBe(1)
    const list = await harness.manager.list()
    expect(list.map(task => task.taskId).sort()).toEqual([uuid(2), uuid(3)])
    const doc = JSON.parse(await readFile(storePath, 'utf8')) as { tasks: Array<{ identity: string; state: string }> }
    // Finished rows are archived in place, not deleted: the immutable MP4
    // attachment stays reachable for existing session cards.
    const mine = doc.tasks.filter(task => task.identity === 'acc-a')
    expect(mine.map(task => task.state).sort()).toEqual(['done', 'failed', 'pending'])
    expect(mine.find(task => task.state === 'done')).toMatchObject({ archived: true })
    expect(doc.tasks.some(task => task.identity === 'acc-b' && task.state === 'done')).toBe(true)
    // A second clear does not re-count already archived rows.
    expect(await harness.manager.clear('done')).toBe(0)
  })

  it('clears every task of the current identity when scope is all', async () => {
    const storePath = await newStorePath()
    await writeStore(storePath, [
      { identity: 'acc-a', id: 1, state: 'done' },
      { identity: 'acc-a', id: 2, state: 'interrupted' },
      { identity: 'acc-a', id: 3, state: 'pending' },
      { identity: 'acc-b', id: 9, state: 'done' },
    ])
    const harness = makeHarness({ storePath, identity: async () => 'acc-a' })
    const removed = await harness.manager.clear('all')
    expect(removed).toBe(3)
    expect(await harness.manager.list()).toEqual([])
    const doc = JSON.parse(await readFile(storePath, 'utf8')) as { tasks: Array<{ identity: string }> }
    expect(doc.tasks.filter(task => task.identity === 'acc-a')).toHaveLength(0)
    expect(doc.tasks.some(task => task.identity === 'acc-b')).toBe(true)
  })

  it('returns zero when nothing matches and leaves the store untouched', async () => {
    const storePath = await newStorePath()
    await writeStore(storePath, [{ identity: 'acc-a', id: 1, state: 'pending' }])
    const harness = makeHarness({ storePath, identity: async () => 'acc-a' })
    expect(await harness.manager.clear('done')).toBe(0)
    expect((await harness.manager.list()).map(task => task.taskId)).toEqual([uuid(1)])
  })

  it('fails closed without a stable identity', async () => {
    const harness = makeHarness({ storePath: await newStorePath(), identity: async () => undefined })
    await expect(harness.manager.clear('done')).rejects.toThrow(/identity/)
  })

  it('keeps archived finished tasks downloadable through listForDownload with the attachment mapping', async () => {
    const storePath = await newStorePath()
    const attachment = { attachmentId: `sha256:${'c'.repeat(64)}`, name: 'grok-video-12345678.mp4', bytes: MP4.byteLength }
    await writeFile(storePath, `${JSON.stringify({
      version: 1,
      tasks: [{
        taskId: uuid(1), identity: 'acc-a', state: 'done', model: 'grok-imagine-video-1.5',
        createdAt: ISO, updatedAt: ISO, prompt: 'animate', attachment,
      }],
    }, null, 2)}\n`)
    const harness = makeHarness({ storePath, identity: async () => 'acc-a' })
    await harness.manager.clear('done')
    // Hidden from the maintenance panel...
    expect(await harness.manager.list()).toEqual([])
    // ...but the file route's listing still resolves the retained attachment.
    const downloadable = await harness.manager.listForDownload()
    expect(downloadable).toHaveLength(1)
    expect(downloadable[0]).toMatchObject({ taskId: uuid(1), state: 'done', attachment })
    expect('archived' in downloadable[0]).toBe(false)
  })

  it('binds clear to the captured identity and never mutates the new account after an OAuth switch', async () => {
    const storePath = await newStorePath()
    await writeStore(storePath, [
      { identity: 'acc-a', id: 1, state: 'done' },
      { identity: 'acc-b', id: 9, state: 'pending' },
    ])
    let current = 'acc-a'
    const harness = makeHarness({ storePath, identity: async () => current })
    // The route captured acc-a; OAuth switches to acc-b before the manager
    // acquires the lock, so the lock-time check must abort the mutation.
    current = 'acc-b'
    await expect(harness.manager.clear('all', 'acc-a')).rejects.toThrow(/identity changed/)
    const doc = JSON.parse(await readFile(storePath, 'utf8')) as { tasks: Array<{ identity: string }> }
    expect(doc.tasks.map(task => task.identity).sort()).toEqual(['acc-a', 'acc-b'])
    // The same captured identity still works when the account is unchanged.
    current = 'acc-a'
    expect(await harness.manager.clear('all', 'acc-a')).toBe(1)
    const after = JSON.parse(await readFile(storePath, 'utf8')) as { tasks: Array<{ identity: string }> }
    expect(after.tasks.map(task => task.identity)).toEqual(['acc-b'])
  })

  it('suppresses late in-flight writes after clear(all) without cancelling the upstream work', async () => {
    const storePath = await newStorePath()
    const harness = makeHarness({ storePath, identity: async () => 'acc-a' })
    const submitted = await harness.manager.generate({ prompt: 'p', image: PNG_DATA_URI })
    expect(submitted.state).toBe('pending')

    let resolvePoll!: (response: Response) => void
    const pollOnce = vi.fn(() => new Promise<Response>(resolve => { resolvePoll = resolve }))
    harness.fetchMock.mockImplementation(async (input: unknown) => {
      const url = String(input)
      if (url.startsWith('https://api.x.ai/v1/videos/')) return pollOnce()
      return new Response(MP4, { status: 200 })
    })

    // A status poll is already waiting on the upstream when the user clears all.
    const inFlight = harness.manager.status(submitted.taskId)
    await vi.waitFor(() => expect(pollOnce).toHaveBeenCalledTimes(1))
    expect(await harness.manager.clear('all')).toBe(1)

    // The delayed pending response lands: its persistRecord must be dropped
    // instead of resurrecting the cleared row (the upstream call was not aborted).
    resolvePoll(json({ status: 'pending' }))
    const late = await inFlight
    expect(late.taskId).toBe(submitted.taskId)
    expect(isClearedTaskResult(late)).toBe(true)
    const doc = JSON.parse(await readFile(storePath, 'utf8')) as { tasks: unknown[] }
    expect(doc.tasks).toEqual([])

    // A restarted manager cannot find or resume the cleared task either.
    const restarted = makeHarness({ storePath, identity: async () => 'acc-a' })
    expect(await restarted.manager.list()).toEqual([])
    await expect(restarted.manager.status(submitted.taskId)).rejects.toThrow(/unknown video task/)
  })

  it.each(['first submission', '401 retry'])('does not dispatch a %s if another manager already cleared its row', async step => {
    const storePath = await newStorePath()
    const beforeDispatch = deferred()
    const resumeDispatch = deferred()
    async function pause() {
      beforeDispatch.resolve()
      await resumeDispatch.promise
    }
    const firstRequest = step === 'first submission'
    const submitter = makeHarness({
      storePath,
      fetchMock: routeFetch({ submit: () => firstRequest ? json({ request_id: 'should-not-send' }) : json({}, 401) }),
      refresh: async () => { await pause(); return 'fresh-token' },
    })
    if (firstRequest) {
      const internal = submitter.manager as unknown as {
        persistRecord: (identity: string, record: unknown, mode?: string) => Promise<unknown>
      }
      const persist = internal.persistRecord.bind(submitter.manager)
      vi.spyOn(internal, 'persistRecord').mockImplementation(async (identity, record, mode) => {
        const result = await persist(identity, record, mode)
        if (mode === 'create') await pause()
        return result
      })
    }
    const clearing = makeHarness({ storePath })
    const generating = submitter.manager.generate({ prompt: 'p', image: PNG_DATA_URI })
    await beforeDispatch.promise
    try {
      expect(await clearing.manager.clear('all')).toBe(1)
    } finally {
      resumeDispatch.resolve()
    }
    expect(isClearedTaskResult(await generating)).toBe(true)
    expect(submitter.fetchMock).toHaveBeenCalledTimes(firstRequest ? 0 : 1)
    expect(await clearing.manager.list()).toEqual([])
  })

  it('lets clear complete while a dispatched submission waits for its response', async () => {
    const storePath = await newStorePath()
    const started = deferred()
    const finish = deferred<Response>()
    const submitter = makeHarness({ storePath, fetchMock: routeFetch({
      submit: () => { started.resolve(); return finish.promise },
    }) })
    const clearing = makeHarness({ storePath })
    const generating = submitter.manager.generate({ prompt: 'p', image: PNG_DATA_URI })
    await started.promise
    try {
      expect(await clearing.manager.clear('all')).toBe(1)
    } finally {
      finish.resolve(json({ request_id: 'req-late' }))
    }
    expect(isClearedTaskResult(await generating)).toBe(true)
    expect(await clearing.manager.list()).toEqual([])
  })

  it('keeps a verified saved video downloadable when another manager saw the remote URL expire', async () => {
    const storePath = await newStorePath()
    const expired = makeHarness({ storePath, fetchMock: routeFetch({ poll: () => json({ status: 'expired' }) }) })
    const enteredSave = deferred()
    const finishSave = deferred()
    const saveFileStream = saver()
    const save = saveFileStream.getMockImplementation()!
    saveFileStream.mockImplementation(async input => {
      const attachment = await save(input)
      enteredSave.resolve()
      await finishSave.promise
      return attachment
    })
    const downloader = makeHarness({ storePath, saveFileStream, fetchMock: routeFetch({
      poll: () => json({ status: 'done', video: { url: 'https://vidgen.x.ai/v.mp4' } }),
    }) })
    const { taskId } = await downloader.manager.generate({ prompt: 'p', image: PNG_DATA_URI })
    const completing = downloader.manager.status(taskId)
    await enteredSave.promise
    try {
      expect(await expired.manager.status(taskId)).toMatchObject({ state: 'failed', error: 'video generation expired' })
    } finally {
      finishSave.resolve()
    }
    const completed = await completing
    expect(completed).toMatchObject({ state: 'done', attachment: { bytes: MP4.byteLength } })
    expect(await expired.manager.listForDownload()).toEqual([completed])
    expect(await expired.manager.status(taskId)).toEqual(completed)
    expect(expired.fetchMock).toHaveBeenCalledTimes(1)
  })

  it('drops the markInterruptedQuietly cleanup write when a rejected poll lands after clear(all)', async () => {
    const storePath = await newStorePath()
    const harness = makeHarness({ storePath, identity: async () => 'acc-a' })
    const submitted = await harness.manager.generate({ prompt: 'p', image: PNG_DATA_URI })

    let rejectPoll!: (error: Error) => void
    const pollOnce = vi.fn(() => new Promise<Response>((_resolve, reject) => { rejectPoll = reject }))
    harness.fetchMock.mockImplementation(async (input: unknown) => {
      const url = String(input)
      if (url.startsWith('https://api.x.ai/v1/videos/')) return pollOnce()
      return new Response(MP4, { status: 200 })
    })

    // Prove the cancellation branch (not the regular pending write-back) runs.
    const interruptedSpy = vi.spyOn(
      harness.manager as unknown as {
        markInterruptedQuietly: (...args: unknown[]) => Promise<void>
      },
      'markInterruptedQuietly',
    )
    const controller = new AbortController()
    const inFlight = harness.manager.status(submitted.taskId, controller.signal)
    await vi.waitFor(() => expect(pollOnce).toHaveBeenCalledTimes(1))
    expect(await harness.manager.clear('all')).toBe(1)
    controller.abort(new Error('client disconnected'))
    // A rejected poll plus an aborted waiter is what triggers the
    // markInterruptedQuietly cancellation path inside runStatus.
    rejectPoll(new Error('network reset'))
    await expect(inFlight).rejects.toThrow(/client disconnected/)
    expect(interruptedSpy).toHaveBeenCalledTimes(1)
    await interruptedSpy.mock.results[0]!.value

    // Its persistRecord was suppressed by the cleared-task guard: no resurrected row.
    const doc = JSON.parse(await readFile(storePath, 'utf8')) as { tasks: unknown[] }
    expect(doc.tasks).toEqual([])
  })

  it('never fetches or orphans the finished MP4 when clear(all) lands before the download', async () => {
    const storePath = await newStorePath()
    const harness = makeHarness({ storePath, identity: async () => 'acc-a' })
    const submitted = await harness.manager.generate({ prompt: 'p', image: PNG_DATA_URI })

    let resolvePoll!: (response: Response) => void
    const pollOnce = vi.fn(() => new Promise<Response>(resolve => { resolvePoll = resolve }))
    const downloadOnce = vi.fn(async () => new Response(MP4, { status: 200 }))
    harness.fetchMock.mockImplementation(async (input: unknown) => {
      const url = String(input)
      if (url.startsWith('https://api.x.ai/v1/videos/')) return pollOnce()
      return downloadOnce()
    })

    // The poll is on the wire when the user clears all; the done response
    // (with an allowlisted download URL) only arrives afterwards.
    const inFlight = harness.manager.status(submitted.taskId)
    await vi.waitFor(() => expect(pollOnce).toHaveBeenCalledTimes(1))
    expect(await harness.manager.clear('all')).toBe(1)
    resolvePoll(json({ status: 'done', video: { url: 'https://vidgen.x.ai/xai-vidgen-bucket/v.mp4' } }))

    const late = await inFlight
    expect(late.state).toBe('interrupted')
    expect(late.attachment).toBeUndefined()
    // No token-free fetch and no attachment write: no orphan blob can exist.
    expect(downloadOnce).not.toHaveBeenCalled()
    expect(harness.saveFileStream).not.toHaveBeenCalled()
    const doc = JSON.parse(await readFile(storePath, 'utf8')) as { tasks: unknown[] }
    expect(doc.tasks).toEqual([])
  })

  it('does not resurrect a row when an update passed the fast path but queued behind clear(all)', async () => {
    const storePath = await newStorePath()
    const writer = makeHarness({ storePath, identity: async () => 'acc-a' })
    const submitted = await writer.manager.generate({ prompt: 'p', image: PNG_DATA_URI })
    const stored = JSON.parse(await readFile(storePath, 'utf8')) as { tasks: Array<Record<string, unknown>> }
    const record = stored.tasks[0]!

    // Pause the update before it takes the lock, after its outer tombstone
    // check. clear(all) then wins the lock; the queued update must re-check
    // row existence under the lock instead of blindly upserting it.
    let releasePath!: (path: string) => void
    const pathReady = new Promise<string>(resolve => { releasePath = resolve })
    const internal = writer.manager as unknown as {
      storeFileFor: (identity: string) => Promise<string>
      persistRecord: (identity: string, record: Record<string, unknown>, mode?: 'create' | 'update') => Promise<{ written: boolean; current?: Record<string, unknown> }>
    }
    const original = internal.storeFileFor.bind(writer.manager)
    let first = true
    vi.spyOn(internal, 'storeFileFor').mockImplementation(async identity => {
      if (first) {
        first = false
        return pathReady
      }
      return original(identity)
    })
    const clearer = makeHarness({ storePath, identity: async () => 'acc-a' })
    const queued = internal.persistRecord('acc-a', { ...record, state: 'pending' })
    await vi.waitFor(() => expect(first).toBe(false))
    expect(await clearer.manager.clear('all')).toBe(1)
    releasePath(storePath)
    await expect(queued).resolves.toMatchObject({ written: false })
    const doc = JSON.parse(await readFile(storePath, 'utf8')) as { tasks: unknown[] }
    expect(doc.tasks).toEqual([])
    expect(submitted.taskId).toBe(record.taskId)
  })

  it('does not save the MP4 when another manager clears while the token-free GET is in flight', async () => {
    const storePath = await newStorePath()
    const clearer = makeHarness({ storePath, identity: async () => 'acc-a' })
    const harness = makeHarness({ storePath, identity: async () => 'acc-a' })
    const submitted = await harness.manager.generate({ prompt: 'p', image: PNG_DATA_URI })
    let finishDownload!: (response: Response) => void
    const downloadOnce = vi.fn(() => new Promise<Response>(resolve => { finishDownload = resolve }))
    harness.fetchMock.mockImplementation(async (input: unknown) => {
      const url = String(input)
      if (url.startsWith('https://api.x.ai/v1/videos/')) {
        return json({ status: 'done', video: { url: 'https://vidgen.x.ai/xai-vidgen-bucket/v.mp4' } })
      }
      return downloadOnce()
    })
    const inFlight = harness.manager.status(submitted.taskId)
    await vi.waitFor(() => expect(downloadOnce).toHaveBeenCalledTimes(1))
    expect(await clearer.manager.clear('all')).toBe(1)
    finishDownload(new Response(MP4, { status: 200 }))
    const late = await inFlight
    expect(isClearedTaskResult(late)).toBe(true)
    expect(late.attachment).toBeUndefined()
    expect(harness.saveFileStream).not.toHaveBeenCalled()
    expect((await harness.manager.listForDownload())).toEqual([])
  })

  it('aborts a local attachment save when clear(all) lands before it commits', async () => {
    const storePath = await newStorePath()
    let saveStarted!: () => void
    const started = new Promise<void>(resolve => { saveStarted = resolve })
    const saveFileStream = Object.assign(vi.fn((input: { data: AsyncIterable<Uint8Array>; name?: string; signal?: AbortSignal }) => {
      saveStarted()
      return new Promise<never>((_resolve, reject) => {
        input.signal?.addEventListener('abort', () => reject(input.signal?.reason), { once: true })
      })
    }), { chunks: 0 })
    const harness = makeHarness({ storePath, identity: async () => 'acc-a', saveFileStream })
    const submitted = await harness.manager.generate({ prompt: 'p', image: PNG_DATA_URI })
    harness.fetchMock.mockImplementation(async (input: unknown) => {
      const url = String(input)
      if (url.startsWith('https://api.x.ai/v1/videos/')) {
        return json({ status: 'done', video: { url: 'https://vidgen.x.ai/xai-vidgen-bucket/v.mp4' } })
      }
      return new Response(MP4, { status: 200 })
    })
    const inFlight = harness.manager.status(submitted.taskId)
    await started
    expect(await harness.manager.clear('all')).toBe(1)
    const late = await inFlight
    expect(isClearedTaskResult(late)).toBe(true)
    expect(late.attachment).toBeUndefined()
    const doc = JSON.parse(await readFile(storePath, 'utf8')) as { tasks: unknown[] }
    expect(doc.tasks).toEqual([])
  })

  it('strips a committed attachment from the result when another manager clears before final persistence', async () => {
    const storePath = await newStorePath()
    const clearer = makeHarness({ storePath, identity: async () => 'acc-a' })
    const saveFileStream = Object.assign(vi.fn(async (input: { data: AsyncIterable<Uint8Array>; name?: string }) => {
      for await (const _chunk of input.data) { /* consume like the real store */ }
      // The saver ignores the local abort signal and commits just before the
      // other manager removes the row. Final persistence must fail closed.
      await clearer.manager.clear('all')
      return { attachmentId: `sha256:${'d'.repeat(64)}`, name: input.name ?? 'v.mp4', bytes: MP4.byteLength }
    }), { chunks: 0 })
    const harness = makeHarness({ storePath, identity: async () => 'acc-a', saveFileStream })
    const submitted = await harness.manager.generate({ prompt: 'p', image: PNG_DATA_URI })
    harness.fetchMock.mockImplementation(async (input: unknown) => {
      const url = String(input)
      if (url.startsWith('https://api.x.ai/v1/videos/')) {
        return json({ status: 'done', video: { url: 'https://vidgen.x.ai/xai-vidgen-bucket/v.mp4' } })
      }
      return new Response(MP4, { status: 200 })
    })
    const late = await harness.manager.status(submitted.taskId)
    expect(isClearedTaskResult(late)).toBe(true)
    expect(late.attachment).toBeUndefined()
    expect(saveFileStream).toHaveBeenCalledTimes(1)
    expect((await harness.manager.listForDownload())).toEqual([])
  })

  it('rejects an invalid runtime clear scope without touching the store', async () => {
    const storePath = await newStorePath()
    await writeStore(storePath, [{ identity: 'acc-a', id: 1, state: 'pending' }])
    const harness = makeHarness({ storePath, identity: async () => 'acc-a' })
    await expect(harness.manager.clear('finished' as 'done')).rejects.toThrow(/scope must be/)
    expect((await harness.manager.list()).map(task => task.taskId)).toEqual([uuid(1)])
  })

  it('evicts archived rows before an older active paid task at the retention cap', async () => {
    const storePath = await newStorePath()
    await writeStore(storePath, [
      { identity: 'acc-a', id: 1, state: 'pending' },
      ...Array.from({ length: 49 }, (_, index) => ({ identity: 'acc-a', id: index + 2, state: 'done' })),
    ])
    const harness = makeHarness({ storePath, identity: async () => 'acc-a' })
    expect(await harness.manager.clear('done')).toBe(49)
    expect((await harness.manager.list()).map(task => task.taskId)).toEqual([uuid(1)])
    await harness.manager.generate({ prompt: 'new', image: PNG_DATA_URI })
    const visible = await harness.manager.list()
    expect(visible.map(task => task.taskId)).toContain(uuid(1))
    expect(visible).toHaveLength(2)
    const doc = JSON.parse(await readFile(storePath, 'utf8')) as { tasks: Array<{ taskId: string; archived?: boolean }> }
    expect(doc.tasks).toHaveLength(50)
    expect(doc.tasks.filter(task => task.archived === true)).toHaveLength(48)
  })

  it('always retains a new billing placeholder even when the clock moves behind existing rows', async () => {
    const storePath = await newStorePath()
    const tasks = Array.from({ length: 50 }, (_, index) => ({
      taskId: uuid(index + 1), identity: 'acc-a', state: 'pending', model: 'grok-imagine-video-1.5',
      createdAt: '2999-01-01T00:00:00.000Z', updatedAt: '2999-01-01T00:00:00.000Z', prompt: 'future',
    }))
    await writeFile(storePath, `${JSON.stringify({ version: 1, tasks }, null, 2)}\n`)
    const harness = makeHarness({ storePath, identity: async () => 'acc-a' })
    const submitted = await harness.manager.generate({ prompt: 'p', image: PNG_DATA_URI })
    const listed = await harness.manager.list()
    expect(listed).toHaveLength(50)
    expect(listed.map(task => task.taskId)).toContain(submitted.taskId)
    expect(harness.fetchMock).toHaveBeenCalledTimes(1)
  })

  it('does not let a stale concurrent pending update un-archive a finished task or erase its attachment', async () => {
    const storePath = await newStorePath()
    const attachment = { attachmentId: `sha256:${'e'.repeat(64)}`, name: 'v.mp4', bytes: MP4.byteLength }
    await writeFile(storePath, `${JSON.stringify({
      version: 1,
      tasks: [{
        taskId: uuid(1), identity: 'acc-a', state: 'done', model: 'grok-imagine-video-1.5',
        createdAt: ISO, updatedAt: ISO, prompt: 'animate', attachment,
      }],
    }, null, 2)}\n`)
    const clearer = makeHarness({ storePath, identity: async () => 'acc-a' })
    expect(await clearer.manager.clear('done')).toBe(1)
    const staleWriter = makeHarness({ storePath, identity: async () => 'acc-a' })
    const internal = staleWriter.manager as unknown as {
      persistRecord: (identity: string, record: Record<string, unknown>) => Promise<{ written: boolean; current?: { state: string; archived?: boolean; attachment?: unknown } }>
    }
    const persisted = await internal.persistRecord('acc-a', {
      taskId: uuid(1), identity: 'acc-a', state: 'pending', model: 'grok-imagine-video-1.5',
      createdAt: ISO, updatedAt: '2999-01-01T00:00:00.000Z', prompt: 'animate',
    })
    expect(persisted.written).toBe(false)
    expect(persisted.current).toMatchObject({ state: 'done', archived: true, attachment })
    expect(await staleWriter.manager.list()).toEqual([])
    expect((await staleWriter.manager.listForDownload())[0]).toMatchObject({ state: 'done', attachment })
  })

  it('keeps the first terminal attachment mapping when a second manager also reports done', async () => {
    const storePath = await newStorePath()
    const first = { attachmentId: `sha256:${'f'.repeat(64)}`, name: 'first.mp4', bytes: MP4.byteLength }
    const second = { attachmentId: `sha256:${'1'.repeat(64)}`, name: 'second.mp4', bytes: MP4.byteLength }
    await writeFile(storePath, `${JSON.stringify({
      version: 1,
      tasks: [{
        taskId: uuid(1), identity: 'acc-a', state: 'done', model: 'grok-imagine-video-1.5',
        createdAt: ISO, updatedAt: ISO, prompt: 'animate', attachment: first,
      }],
    }, null, 2)}\n`)
    const harness = makeHarness({ storePath, identity: async () => 'acc-a' })
    const internal = harness.manager as unknown as {
      persistRecord: (identity: string, record: Record<string, unknown>) => Promise<{ written: boolean; current?: { attachment?: unknown } }>
    }
    const persisted = await internal.persistRecord('acc-a', {
      taskId: uuid(1), identity: 'acc-a', state: 'done', model: 'grok-imagine-video-1.5',
      createdAt: ISO, updatedAt: '2999-01-01T00:00:00.000Z', prompt: 'animate', attachment: second,
    })
    expect(persisted.written).toBe(false)
    expect(persisted.current?.attachment).toEqual(first)
    expect((await harness.manager.listForDownload())[0]?.attachment).toEqual(first)
  })

  it('fails closed when the active account differs from the route-captured partition', async () => {
    const storePath = await newStorePath()
    await writeStore(storePath, [
      { identity: 'acc-a', id: 1, state: 'done' },
      { identity: 'acc-b', id: 9, state: 'done' },
    ])
    const harness = makeHarness({ storePath, identity: async () => 'acc-b' })
    // The route captured A; the active account is B when the manager checks.
    // Supplying A must read A's partition and fail closed, never return B's row.
    await expect(harness.manager.list('acc-a')).rejects.toThrow(/identity changed/)
    await expect(harness.manager.listForDownload('acc-a')).rejects.toThrow(/identity changed/)
  })

  it('reads only the captured A partition when the active account ends back on A', async () => {
    const storePath = await newStorePath()
    await writeStore(storePath, [
      { identity: 'acc-a', id: 1, state: 'done' },
      { identity: 'acc-b', id: 9, state: 'done' },
    ])
    const harness = makeHarness({ storePath, identity: async () => 'acc-a' })
    expect((await harness.manager.list('acc-a')).map(task => task.taskId)).toEqual([uuid(1)])
    expect((await harness.manager.listForDownload('acc-a')).map(task => task.taskId)).toEqual([uuid(1)])
  })
})

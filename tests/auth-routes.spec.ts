import { describe, expect, it } from 'vitest'
import { Readable } from 'node:stream'
import type { IncomingMessage, ServerResponse } from 'node:http'
import {
  isOwnerPeer,
  isTrustedRequest,
  jsonContentTypeAccepted,
  readJson,
  registerXaiOAuthAuthRoutes,
  XAI_OAUTH_AUTH_IMPORT_PATH,
  XAI_OAUTH_AUTH_LOGIN_PATH,
  XAI_OAUTH_AUTH_LOGOUT_PATH,
  XAI_OAUTH_AUTH_MODELS_PATH,
  XAI_OAUTH_AUTH_OPTIONS_PATH,
  XAI_OAUTH_AUTH_PROXY_PATH,
  XAI_OAUTH_AUTH_STATUS_PATH,
} from '../src/auth-routes.ts'

describe('jsonContentTypeAccepted (CSRF defense in depth)', () => {
  it('accepts no content-type header (no body)', () => {
    expect(jsonContentTypeAccepted('')).toBe(true)
  })

  it('accepts application/json with and without charset', () => {
    expect(jsonContentTypeAccepted('application/json')).toBe(true)
    expect(jsonContentTypeAccepted('application/json; charset=utf-8')).toBe(true)
    expect(jsonContentTypeAccepted('Application/JSON')).toBe(true)
  })

  it('rejects form and other content types', () => {
    expect(jsonContentTypeAccepted('application/x-www-form-urlencoded')).toBe(false)
    expect(jsonContentTypeAccepted('multipart/form-data; boundary=x')).toBe(false)
    expect(jsonContentTypeAccepted('text/plain')).toBe(false)
  })

  it('rejects json with a different media type prefix', () => {
    // 'application/json-seq' must not pass the exact media-type check.
    expect(jsonContentTypeAccepted('application/json-seq')).toBe(false)
  })
})

describe('isTrustedRequest (loopback + Host pin + Origin)', () => {
  const loopback = '127.0.0.1'
  const headers = (host = '127.0.0.1:3080', origin?: string) => ({ host, ...origin === undefined ? {} : { origin } })

  it('accepts same-origin browser POST', () => {
    expect(isTrustedRequest(loopback, headers('127.0.0.1:3080', 'http://127.0.0.1:3080'), 'POST')).toBe(true)
    expect(isTrustedRequest('::1', headers('localhost:3080', 'http://localhost:3080'), 'POST')).toBe(true)
    expect(isTrustedRequest('::ffff:127.0.0.1', headers('[::1]:3080', 'http://[::1]:3080'), 'POST')).toBe(true)
  })

  it('rejects cross-site and cross-origin writes', () => {
    expect(isTrustedRequest(loopback, headers('127.0.0.1:3080', 'http://evil.example'), 'POST')).toBe(false)
    expect(isTrustedRequest(loopback, headers('127.0.0.1:3080', 'http://127.0.0.1:9999'), 'POST')).toBe(false)
    expect(isTrustedRequest(loopback, { host: '127.0.0.1:3080', 'sec-fetch-site': 'cross-site' }, 'POST')).toBe(false)
    // Host:port equality only (no protocol compare): an https Origin pointing
    // at an http target is blocked by browser mixed-content rules anyway.
    expect(isTrustedRequest(loopback, headers('127.0.0.1:3080', 'https://127.0.0.1:3080'), 'POST')).toBe(true)
  })

  it('accepts desktop-shell-forwarded writes (Fetch-Metadata marker kept) on loopback hosts', () => {
    // The shell strips origin and sec-fetch-site but keeps the renderer's
    // sec-fetch-mode (a fetch shows cors).
    expect(isTrustedRequest(loopback, { host: '127.0.0.1:3080', 'sec-fetch-mode': 'cors' }, 'POST')).toBe(true)
    expect(isTrustedRequest(loopback, { host: 'localhost:3080', 'sec-fetch-mode': 'cors' }, 'PUT')).toBe(true)
  })

  it('rejects header-less legacy-form writes and browser writes without Origin', () => {
    // Legacy browsers without Fetch Metadata send cross-site form POSTs with
    // neither Origin nor sec-fetch-* headers; the sec-fetch-mode requirement
    // blocks them while the shell-forwarded shape above still passes.
    expect(isTrustedRequest(loopback, { host: '127.0.0.1:3080' }, 'POST')).toBe(false)
    expect(isTrustedRequest(loopback, {}, 'POST')).toBe(false)
    expect(isTrustedRequest(loopback, { host: '127.0.0.1:3080', 'sec-fetch-site': 'same-origin' }, 'POST')).toBe(false)
    expect(isTrustedRequest(loopback, { host: '127.0.0.1:3080', 'sec-fetch-site': 'cross-site' }, 'POST')).toBe(false)
    expect(isTrustedRequest(loopback, { host: 'evil.example', 'sec-fetch-mode': 'cors' }, 'POST')).toBe(false)
  })

  it('allows no-Origin GET status reads', () => {
    expect(isTrustedRequest(loopback, headers('127.0.0.1:3080'), 'GET')).toBe(true)
  })

  it('accepts the DeepSeek desktop shell origin (dsh-app scheme) on reads and writes', () => {
    expect(isTrustedRequest(loopback, headers('127.0.0.1:3080', 'dsh-app://app'), 'GET')).toBe(true)
    expect(isTrustedRequest(loopback, headers('127.0.0.1:3080', 'dsh-app://app'), 'POST')).toBe(true)
    // The shell proxy may forward the renderer's cross-site marker; the exact
    // custom-scheme Origin is the trust anchor, not the fetch-site hint.
    expect(isTrustedRequest(loopback, { host: '127.0.0.1:3080', origin: 'dsh-app://app', 'sec-fetch-site': 'cross-site' }, 'POST')).toBe(true)
    expect(isTrustedRequest(loopback, headers('127.0.0.1:3080', 'DSH-APP://APP'), 'POST')).toBe(true)
  })

  it('still rejects look-alike origins near the desktop scheme and non-loopback peers', () => {
    expect(isTrustedRequest(loopback, headers('127.0.0.1:3080', 'dsh-app://app.evil.example'), 'POST')).toBe(false)
    expect(isTrustedRequest(loopback, headers('127.0.0.1:3080', 'x-dsh-app://app'), 'POST')).toBe(false)
    expect(isTrustedRequest(loopback, headers('127.0.0.1:3080', 'dsh-app://evil'), 'POST')).toBe(false)
    expect(isTrustedRequest(loopback, headers('127.0.0.1:3080', 'dsh-app://app/'), 'POST')).toBe(false)
    expect(isTrustedRequest('192.168.1.10', headers('127.0.0.1:3080', 'dsh-app://app'), 'GET')).toBe(false)
    // The desktop allowance sits behind the Host pin: a dsh-app Origin on a
    // non-loopback or missing Host is still rejected.
    expect(isTrustedRequest(loopback, { host: 'evil.example', origin: 'dsh-app://app' }, 'POST')).toBe(false)
    expect(isTrustedRequest(loopback, { origin: 'dsh-app://app' }, 'POST')).toBe(false)
  })

  it('rejects non-loopback peers, missing/malformed Host, and DNS-rebinding hosts', () => {
    expect(isTrustedRequest('192.168.1.10', headers('127.0.0.1:3080', 'http://127.0.0.1:3080'), 'POST')).toBe(false)
    expect(isTrustedRequest(loopback, {}, 'GET')).toBe(false)
    expect(isTrustedRequest(loopback, headers('evil.example', 'http://evil.example'), 'POST')).toBe(false)
    expect(isTrustedRequest(loopback, { host: 'evil.example' }, 'GET')).toBe(false)
  })
})

describe('isOwnerPeer (0.4 owner-only Web route gate)', () => {
  it('allows undefined legacy peers and only owner principals', () => {
    expect(isOwnerPeer(undefined)).toBe(true)
    expect(isOwnerPeer({ principal: { kind: 'owner' } })).toBe(true)
    expect(isOwnerPeer({ principal: { kind: 'share-viewer' } })).toBe(false)
    expect(isOwnerPeer({})).toBe(false)
    expect(isOwnerPeer(null)).toBe(false)
    expect(isOwnerPeer({ principal: null })).toBe(false)
    expect(isOwnerPeer('owner')).toBe(false)
  })
})

describe('registerXaiOAuthAuthRoutes owner-only Peer gate', () => {
  type Handler = (req: IncomingMessage, res: ServerResponse, peer?: unknown) => unknown
  function fixture() {
    const handlers = new Map<string, Handler>()
    const ctx = {
      effect: (fn: () => () => void) => { fn() },
      webServer: {
        register: (route: { path: string; handler: Handler }) => {
          handlers.set(route.path, route.handler)
          return () => undefined
        },
      },
    }
    registerXaiOAuthAuthRoutes(
      ctx as never,
      {
        store: { read: async () => undefined },
        availableModels: () => [],
        visibleModels: () => [],
        selectedModelIds: () => [],
        catalogSource: 'built-in',
      } as never,
      { proxyUrl: 'http://127.0.0.1:9' },
    )
    const invoke = async (path: string, method: string, peer?: unknown) => {
      const req = Readable.from([]) as unknown as IncomingMessage
      req.method = method
      req.headers = { host: '127.0.0.1:3080', origin: 'http://127.0.0.1:3080', 'content-type': 'application/json' }
      ;(req as { socket: { remoteAddress?: string } }).socket = { remoteAddress: '127.0.0.1' }
      let status = 0
      let body: unknown
      const res = {
        writeHead: (code: number) => { status = code },
        end: (text: string) => { body = JSON.parse(text) },
      } as unknown as ServerResponse
      await handlers.get(path)!(req, res, peer)
      return { status, body }
    }
    return { invoke, handlers }
  }

  it('rejects non-owner and malformed peers on all seven routes with 403', async () => {
    const { invoke, handlers } = fixture()
    const routes: Array<[string, string]> = [
      [XAI_OAUTH_AUTH_STATUS_PATH, 'GET'],
      [XAI_OAUTH_AUTH_LOGIN_PATH, 'POST'],
      [XAI_OAUTH_AUTH_IMPORT_PATH, 'POST'],
      [XAI_OAUTH_AUTH_MODELS_PATH, 'POST'],
      [XAI_OAUTH_AUTH_PROXY_PATH, 'GET'],
      [XAI_OAUTH_AUTH_OPTIONS_PATH, 'GET'],
      [XAI_OAUTH_AUTH_LOGOUT_PATH, 'POST'],
    ]
    expect(handlers.size).toBe(7)
    for (const [path, method] of routes) {
      for (const peer of [{ principal: { kind: 'share-viewer' } }, {}, null, { principal: null }]) {
        const result = await invoke(path, method, peer)
        expect(result.status).toBe(403)
        expect(result.body).toEqual({ error: 'forbidden' })
      }
    }
  })

  it('keeps owner and legacy undefined peers allowed', async () => {
    const { invoke } = fixture()
    expect((await invoke(XAI_OAUTH_AUTH_PROXY_PATH, 'GET', { principal: { kind: 'owner' } })).status).toBe(200)
    expect((await invoke(XAI_OAUTH_AUTH_PROXY_PATH, 'GET', undefined)).status).toBe(200)
  })
})

describe('readJson (body ceiling)', () => {
  function request(chunks: Buffer[], contentType = 'application/json'): IncomingMessage {
    const stream = Readable.from(chunks) as unknown as IncomingMessage
    stream.headers = { 'content-type': contentType }
    return stream
  }

  it('parses a normal JSON body', async () => {
    await expect(readJson(request([Buffer.from('{"a":1,"selected":["grok-4.6"]}')]))).resolves.toEqual({
      a: 1,
      selected: ['grok-4.6'],
    })
  })

  it('returns {} for an empty body', async () => {
    await expect(readJson(request([]))).resolves.toEqual({})
  })

  it('rejects a body over 1 MiB with a 413-class error', async () => {
    const big = Buffer.alloc(1024 * 1024 + 1, 0x41)
    await expect(readJson(request([big]))).rejects.toThrow(/too large/)
  })

  it('rejects malformed JSON', async () => {
    await expect(readJson(request([Buffer.from('{nope')]))).rejects.toThrow()
  })

  it('rejects non-JSON content types', async () => {
    await expect(readJson(request([Buffer.from('a=1')], 'application/x-www-form-urlencoded'))).rejects.toThrow(
      /content-type/,
    )
  })
})

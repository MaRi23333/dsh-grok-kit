import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { createXaiOAuthAdapter } from '../src/adapter.ts'
import { XaiOAuthSession } from '../src/session.ts'
import { XAI_OAUTH_ROUTE } from '../src/ids.ts'
import * as invariant from '../src/invariant.ts'

const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))

describe('desktop host dependency contract', () => {
  it('uses host-provided pi-ai across the supported host range without installing a plugin-owned copy', () => {
    // pi-ai stays a peer: the host adapter owns the runtime copy, so the plugin
    // never installs one of its own and never pins an old version. The lower
    // bound is the lowest pi-ai either supported host line can resolve to; the
    // range is open above so a newer host's pi-ai is accepted.
    expect(manifest.dependencies).not.toHaveProperty('@earendil-works/pi-ai')
    expect(manifest.peerDependencies['@earendil-works/pi-ai']).toBe('>=1.3.0')
    expect(manifest.peerDependenciesMeta['@earendil-works/pi-ai']).toEqual({ optional: true })
    // The dev pin is the newest published release of the targeted line, so
    // local type-checking surfaces API changes as soon as they land.
    expect(manifest.devDependencies['@earendil-works/pi-ai']).toBe('1.9.0')
    expect(manifest.devDependencies['@deepseek-ai/dsh-llm-pi-ai']).toBe('0.3.0-rc.3')
  })

  it('routes linked runtime imports to DSH without narrowing admitted host versions', () => {
    const hostPeers = [
      '@deepseek-ai/dsh-atomic-write',
      '@deepseek-ai/dsh-home-paths',
      '@deepseek-ai/dsh-llm',
      '@deepseek-ai/dsh-llm-pi-ai',
      '@deepseek-ai/dsh-tools',
      '@deepseek-ai/schemastery',
    ]
    expect(manifest.engines).not.toHaveProperty('dsh')
    expect(Object.keys(manifest.peerDependencies).filter(name => name.startsWith('@deepseek-ai/')).sort())
      .toEqual(hostPeers)
    for (const name of hostPeers) {
      expect(manifest.dependencies).not.toHaveProperty(name)
      // Out-of-tree links resolve these names from the host when declared as peers.
      expect(manifest.peerDependencies[name]).toBe('*')
      expect(manifest.peerDependenciesMeta[name]).toEqual({ optional: true })
    }
  })

  it('keeps the legacy invariant entry inert without the removed service', async () => {
    expect(manifest.peerDependencies).not.toHaveProperty('@deepseek-ai/dsh-invariants')
    expect(invariant).not.toHaveProperty('inject')
    const dispose = await invariant.apply()
    expect(dispose).toBeTypeOf('function')
    expect(dispose()).toBeUndefined()
  })

  it('resolves and prepares the OAuth route on the actual host adapter without credentials', async () => {
    const session = new XaiOAuthSession()
    try {
      const adapter = createXaiOAuthAdapter(session, () => undefined)
      const model = await adapter.resolveModel(XAI_OAUTH_ROUTE, 'grok-4.6')
      expect(model.provider).toBe(XAI_OAUTH_ROUTE)
      expect(model.id).toBe('grok-4.6')
      const prepared = await adapter.prepareCall(XAI_OAUTH_ROUTE, 'grok-4.6')
      expect(prepared.model.provider).toBe(XAI_OAUTH_ROUTE)
      expect(prepared.model.id).toBe('grok-4.6')
      expect(prepared.stream).toBeTypeOf('function')
    } finally {
      session.dispose()
    }
  })
})

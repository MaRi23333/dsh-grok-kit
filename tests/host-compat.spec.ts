import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { createXaiOAuthAdapter } from '../src/adapter.ts'
import { XaiOAuthSession } from '../src/session.ts'
import { XAI_OAUTH_ROUTE } from '../src/ids.ts'
import * as invariant from '../src/invariant.ts'

const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))

/**
 * Compare two `major.minor.patch[-prerelease]` versions the way the host's own
 * plugin gate does (dsh-app-boot `satisfies`, `includePrerelease: true`): a
 * prerelease sorts before its release, and identical versions compare equal.
 * Deliberately not `semver`: the plugin declares no semver dependency, and the
 * default `satisfies` would reject every alpha / rc runtime.
 */
function compareVersions(a: string, b: string): number {
  const split = (version: string): { core: number[]; pre: string[] } => {
    const [core = '', pre = ''] = version.split('-', 2)
    return { core: core.split('.').map(Number), pre: pre === '' ? [] : pre.split('.') }
  }
  const left = split(a)
  const right = split(b)
  for (let index = 0; index < 3; index += 1) {
    const diff = (left.core[index] ?? 0) - (right.core[index] ?? 0)
    if (diff !== 0) return diff
  }
  if (left.pre.length === 0 && right.pre.length === 0) return 0
  if (left.pre.length === 0) return 1
  if (right.pre.length === 0) return -1
  for (let index = 0; index < Math.max(left.pre.length, right.pre.length); index += 1) {
    const x = left.pre[index]
    const y = right.pre[index]
    if (x === undefined) return -1
    if (y === undefined) return 1
    if (x === y) continue
    const numericX = /^\d+$/.test(x)
    const numericY = /^\d+$/.test(y)
    if (numericX && numericY) return Number(x) - Number(y)
    if (numericX !== numericY) return numericX ? -1 : 1
    return x < y ? -1 : 1
  }
  return 0
}

/**
 * True when `runtime` satisfies one comparator of the `a || b || c` range the
 * peers declare. Mirrors npm's own rule: a comparator that names a prerelease
 * accepts prereleases of that exact `major.minor.patch`; one that does not
 * (`>=0.2.1`) still rejects them.
 */
function hostAccepts(runtime: string, range: string): boolean {
  return range.split('||').some(comparator => {
    const lower = /^>=\s*(\S+)$/.exec(comparator.trim())?.[1]
    if (lower === undefined) throw new Error(`unsupported peer comparator: ${comparator}`)
    return compareVersions(runtime, lower) >= 0
  })
}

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
    expect(manifest.devDependencies['@earendil-works/pi-ai']).toBe('1.8.0')
    expect(manifest.devDependencies['@deepseek-ai/dsh-llm-pi-ai']).toBe('0.2.3-alpha.4')
  })

  it('accepts the newest release of each host line and rejects older ones', () => {
    const dshRange = '>=0.2.2-rc.5 || >=0.2.3-0'
    for (const name of ['@deepseek-ai/dsh-llm-pi-ai', '@deepseek-ai/dsh-llm', '@deepseek-ai/dsh-tools']) {
      expect(manifest.peerDependencies[name]).toBe(dshRange)
    }
    // The `next` (rc) and `alpha` dist-tags of dsh-llm-pi-ai.
    for (const runtime of ['0.2.2-rc.5', '0.2.3-alpha.4']) {
      expect(hostAccepts(runtime, dshRange)).toBe(true)
    }
    // Anything below those, plus the 0.1 line, stays out of scope.
    for (const runtime of ['0.1.5-rc.2', '0.1.7-rc.2', '0.2.0-rc.2', '0.2.1-alpha.3', '0.2.2-rc.1', '0.2.2-rc.4']) {
      expect(hostAccepts(runtime, dshRange)).toBe(false)
    }
  })

  it('keeps a prerelease runtime acceptable to npm, not only to the host gate', () => {
    // npm skips prereleases unless a comparator names one, so a bare
    // `>=0.2.2-rc.5` would reject the alpha host at install time.
    const ranges = Object.entries(manifest.peerDependencies as Record<string, string>)
    const dsh = ranges.filter(([name]) => name.startsWith('@deepseek-ai/dsh-'))
    expect(dsh.length).toBeGreaterThan(0)
    for (const [, range] of dsh) {
      expect(range).toContain('>=0.2.2-rc.5')
      expect(range).toContain('>=0.2.3-0')
    }
    expect(manifest.peerDependencies['@deepseek-ai/cordis']).toBe('>=4.1.0 || >=4.2.0-0')
    expect(manifest.peerDependencies['@deepseek-ai/schemastery']).toBe('>=3.19.0 || >=3.20.0-0')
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

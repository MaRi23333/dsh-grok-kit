import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

interface HostSet {
  dsh: string
  piAi: string
  schemastery: string
  cordis: string
}

interface DeclaredHostPackage {
  private: boolean
  dependencies: Record<string, string>
  overrides: Record<string, string>
}

interface HostContract {
  DEFAULT_HOST: string
  HOST_SETS: Record<string, HostSet>
  declaredHostPackageJson: (version: string) => DeclaredHostPackage
  resolveHostPiAiPackageJson: (dshDir: string) => string | undefined
  readPackageVersion: (packageJsonPath: string) => string
  hostPiAiError: (actual: string, expected: string) => string | undefined
  quoteForShell: (argument: string, platform?: string) => string
  npmPackArgs: (destination: string) => string[]
}

const contractHref = new URL('../scripts/host-contract.mjs', import.meta.url).href
const contract = await import(contractHref) as HostContract

/** The newest release of each supported host line, oldest first. */
const SUPPORTED_HOSTS = [
  '0.2.2-rc.5',
  '0.2.3-alpha.4',
]

function writeJson(path: string, value: unknown) {
  mkdirSync(join(path, '..'), { recursive: true })
  writeFileSync(path, JSON.stringify(value))
}

describe('declared DSH host fixture', () => {
  it('covers every supported host runtime with an exact pi-ai pin', () => {
    expect(Object.keys(contract.HOST_SETS)).toEqual(SUPPORTED_HOSTS)
    for (const version of SUPPORTED_HOSTS) {
      const set = contract.HOST_SETS[version]
      expect(set.dsh).toBe(version)
      expect(set.piAi).toMatch(/^\d+\.\d+\.\d+$/)
      const spec = contract.declaredHostPackageJson(version)
      expect(spec.dependencies['@deepseek-ai/dsh']).toBe(version)
      expect(spec.overrides['@earendil-works/pi-ai']).toBe(set.piAi)
      expect(spec.overrides['@earendil-works/pi-ai']).not.toMatch(/[\^~><=*x]/)
    }
  })

  it('defaults both scripts to the newest tested host', () => {
    expect(contract.DEFAULT_HOST).toBe('0.2.3-alpha.4')
    expect(Object.hasOwn(contract.HOST_SETS, contract.DEFAULT_HOST)).toBe(true)
  })

  it('rejects an unknown host and a non-exact pi-ai pin', () => {
    expect(() => contract.declaredHostPackageJson('0.1.7-rc.2')).toThrow(/unknown host version/)
    expect(() => contract.declaredHostPackageJson('9.9.9')).toThrow(/unknown host version/)
  })

  it('rejects a host whose resolved pi-ai is not the declared pin', () => {
    expect(contract.hostPiAiError('1.3.0', '1.3.0')).toBeUndefined()
    expect(contract.hostPiAiError('1.4.0', '1.3.0')).toBe('host pi-ai is 1.4.0, expected 1.3.0')
    expect(contract.hostPiAiError('1.5.0', '1.3.0')).toBe('host pi-ai is 1.5.0, expected 1.3.0')
  })

  it('resolves the pi-ai copy the host adapter loads, preferring a nested copy', () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-grok-kit-host-contract-'))
    try {
      const dshDir = join(root, 'node_modules', '@deepseek-ai', 'dsh')
      writeJson(join(dshDir, 'package.json'), { name: '@deepseek-ai/dsh', version: '0.2.3-alpha.4' })
      writeJson(join(root, 'node_modules', '@deepseek-ai', 'dsh-llm-pi-ai', 'package.json'), {
        name: '@deepseek-ai/dsh-llm-pi-ai',
        version: '0.2.3-alpha.4',
      })
      writeJson(join(root, 'node_modules', '@earendil-works', 'pi-ai', 'package.json'), { version: '1.8.0' })
      const hoisted = contract.resolveHostPiAiPackageJson(dshDir)
      expect(hoisted).toBeTruthy()
      expect(contract.readPackageVersion(hoisted!)).toBe('1.8.0')

      writeJson(join(root, 'node_modules', '@deepseek-ai', 'dsh-llm-pi-ai', 'node_modules', '@earendil-works', 'pi-ai', 'package.json'), {
        version: '1.5.0',
      })
      const nested = contract.resolveHostPiAiPackageJson(dshDir)
      expect(nested).toBeTruthy()
      expect(contract.readPackageVersion(nested!)).toBe('1.5.0')
      expect(contract.hostPiAiError(contract.readPackageVersion(nested!), '1.8.0')).toBe('host pi-ai is 1.5.0, expected 1.8.0')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('keeps CI and publish on the pinned smoke instead of a floating global host', () => {
    const ci = readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8')
    const publish = readFileSync(new URL('../.github/workflows/publish.yml', import.meta.url), 'utf8')
    const smoke = readFileSync(new URL('../scripts/pack-install-smoke.mjs', import.meta.url), 'utf8')
    const probe = readFileSync(new URL('../scripts/verify-host-compat.mjs', import.meta.url), 'utf8')
    for (const source of [ci, publish]) {
      expect(source).toContain('node scripts/pack-install-smoke.mjs')
      expect(source).not.toContain('npm install -g @deepseek-ai/dsh')
    }
    expect(smoke).toContain('declaredHostPackageJson')
    expect(smoke).toContain('hostPiAiError')
    expect(smoke).not.toContain('npm install -g')
    expect(probe).toContain("from './host-contract.mjs'")
    expect(probe).toContain("overrides: { '@earendil-works/pi-ai': set.piAi }")
    // CI probes every supported host, not only the default one.
    for (const version of SUPPORTED_HOSTS) {
      expect(ci).toContain(`node scripts/verify-host-compat.mjs ${version}`)
    }
  })

  it('packs into a scratch directory with JSON output off, on every platform', () => {
    // `--silent` does not turn JSON off when npm_config_json=true is inherited,
    // and the scripts read the last stdout line as the tarball name.
    const args = contract.npmPackArgs('/tmp/scratch')
    expect(args).toContain('--json=false')
    expect(args).toContain('--pack-destination')
    expect(args.at(-1)).toBe('/tmp/scratch')
    // POSIX execFileSync passes argv directly; cmd.exe needs the quoting.
    expect(contract.quoteForShell('/tmp/a b', 'linux')).toBe('/tmp/a b')
    expect(contract.quoteForShell('C:\\Users\\John Doe\\T', 'win32')).toBe('"C:\\Users\\John Doe\\T"')
    expect(contract.quoteForShell('C:\\a"b', 'win32')).toBe('"C:\\a""b"')
  })

  it('never packs into the repository root', () => {
    // A tarball a person left in the root would be overwritten and removed by
    // the scripts' cleanup; both must pack into their scratch directory.
    for (const name of ['verify-host-compat.mjs', 'pack-install-smoke.mjs']) {
      const source = readFileSync(new URL(`../scripts/${name}`, import.meta.url), 'utf8')
      expect(source).toContain('npmPackArgs(work)')
      expect(source).not.toContain("'--pack-destination', work]")
    }
  })
})

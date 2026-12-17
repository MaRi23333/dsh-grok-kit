import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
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

interface ShellCommandSpec {
  file: string
  args: string[]
  options: {
    shell: boolean
    windowsVerbatimArguments?: boolean
  }
}

interface HostContract {
  DEFAULT_HOST: string
  HOST_SETS: Record<string, HostSet>
  declaredHostPackageJson: (version: string) => DeclaredHostPackage
  resolveHostPiAiPackageJson: (dshDir: string) => string | undefined
  readPackageVersion: (packageJsonPath: string) => string
  hostPiAiError: (actual: string, expected: string) => string | undefined
  quoteForShell: (argument: string, platform?: string) => string
  shellCommandSpec: (file: string, args: string[], platform?: string, comspec?: string) => ShellCommandSpec
  execCommand: (file: string, args: string[], opts?: Record<string, unknown>) => string
  npmPackArgs: (destination: string) => string[]
}

const contractHref = new URL('../scripts/host-contract.mjs', import.meta.url).href
const contract = await import(contractHref) as HostContract

/** The newest release of each supported host line, oldest first. */
const SUPPORTED_HOSTS = [
  '0.2.2-rc.5',
  '0.2.3-alpha.4',
  '0.3.0-rc.3',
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
    expect(contract.DEFAULT_HOST).toBe('0.3.0-rc.3')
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
      for (const version of SUPPORTED_HOSTS) {
        expect(source).toContain(`node scripts/pack-install-smoke.mjs ${version}`)
      }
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
      expect(source).toContain('execCommand(')
    }
  })

  it('resolves the installed plugin entry URL after host resolution setup before checking pi-ai', () => {
    const smoke = readFileSync(new URL('../scripts/pack-install-smoke.mjs', import.meta.url), 'utf8')
    const hookInstallIdx = smoke.indexOf('new boot.PluginPackages(new Context(), { resolution })')
    const resolvedEntryIdx = smoke.indexOf('const resolvedEntryUrl = import.meta.resolve(entryUrl)')
    const resolvedPackageIdx = smoke.indexOf("const resolvedPackageUrl = import.meta.resolve('dsh-grok-kit', profileUrl)")
    const pluginPiAiIdx = smoke.indexOf('const pluginPiAi = import.meta.resolve(piAi, resolvedEntryUrl)')
    const importPluginIdx = smoke.indexOf('const plugin = await import(resolvedEntryUrl)')

    expect(hookInstallIdx).toBeGreaterThan(-1)
    expect(resolvedEntryIdx).toBeGreaterThan(hookInstallIdx)
    expect(resolvedPackageIdx).toBeGreaterThan(hookInstallIdx)
    expect(pluginPiAiIdx).toBeGreaterThan(resolvedEntryIdx)
    expect(importPluginIdx).toBeGreaterThan(resolvedEntryIdx)
    expect(smoke).not.toContain('import.meta.resolve(piAi, entryUrl)')
    expect(smoke).not.toContain('await import(entryUrl)')
    expect(smoke).toContain('realpathSync(fileURLToPath(resolvedEntryUrl))')
    expect(smoke).toContain("console.log('pack-install-smoke: resolved plugin entry ' + resolvedEntryUrl)")
    expect(smoke).toContain("console.log('pack-install-smoke: installed plugin and host adapter share ' + hostPiAi)")
  })

  it('quotes executable and argument paths containing spaces safely across platforms', () => {
    const posix = contract.shellCommandSpec(
      '/tmp/a b/dsh',
      ['plugin', '--profile', 'web', 'add', '/tmp/c d/pkg.tgz'],
      'linux',
    )
    expect(posix).toEqual({
      file: '/tmp/a b/dsh',
      args: ['plugin', '--profile', 'web', 'add', '/tmp/c d/pkg.tgz'],
      options: { shell: false },
    })

    const winBothSpaced = contract.shellCommandSpec(
      'C:\\Users\\John Doe\\dsh.cmd',
      ['plugin', '--profile', 'web', 'add', 'C:\\Temp Dir\\dsh-grok-kit-0.2.13.tgz'],
      'win32',
      'C:\\Windows\\System32\\cmd.exe',
    )
    expect(winBothSpaced).toEqual({
      file: 'C:\\Windows\\System32\\cmd.exe',
      args: [
        '/d',
        '/s',
        '/c',
        '""C:\\Users\\John Doe\\dsh.cmd" plugin --profile web add "C:\\Temp Dir\\dsh-grok-kit-0.2.13.tgz""',
      ],
      options: { shell: false, windowsVerbatimArguments: true },
    })

    const winBareNpm = contract.shellCommandSpec(
      'npm',
      contract.npmPackArgs('C:\\Temp Dir\\work'),
      'win32',
      'cmd.exe',
    )
    expect(winBareNpm).toEqual({
      file: 'cmd.exe',
      args: [
        '/d',
        '/s',
        '/c',
        '"npm pack --ignore-scripts --silent --json=false --pack-destination "C:\\Temp Dir\\work""',
      ],
      options: { shell: false, windowsVerbatimArguments: true },
    })

    // End-to-end execution with both the executable and an argument under spaced directories.
    const root = mkdtempSync(join(tmpdir(), 'dsh grok exec '))
    try {
      const binDir = join(root, 'bin dir')
      const argDir = join(root, 'arg dir')
      mkdirSync(binDir, { recursive: true })
      mkdirSync(argDir, { recursive: true })
      const echoScript = join(binDir, 'echo args.mjs')
      writeFileSync(echoScript, 'console.log(JSON.stringify(process.argv.slice(2)))\n')
      let shimPath: string
      if (process.platform === 'win32') {
        shimPath = join(binDir, 'dsh shim.cmd')
        writeFileSync(shimPath, `@"${process.execPath}" "%~dp0echo args.mjs" %*\r\n`)
      } else {
        shimPath = join(binDir, 'dsh shim')
        writeFileSync(shimPath, `#!/bin/sh\nexec "${process.execPath}" "$(dirname "$0")/echo args.mjs" "$@"\n`)
        chmodSync(shimPath, 0o755)
      }
      const spacedTarball = join(argDir, 'dsh-grok-kit 0.2.13.tgz')
      const addOut = contract.execCommand(shimPath, ['plugin', '--profile', 'web', 'add', spacedTarball])
      expect(JSON.parse(addOut)).toEqual(['plugin', '--profile', 'web', 'add', spacedTarball])

      const versionOut = contract.execCommand(shimPath, ['--version'])
      expect(JSON.parse(versionOut)).toEqual(['--version'])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

/**
 * Declared DSH host contract shared by the pack-install smoke and the
 * offline host-compat probe.
 *
 * The plugin supports the newest release of each published host line and takes
 * pi-ai from the host adapter instead of installing its own copy. Each set
 * below is one host runtime with the pi-ai that runtime is tested against:
 *
 *   host            pi-ai   cordis           schemastery
 *   0.2.2-rc.5      1.8.0   4.1.0            3.19.0
 *   0.2.3-alpha.4   1.8.0   4.2.0-alpha.3    3.20.0-alpha.3
 *
 * Those are the `next` (rc) and `alpha` dist-tags of dsh-llm-pi-ai, so they are
 * what a current installation actually runs; older releases of each line are
 * deliberately out of scope. The 0.1 host line is not supported either: its
 * adapter contract predates the profile fields the plugin supplies.
 *
 * Both hosts declare `pi-ai ^1.3.0` / `^1.8.0`, so a plain install floats to
 * the newest 1.x. Every set therefore installs through declaredHostPackageJson,
 * whose override stays exact, and a mismatched copy still fails the smoke.
 */
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

/** Newest tested host; the default for both scripts. */
export const DEFAULT_HOST = '0.2.3-alpha.4'

/**
 * Quote one argument for the shell-backed `execFileSync` calls both scripts
 * make on Windows. `cmd.exe` does not preserve argument boundaries, so a
 * `%TEMP%` containing a space would otherwise split a path into two
 * arguments and `npm pack --pack-destination` would write somewhere else.
 * POSIX `execFileSync` passes argv directly and needs no quoting.
 */
export function quoteForShell(argument, platform = process.platform) {
  if (platform !== 'win32') return argument
  return `"${argument.replaceAll('"', '""')}"`
}

/**
 * Arguments for the `npm pack` both scripts run. `--json=false` is explicit
 * because the scripts inherit `process.env`: with `npm_config_json=true` (or an
 * `.npmrc` setting it), `--silent` does NOT turn JSON off, npm then prints a
 * JSON document instead of the tarball name, and reading the last line as a
 * filename would fail the next install.
 */
export function npmPackArgs(destination) {
  return ['pack', '--ignore-scripts', '--silent', '--json=false', '--pack-destination', quoteForShell(destination)]
}

export const HOST_SETS = {
  '0.2.2-rc.5': {
    dsh: '0.2.2-rc.5',
    piAi: '1.8.0',
    schemastery: '3.19.0',
    cordis: '4.1.0',
  },
  '0.2.3-alpha.4': {
    dsh: '0.2.3-alpha.4',
    piAi: '1.8.0',
    schemastery: '3.20.0-alpha.3',
    cordis: '4.2.0-alpha.3',
  },
}

const EXACT_VERSION = /^\d+\.\d+\.\d+$/

export function declaredHostPackageJson(version) {
  const set = HOST_SETS[version]
  if (set === undefined) throw new Error(`unknown host version "${version}"`)
  if (!EXACT_VERSION.test(set.piAi)) {
    throw new Error(`declared pi-ai pin must be an exact version, got ${set.piAi}`)
  }
  return {
    private: true,
    dependencies: { '@deepseek-ai/dsh': set.dsh },
    overrides: { '@earendil-works/pi-ai': set.piAi },
  }
}

/** Node's nearest node_modules walk, starting at startDir. */
export function resolveNearestPackageJson(startDir, packageName) {
  const parts = packageName.split('/')
  let dir = startDir
  const seen = new Set()
  while (!seen.has(dir)) {
    seen.add(dir)
    const candidate = join(dir, 'node_modules', ...parts, 'package.json')
    if (existsSync(candidate)) return candidate
    const parent = dirname(dir)
    if (parent === dir) return undefined
    dir = parent
  }
  return undefined
}

/**
 * Package the host adapter would load. A copy nested under dsh-llm-pi-ai
 * wins over a hoisted copy, matching Node resolution.
 */
export function resolveHostPiAiPackageJson(dshDir) {
  const adapter = resolveNearestPackageJson(dshDir, '@deepseek-ai/dsh-llm-pi-ai')
  const start = adapter === undefined ? dshDir : dirname(adapter)
  return resolveNearestPackageJson(start, '@earendil-works/pi-ai')
}

export function readPackageVersion(packageJsonPath) {
  return JSON.parse(readFileSync(packageJsonPath, 'utf8')).version
}

/** Undefined when the installed host matches the declared pin. */
export function hostPiAiError(actual, expected) {
  if (actual === expected) return undefined
  return `host pi-ai is ${actual}, expected ${expected}`
}

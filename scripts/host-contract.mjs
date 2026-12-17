/**
 * Declared DSH host contract shared by the pack-install smoke and the
 * offline host-compat probe.
 *
 * The plugin takes pi-ai from the host adapter. Each test set
 * below is one host runtime with the pi-ai that runtime is tested against:
 *
 *   host            pi-ai   cordis           schemastery
 *   0.2.2-rc.5      1.8.0   4.1.0            3.19.0
 *   0.2.3-alpha.4   1.8.0   4.2.0-alpha.3    3.20.0-alpha.3
 *   0.3.0-rc.3      1.9.0   4.2.1            3.20.1
 *
 * The 0.2 hosts declare `pi-ai ^1.3.0` / `^1.8.0`, and the 0.3 host declares
 * `pi-ai ^1.9.0`, so a plain install floats to the newest 1.x. Every set
 * therefore installs through declaredHostPackageJson, whose override stays
 * exact, and a mismatched copy still fails the smoke.
 */
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

/** Newest tested host; the default for both scripts. */
export const DEFAULT_HOST = '0.3.0-rc.3'

/**
 * Quote one argument for `cmd.exe` on Windows. `cmd.exe` does not preserve
 * argument boundaries on its own, so a `%TEMP%` containing a space would
 * otherwise split a path into two arguments.
 * POSIX `execFileSync` passes argv directly and needs no quoting.
 */
export function quoteForShell(argument, platform = process.platform) {
  if (platform !== 'win32') return argument
  return `"${argument.replaceAll('"', '""')}"`
}

/**
 * Quote one executable or argument token for `cmd.exe /d /s /c`. Bare command
 * names without whitespace or shell metacharacters (such as `npm`) stay
 * unquoted: `cmd.exe` resolves `"npm"` via PATH but computes `%~dp0` inside
 * `npm.cmd` from the current working directory instead of `npm.cmd`'s directory.
 */
function quoteCmdToken(token) {
  if (token !== '' && !/[\s"&|<>()^,;!]/.test(token)) return token
  return quoteForShell(token, 'win32')
}

/**
 * Build cross-platform `execFileSync` arguments for running a CLI or `.cmd`
 * shim. On POSIX, `file` and `args` pass directly with `shell: false`. On
 * Windows, `.cmd` shims (`npm`, `dsh.cmd`) run through `cmd.exe /d /s /c`
 * with an outer-quoted command line and `windowsVerbatimArguments: true` so
 * `cmd.exe` strips only the outer quotes and preserves inner quotes even when
 * both the executable path and arguments contain spaces.
 */
export function shellCommandSpec(
  file,
  args,
  platform = process.platform,
  comspec = process.env.ComSpec || 'cmd.exe',
) {
  if (platform !== 'win32') {
    return { file, args: [...args], options: { shell: false } }
  }
  const command = [file, ...args].map(quoteCmdToken).join(' ')
  return {
    file: comspec,
    args: ['/d', '/s', '/c', `"${command}"`],
    options: { shell: false, windowsVerbatimArguments: true },
  }
}

/**
 * Run a command synchronously across platforms. Passing `shell: false` runs
 * `file` directly without wrapping in `cmd.exe` (for example `process.execPath`).
 */
export function execCommand(file, args, opts = {}) {
  if (opts.shell === false) {
    return execFileSync(file, args, { encoding: 'utf8', ...opts })
  }
  const comspec = opts.env?.ComSpec ?? opts.env?.COMSPEC ?? process.env.ComSpec ?? 'cmd.exe'
  const spec = shellCommandSpec(file, args, process.platform, comspec)
  return execFileSync(spec.file, spec.args, {
    encoding: 'utf8',
    ...opts,
    ...spec.options,
  })
}

/**
 * Arguments for the `npm pack` both scripts run. `--json=false` is explicit
 * because the scripts inherit `process.env`: with `npm_config_json=true` (or an
 * `.npmrc` setting it), `--silent` does NOT turn JSON off, npm then prints a
 * JSON document instead of the tarball name, and reading the last line as a
 * filename would fail the next install.
 */
export function npmPackArgs(destination) {
  return ['pack', '--ignore-scripts', '--silent', '--json=false', '--pack-destination', destination]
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
  '0.3.0-rc.3': {
    dsh: '0.3.0-rc.3',
    piAi: '1.9.0',
    schemastery: '3.20.1',
    cordis: '4.2.1',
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

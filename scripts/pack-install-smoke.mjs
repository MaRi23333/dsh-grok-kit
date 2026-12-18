#!/usr/bin/env node
/**
 * Isolated DSH pack-install smoke (DSH 0.3.0-rc.3 by default): install the declared
 * host with pi-ai pinned, npm pack, `dsh plugin add` into the `web` profile,
 * booted `--help`, and the plugin entry.
 * Isolates DSH_HOME / HOME / USERPROFILE and package-manager config/cache.
 * Does not read real user credentials.
 *
 * Does not use a preinstalled `dsh`. A 0.2.2 / 0.2.3 / 0.3.0-rc.3 host depends
 * on pi-ai ^1.3.0 / ^1.8.0 / ^1.9.0, so a global install of that DSH release floats off the
 * tested pin. The install override is exact, and a mismatched copy still
 * fails the smoke.
 *
 * Usage: node scripts/pack-install-smoke.mjs [0.3.0-rc.3]
 */
import { existsSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DEFAULT_HOST, HOST_SETS, declaredHostPackageJson, execCommand, hostPiAiError, npmPackArgs, resolveHostPiAiPackageJson } from './host-contract.mjs'

const requestedDsh = process.argv[2] ?? DEFAULT_HOST
if (!Object.hasOwn(HOST_SETS, requestedDsh)) {
  console.error(`pack-install-smoke: unknown host version "${requestedDsh}" (known: ${Object.keys(HOST_SETS).join(', ')})`)
  process.exit(2)
}
const { dsh: EXPECTED_DSH, piAi: EXPECTED_PI_AI } = HOST_SETS[requestedDsh]
const PROFILE = 'web'
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const EXPECTED_PLUGIN_VERSION = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version

function run(file, args, opts = {}) {
  return execCommand(file, args, opts)
}

// Canonicalize the scratch root (Windows drive-letter casing / 8.3 short paths,
// macOS /var -> /private/var) so DSH_HOME matches the realpath spelling pnpm writes
// into profile junctions; dsh-app-boot's profile prefix matching is case-sensitive.
const work = realpathSync.native(mkdtempSync(join(tmpdir(), 'dsh-grok-kit-smoke-')))
const home = join(work, 'home')
const dshHome = join(work, 'dsh-home')
const npmCache = join(work, 'npm-cache')
const pnpmHome = join(work, 'pnpm-home')
const appdata = join(work, 'appdata')
mkdirSync(home)
mkdirSync(dshHome)
mkdirSync(npmCache)
mkdirSync(pnpmHome)
mkdirSync(appdata)
const npmrc = join(work, 'npmrc')
writeFileSync(npmrc, `cache=${npmCache.replaceAll('\\', '/')}\n`)

const env = {
  ...process.env,
  DSH_HOME: dshHome,
  HOME: home,
  USERPROFILE: home,
  APPDATA: appdata,
  LOCALAPPDATA: join(work, 'localappdata'),
  npm_config_userconfig: npmrc,
  npm_config_cache: npmCache,
  PNPM_HOME: pnpmHome,
  XDG_CACHE_HOME: join(work, 'xdg-cache'),
  XDG_CONFIG_HOME: join(work, 'xdg-config'),
}

let tarball
try {
  const hostPrefix = join(work, 'host')
  mkdirSync(hostPrefix)
  writeFileSync(join(hostPrefix, 'package.json'), `${JSON.stringify(declaredHostPackageJson(requestedDsh), null, 2)}\n`)
  run('npm', [
    'install',
    '--ignore-scripts',
    '--no-audit',
    '--no-fund',
    '--loglevel=error',
  ], { cwd: hostPrefix, env, stdio: 'inherit' })
  const binName = process.platform === 'win32' ? 'dsh.cmd' : 'dsh'
  const bin = join(hostPrefix, 'node_modules', '.bin', binName)
  if (!existsSync(bin)) throw new Error(`declared host install is missing ${bin}`)
  const dshDir = join(hostPrefix, 'node_modules', '@deepseek-ai', 'dsh')
  const versionOut = run(bin, ['--version'], { env, cwd: work })
  if (!versionOut.includes(EXPECTED_DSH)) {
    throw new Error(`dsh --version is not ${EXPECTED_DSH}: ${versionOut.trim()}`)
  }
  const dshPkg = JSON.parse(readFileSync(join(dshDir, 'package.json'), 'utf8'))
  if (dshPkg.version !== EXPECTED_DSH) {
    throw new Error(`@deepseek-ai/dsh package is ${dshPkg.version}, expected ${EXPECTED_DSH}`)
  }
  const piPkg = resolveHostPiAiPackageJson(dshDir)
  if (piPkg === undefined) throw new Error(`host pi-ai not found from ${dshDir}`)
  const piVersion = JSON.parse(readFileSync(piPkg, 'utf8')).version
  const piError = hostPiAiError(piVersion, EXPECTED_PI_AI)
  if (piError !== undefined) throw new Error(piError)
  console.log(`pack-install-smoke: declared host pi-ai ${piVersion} at ${piPkg}`)

  // Pack into the scratch directory: `npm pack` in the repo root writes a
  // `<name>-<version>.tgz` there, and a tarball a person left in the root
  // would be overwritten and then removed by the cleanup below.
  const packLines = run('npm', npmPackArgs(work), { cwd: root, env }).trim().split(/\r?\n/)
  const packName = packLines.at(-1)
  if (!packName) throw new Error('npm pack produced no tarball name')
  tarball = resolve(work, packName)
  console.log(`pack-install-smoke: packed ${tarball}`)

  // pnpm 11 hard-fails installs when dependency build scripts are neither allowed nor
  // explicitly denied (ERR_PNPM_IGNORED_BUILDS). A 1.x pi-ai pins @google/genai and pulls
  // protobufjs, both shipping build scripts. Declare them denied at the profile root where
  // `dsh plugin add` runs pnpm so the smoke measures pack/install/boot rather than builds.
  const profileDir = join(dshHome, 'profiles', PROFILE)
  mkdirSync(profileDir, { recursive: true })
  writeFileSync(join(profileDir, 'pnpm-workspace.yaml'), "allowBuilds:\n  '@google/genai': false\n  protobufjs: false\n")

  run(bin, ['plugin', '--profile', PROFILE, 'add', tarball], { env, cwd: work, stdio: 'inherit' })

  const dump = run(bin, ['--profile', PROFILE, '--dump-config'], { env, cwd: work })
  if (!dump.includes('dsh-grok-kit')) throw new Error('dump-config does not mention dsh-grok-kit')
  if (!/backendSearch:\s*false/.test(dump) && !/"backendSearch":\s*false/.test(dump)) {
    throw new Error(`dump-config does not show backendSearch: false\n${dump.slice(0, 2000)}`)
  }

  const help = run(bin, ['--profile', PROFILE, '--help'], {
    env,
    cwd: work,
    timeout: 30_000,
  })
  if (!help.includes('Usage: dsh --profile web') && !help.includes('Serve the DeepSeek Harness browser UI.')) {
    throw new Error(`booted web profile help did not contain a stable web marker\n${help.slice(0, 2000)}`)
  }

  const pluginDir = join(dshHome, 'profiles', PROFILE, 'node_modules', 'dsh-grok-kit')
  const manifest = JSON.parse(readFileSync(join(pluginDir, 'package.json'), 'utf8'))
  if (manifest.version !== EXPECTED_PLUGIN_VERSION) {
    throw new Error(`installed plugin version is ${manifest.version}, expected ${EXPECTED_PLUGIN_VERSION}`)
  }
  if (!existsSync(join(pluginDir, 'lib', 'index.js'))) {
    throw new Error('installed plugin is missing lib/index.js')
  }
  const resolveProbe = join(work, 'installed-plugin-resolution.mjs')
  writeFileSync(resolveProbe, `
import assert from 'node:assert/strict'
import { realpathSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const [installAnchor, profileDir, entry] = process.argv.slice(2)
const installUrl = pathToFileURL(installAnchor).href
const profileUrl = new URL('./', pathToFileURL(join(profileDir, 'package.json'))).href
const entryUrl = pathToFileURL(entry).href
const boot = await import(import.meta.resolve('@deepseek-ai/dsh-app-boot', installUrl))
// Newer hosts intercept resolution. Earlier hosts project their dependencies
// into the profile when the CLI boots, so native resolution sees the links.
if (typeof boot.createRuntimeResolution === 'function') {
  const { Context } = await import(import.meta.resolve('@deepseek-ai/cordis', installUrl))
  const profile = boot.loadProfileDirectory('dsh', profileDir, installAnchor)
  const resolution = await boot.createRuntimeResolution({ installAnchor, profile })
  new boot.PluginPackages(new Context(), { resolution })
}

// Resolve the plugin entry URL after host resolution setup so bare imports
// check the real virtual-store location that Node loads rather than the
// profile symlink/junction path.
const resolvedEntryUrl = import.meta.resolve(entryUrl)
const resolvedPackageUrl = import.meta.resolve('dsh-grok-kit', profileUrl)
const realEntry = realpathSync(entry)
assert.equal(resolvedPackageUrl, resolvedEntryUrl, 'profile package lookup must resolve the same plugin entry URL')
assert.equal(realpathSync(fileURLToPath(resolvedEntryUrl)), realEntry, 'resolved plugin entry must match the real entry path')
assert.equal(fileURLToPath(resolvedEntryUrl), realEntry, 'resolved plugin entry must dereference the profile link')

const adapterUrl = import.meta.resolve('@deepseek-ai/dsh-llm-pi-ai', installUrl)
const piAi = '@earendil-works/pi-ai'
const hostPiAi = import.meta.resolve(piAi, adapterUrl)
const pluginPiAi = import.meta.resolve(piAi, resolvedEntryUrl)
assert.equal(realpathSync(fileURLToPath(pluginPiAi)), realpathSync(fileURLToPath(hostPiAi)), 'installed plugin and host adapter must resolve the same pi-ai entry')
assert.equal(await import(pluginPiAi), await import(hostPiAi), 'installed plugin and host adapter must share the pi-ai module instance')
const plugin = await import(resolvedEntryUrl)
assert.equal(typeof plugin.createXaiOAuthAdapter, 'function')
console.log('pack-install-smoke: resolved plugin entry ' + resolvedEntryUrl)
console.log('pack-install-smoke: installed plugin and host adapter share ' + hostPiAi)
`)
  run(process.execPath, [
    '--experimental-import-meta-resolve', resolveProbe,
    join(dshDir, 'package.json'), profileDir, join(pluginDir, 'lib', 'index.js'),
  ], { shell: false, env, cwd: work, timeout: 30_000, stdio: 'inherit' })
  console.log(`pack-install-smoke: OK — DSH ${EXPECTED_DSH} / pi-ai ${EXPECTED_PI_AI} / booted web profile loaded dsh-grok-kit@${EXPECTED_PLUGIN_VERSION}`)
} finally {
  // The tarball lives inside `work`; removing the directory removes it too.
  rmSync(work, { recursive: true, force: true })
}

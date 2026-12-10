// Worker-side coding agent harness detection & scoped version-pinned installation.
// Policy-compliant:
// - Never executes remote `curl | bash` scripts or unpinned global installs (`npm -g`, `uv tool`, `pip --user`).
// - Global & script-based CLIs display copyable official commands for the user to run in their own terminal.
// - In-plugin installation is restricted to explicitly confirmed, version-pinned packages inside isolated
//   scoped directories (~/.orca-switchboard/tools/{repos,workspaces}/<id>/<harness>) with one-click uninstall.
import { execFile } from 'node:child_process'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import {
  BUILT_IN_HARNESSES,
  findHarnessDefinition,
  type HarnessDefinition,
  type HarnessInstallStatus,
  type RouteScope
} from './types'

export interface CommandRunResult {
  stdout: string
  stderr: string
}

export type RunCommandLike = (
  file: string,
  args: readonly string[],
  options: { cwd?: string; env?: Record<string, string | undefined>; timeoutMs?: number }
) => Promise<CommandRunResult>

export interface HarnessInstallOptions {
  homeDir?: string
  pathEnv?: string
  runCommandImpl?: RunCommandLike
  timeoutMs?: number
}

const DEFAULT_INSTALL_TIMEOUT_MS = 180_000
const PINNED_VERSION_RE = /^[0-9][0-9A-Za-z._+-]{0,63}$/

export function validatePinnedVersion(raw: string | undefined): string {
  const cleaned = (raw ?? '').trim()
  if (!cleaned || !PINNED_VERSION_RE.test(cleaned)) {
    throw new Error(
      `An explicit pinned version (e.g. 1.2.3) is required for scoped installation; got '${cleaned || '(empty)'}'.`
    )
  }
  return cleaned
}

function defaultRunCommand(
  file: string,
  args: readonly string[],
  options: { cwd?: string; env?: Record<string, string | undefined>; timeoutMs?: number }
): Promise<CommandRunResult> {
  return new Promise((resolve, reject) => {
    execFile(
      file,
      args,
      {
        cwd: options.cwd,
        env: options.env,
        timeout: options.timeoutMs ?? DEFAULT_INSTALL_TIMEOUT_MS,
        maxBuffer: 8 * 1024 * 1024
      },
      (error, stdout, stderr) => {
        if (error) {
          const detail = (stderr || stdout || error.message || 'Command failed').trim()
          const tail = detail.split('\n').slice(-6).join('\n')
          reject(new Error(`${file} ${args.join(' ')} failed: ${tail}`))
          return
        }
        resolve({ stdout: stdout ?? '', stderr: stderr ?? '' })
      }
    )
  })
}

async function isExecutableFile(filePath: string): Promise<boolean> {
  try {
    const st = await fs.stat(filePath)
    if (!st.isFile()) return false
    if (process.platform === 'win32') return true
    return (st.mode & 0o111) !== 0
  } catch {
    return false
  }
}

export function sanitizeScopeKey(raw: string): string {
  const cleaned = raw.trim().replace(/[^a-zA-Z0-9._-]+/g, '_').replace(/^_+|_+$/g, '')
  if (!cleaned || /^\.+$/.test(cleaned)) return 'default'
  return cleaned.length > 80 ? `${cleaned.slice(0, 64)}_${cleaned.slice(-15)}` : cleaned
}

export function scopedToolDir(
  scope: 'repo' | 'workspace',
  scopeId: string,
  harnessId: string,
  homeDir: string = os.homedir()
): string {
  const bucket = scope === 'repo' ? 'repos' : 'workspaces'
  return path.join(homeDir, '.orca-switchboard', 'tools', bucket, sanitizeScopeKey(scopeId), harnessId)
}

export function scopedBinDirsForToolDir(toolDir: string): string[] {
  const isWin = process.platform === 'win32'
  return isWin
    ? [path.join(toolDir, 'node_modules', '.bin'), path.join(toolDir, '.venv', 'Scripts')]
    : [path.join(toolDir, 'node_modules', '.bin'), path.join(toolDir, '.venv', 'bin')]
}

function standardUserBinDirs(homeDir: string): string[] {
  const dirs = [
    path.join(homeDir, '.local', 'bin'),
    path.join(homeDir, '.npm-global', 'bin'),
    path.join(homeDir, '.opencode', 'bin'),
    path.join(homeDir, '.bun', 'bin'),
    path.join(homeDir, '.volta', 'bin'),
    path.join(homeDir, '.cargo', 'bin'),
    path.join(homeDir, '.cursor', 'bin'),
    path.join(homeDir, '.factory', 'bin'),
    path.join(homeDir, '.kimi', 'bin'),
    path.join(homeDir, '.freehand', 'bin')
  ]
  if (process.platform !== 'win32') {
    dirs.push('/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin')
  }
  return dirs
}

function buildSearchPathDirs(homeDir: string, pathEnv?: string): string[] {
  const sep = process.platform === 'win32' ? ';' : ':'
  const fromEnv = (pathEnv ?? process.env.PATH ?? '')
    .split(sep)
    .map((s) => s.trim())
    .filter(Boolean)
  // When pathEnv is explicitly supplied (e.g. isolated unit tests), omit system-wide
  // /opt/homebrew/bin & /usr/local/bin so host-installed CLIs never leak into assertions.
  const extras =
    pathEnv !== undefined
      ? standardUserBinDirs(homeDir).filter((d) => d.startsWith(homeDir))
      : standardUserBinDirs(homeDir)
  const seen = new Set<string>()
  const merged: string[] = []
  for (const dir of [...fromEnv, ...extras]) {
    if (!seen.has(dir)) {
      seen.add(dir)
      merged.push(dir)
    }
  }
  return merged
}

async function findBinInDirs(bins: readonly string[], dirs: readonly string[]): Promise<string | null> {
  const exts = process.platform === 'win32' ? ['.cmd', '.exe', '.bat', ''] : ['']
  for (const dir of dirs) {
    for (const bin of bins) {
      for (const ext of exts) {
        const candidate = path.join(dir, `${bin}${ext}`)
        if (await isExecutableFile(candidate)) {
          return candidate
        }
      }
    }
  }
  return null
}

export function describeInstallCommands(
  harness: HarnessDefinition,
  hasUv: boolean
): { globalCommand: string; scopedCommand: string | null } {
  const spec = harness.install
  const pin = spec.pinnedVersion
  if (spec.strategy === 'npm' && spec.packageName) {
    const pinnedSpec = pin ? `${spec.packageName}@${pin}` : spec.packageName
    return {
      globalCommand: `npm install -g ${pinnedSpec}`,
      scopedCommand: pin
        ? `npm install --prefix ~/.orca-switchboard/tools/<scope>/${harness.id} ${pinnedSpec}`
        : null
    }
  }
  if (spec.strategy === 'python' && spec.packageName) {
    const pinnedSpec = pin ? `${spec.packageName}==${pin}` : spec.packageName
    return {
      globalCommand: hasUv
        ? `uv tool install ${pinnedSpec}`
        : `python3 -m pip install --user ${pinnedSpec}`,
      scopedCommand: pin
        ? hasUv
          ? `uv venv && uv pip install ${pinnedSpec}`
          : `python3 -m venv && pip install ${pinnedSpec}`
        : null
    }
  }
  if (spec.strategy === 'script' && spec.scriptUrl) {
    const envPrefix = spec.scriptEnv
      ? `${Object.entries(spec.scriptEnv)
          .map(([k, v]) => `${k}=${v}`)
          .join(' ')} `
      : ''
    return {
      globalCommand: `curl -fsSL ${spec.scriptUrl} | ${envPrefix}bash`,
      scopedCommand: null
    }
  }
  return { globalCommand: '', scopedCommand: null }
}

export async function inspectHarnessInstall(
  harness: HarnessDefinition,
  context: { repoId?: string; workspaceId?: string },
  options?: HarnessInstallOptions
): Promise<HarnessInstallStatus> {
  const homeDir = options?.homeDir ?? os.homedir()
  const searchDirs = buildSearchPathDirs(homeDir, options?.pathEnv)
  const hasUv = Boolean(await findBinInDirs(['uv'], searchDirs))
  const { globalCommand, scopedCommand } = describeInstallCommands(harness, hasUv)

  const wsBin =
    context.workspaceId && harness.install.supportsScopedInstall
      ? await findBinInDirs(
          harness.install.bins,
          scopedBinDirsForToolDir(
            scopedToolDir('workspace', context.workspaceId, harness.id, homeDir)
          )
        )
      : null

  const repoBin =
    context.repoId && harness.install.supportsScopedInstall
      ? await findBinInDirs(
          harness.install.bins,
          scopedBinDirsForToolDir(scopedToolDir('repo', context.repoId, harness.id, homeDir))
        )
      : null

  const globalBin = await findBinInDirs(harness.install.bins, searchDirs)

  const resolvedScope: RouteScope | null = wsBin
    ? 'workspace'
    : repoBin
      ? 'repo'
      : globalBin
        ? 'global'
        : null
  const binaryPath = wsBin ?? repoBin ?? globalBin ?? null

  return {
    harnessId: harness.id,
    installed: Boolean(binaryPath),
    resolvedScope,
    binaryPath,
    globalInstalled: Boolean(globalBin),
    repoInstalled: Boolean(repoBin),
    workspaceInstalled: Boolean(wsBin),
    supportsScopedInstall: harness.install.supportsScopedInstall && Boolean(harness.install.pinnedVersion),
    pinnedVersion: harness.install.pinnedVersion ?? null,
    globalCommand,
    scopedCommand
  }
}

export async function inspectAllHarnessInstalls(
  context: { repoId?: string; workspaceId?: string },
  options?: HarnessInstallOptions,
  harnesses: readonly HarnessDefinition[] = BUILT_IN_HARNESSES
): Promise<Record<string, HarnessInstallStatus>> {
  const list = await Promise.all(
    harnesses.map((h) => inspectHarnessInstall(h, context, options))
  )
  const out: Record<string, HarnessInstallStatus> = {}
  for (const item of list) {
    out[item.harnessId] = item
  }
  return out
}

/**
 * Returns existing scoped bin directories (`Worktree` before `Repo`) for a harness so
 * `agent.launch.before` can prepend them to `env.PATH`.
 */
export async function resolveScopedBinDirsForLaunch(
  harnessId: string,
  context: { workspaceId?: string | null; repoId?: string | null },
  homeDir: string = os.homedir()
): Promise<string[]> {
  const def = findHarnessDefinition(harnessId)
  if (!def || !def.install.supportsScopedInstall) return []

  const dirs: string[] = []
  if (context.workspaceId) {
    const wsDirs = scopedBinDirsForToolDir(
      scopedToolDir('workspace', context.workspaceId, def.id, homeDir)
    )
    const found = await findBinInDirs(def.install.bins, wsDirs)
    if (found) dirs.push(path.dirname(found))
  }
  if (context.repoId) {
    const repoDirs = scopedBinDirsForToolDir(
      scopedToolDir('repo', context.repoId, def.id, homeDir)
    )
    const found = await findBinInDirs(def.install.bins, repoDirs)
    if (found) dirs.push(path.dirname(found))
  }
  return dirs
}

/**
 * Installs a strictly version-pinned npm or Python harness package into an isolated Repo or Worktree
 * tool directory (~/.orca-switchboard/tools/{repos,workspaces}/<scopeId>/<harnessId>).
 * Never runs remote `curl | bash` scripts or global package manager mutations.
 */
export async function installScopedHarnessCli(
  harnessId: string,
  scope: 'repo' | 'workspace',
  scopeId: string,
  options: HarnessInstallOptions & { version?: string; confirmed: boolean }
): Promise<{ effectiveScope: 'repo' | 'workspace'; command: string; message: string }> {
  if (!options.confirmed) {
    throw new Error('Explicit user confirmation is required before installing a scoped harness.')
  }
  const def = findHarnessDefinition(harnessId)
  if (!def) {
    throw new Error(`Unknown harness '${harnessId}'`)
  }
  const spec = def.install
  if (!spec.supportsScopedInstall || spec.strategy === 'script' || !spec.packageName) {
    throw new Error(
      `${def.name} cannot be installed inside a scoped plugin directory. Run its official install command in your terminal.`
    )
  }

  const version = validatePinnedVersion(options.version ?? spec.pinnedVersion)
  const homeDir = options.homeDir ?? os.homedir()
  const runCmd = options.runCommandImpl ?? defaultRunCommand
  const searchDirs = buildSearchPathDirs(homeDir, options.pathEnv)
  const sep = process.platform === 'win32' ? ';' : ':'
  const env: Record<string, string | undefined> = {
    ...process.env,
    HOME: homeDir,
    PATH: searchDirs.join(sep)
  }

  const dir = scopedToolDir(scope, scopeId, def.id, homeDir)
  let dirExistedBefore = false
  try {
    await fs.access(dir)
    dirExistedBefore = true
  } catch {
    dirExistedBefore = false
  }
  const hadValidBinBefore = dirExistedBefore
    ? Boolean(await findBinInDirs(spec.bins, scopedBinDirsForToolDir(dir)))
    : false
  const scopeLabel = scope === 'repo' ? 'repository' : 'worktree'

  try {
    await fs.mkdir(dir, { recursive: true })

    if (spec.strategy === 'npm') {
      const npmBin = (await findBinInDirs(['npm'], searchDirs)) ?? 'npm'
      const pinnedSpec = `${spec.packageName}@${version}`
      const args = ['install', '--no-audit', '--no-fund', '--prefix', dir, pinnedSpec]
      await runCmd(npmBin, args, { env, timeoutMs: options.timeoutMs })
      return {
        effectiveScope: scope,
        command: `npm ${args.join(' ')}`,
        message: `Installed ${def.name} (${pinnedSpec}) for ${scopeLabel}.`
      }
    }

    // Python (uv or stdlib venv + pip)
    const uvBin = await findBinInDirs(['uv'], searchDirs)
    const pyBin = (await findBinInDirs(['python3', 'python'], searchDirs)) ?? 'python3'
    const pinnedSpec = `${spec.packageName}==${version}`
    const venvDir = path.join(dir, '.venv')
    const venvPython =
      process.platform === 'win32'
        ? path.join(venvDir, 'Scripts', 'python.exe')
        : path.join(venvDir, 'bin', 'python')
    const venvPip =
      process.platform === 'win32'
        ? path.join(venvDir, 'Scripts', 'pip.exe')
        : path.join(venvDir, 'bin', 'pip')

    if (uvBin) {
      await runCmd(uvBin, ['venv', venvDir], { env, timeoutMs: options.timeoutMs })
      await runCmd(uvBin, ['pip', 'install', '--python', venvPython, pinnedSpec], {
        env,
        timeoutMs: options.timeoutMs
      })
      return {
        effectiveScope: scope,
        command: `uv venv ${venvDir} && uv pip install --python ${venvPython} ${pinnedSpec}`,
        message: `Installed ${def.name} (${pinnedSpec}) for ${scopeLabel} via uv.`
      }
    }

    await runCmd(pyBin, ['-m', 'venv', venvDir], { env, timeoutMs: options.timeoutMs })
    await runCmd(venvPip, ['install', pinnedSpec], { env, timeoutMs: options.timeoutMs })
    return {
      effectiveScope: scope,
      command: `python3 -m venv ${venvDir} && ${venvPip} install ${pinnedSpec}`,
      message: `Installed ${def.name} (${pinnedSpec}) for ${scopeLabel} via venv.`
    }
  } catch (err) {
    if (!dirExistedBefore || !hadValidBinBefore) {
      await fs.rm(dir, { recursive: true, force: true }).catch(() => {})
    }
    throw err
  }
}

/**
 * Removes a repo- or worktree-scoped harness install from ~/.orca-switchboard/tools/.
 * Never modifies global system or user-wide packages.
 */
export async function uninstallScopedHarnessCli(
  harnessId: string,
  scope: 'repo' | 'workspace',
  scopeId: string,
  homeDir: string = os.homedir()
): Promise<{ effectiveScope: 'repo' | 'workspace'; command: string; message: string }> {
  const def = findHarnessDefinition(harnessId)
  if (!def) {
    throw new Error(`Unknown harness '${harnessId}'`)
  }
  const dir = scopedToolDir(scope, scopeId, def.id, homeDir)
  await fs.rm(dir, { recursive: true, force: true })
  return {
    effectiveScope: scope,
    command: `rm -rf ${dir}`,
    message: `Uninstalled ${def.name} from ${scope === 'repo' ? 'repository' : 'worktree'}.`
  }
}

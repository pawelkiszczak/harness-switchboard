// Worker-side coding agent harness detection & scoped installation (Global / Repo / Worktree).
// Scoped installs live under ~/.orca-switchboard/tools/ so they never dirty Git worktrees.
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
  if (!cleaned) return 'default'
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

async function findAllBinsInDirs(bins: readonly string[], dirs: readonly string[]): Promise<string[]> {
  const exts = process.platform === 'win32' ? ['.cmd', '.exe', '.bat', ''] : ['']
  const found: string[] = []
  const seen = new Set<string>()
  for (const dir of dirs) {
    for (const bin of bins) {
      for (const ext of exts) {
        const candidate = path.join(dir, `${bin}${ext}`)
        const resolved = path.resolve(candidate)
        if (!seen.has(resolved) && (await isExecutableFile(candidate))) {
          seen.add(resolved)
          found.push(resolved)
        }
      }
    }
  }
  return found
}

export function describeInstallCommands(
  harness: HarnessDefinition,
  hasUv: boolean
): { globalCommand: string; scopedCommand: string | null } {
  const spec = harness.install
  if (spec.strategy === 'npm' && spec.packageName) {
    return {
      globalCommand: `npm install -g ${spec.packageName}`,
      scopedCommand: `npm install --prefix ~/.orca-switchboard/tools/<scope>/${harness.id} ${spec.packageName}`
    }
  }
  if (spec.strategy === 'python' && spec.packageName) {
    return {
      globalCommand: hasUv
        ? `uv tool install ${spec.packageName}`
        : `python3 -m pip install --user ${spec.packageName}`,
      scopedCommand: hasUv
        ? `uv venv && uv pip install ${spec.packageName}`
        : `python3 -m venv && pip install ${spec.packageName}`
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
    supportsScopedInstall: harness.install.supportsScopedInstall,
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

export async function installHarnessCli(
  harnessId: string,
  scope: RouteScope,
  context: { repoId?: string; workspaceId?: string },
  options?: HarnessInstallOptions
): Promise<{ effectiveScope: RouteScope; command: string; message: string }> {
  const def = findHarnessDefinition(harnessId)
  if (!def) {
    throw new Error(`Unknown harness '${harnessId}'`)
  }

  const homeDir = options?.homeDir ?? os.homedir()
  const runCmd = options?.runCommandImpl ?? defaultRunCommand
  const searchDirs = buildSearchPathDirs(homeDir, options?.pathEnv)
  const sep = process.platform === 'win32' ? ';' : ':'
  const env: Record<string, string | undefined> = {
    ...process.env,
    HOME: homeDir,
    PATH: searchDirs.join(sep)
  }

  const effectiveScope: RouteScope =
    !def.install.supportsScopedInstall
      ? 'global'
      : scope === 'workspace' && context.workspaceId
        ? 'workspace'
        : scope === 'repo' && context.repoId
          ? 'repo'
          : 'global'

  const spec = def.install

  if (spec.strategy === 'npm' && spec.packageName) {
    const npmBin = (await findBinInDirs(['npm'], searchDirs)) ?? 'npm'
    if (effectiveScope === 'global') {
      const args = ['install', '-g', spec.packageName]
      await runCmd(npmBin, args, { env, timeoutMs: options?.timeoutMs })
      return {
        effectiveScope,
        command: `npm ${args.join(' ')}`,
        message: `Installed ${def.name} globally via npm.`
      }
    }
    const scopeId = effectiveScope === 'workspace' ? context.workspaceId! : context.repoId!
    const dir = scopedToolDir(effectiveScope, scopeId, def.id, homeDir)
    await fs.mkdir(dir, { recursive: true })
    const args = ['install', '--prefix', dir, spec.packageName]
    await runCmd(npmBin, args, { env, timeoutMs: options?.timeoutMs })
    return {
      effectiveScope,
      command: `npm ${args.join(' ')}`,
      message: `Installed ${def.name} for ${effectiveScope === 'repo' ? 'repository' : 'worktree'}.`
    }
  }

  if (spec.strategy === 'python' && spec.packageName) {
    const uvBin = await findBinInDirs(['uv'], searchDirs)
    const pyBin = (await findBinInDirs(['python3', 'python'], searchDirs)) ?? 'python3'

    if (effectiveScope === 'global') {
      if (uvBin) {
        const args = ['tool', 'install', spec.packageName]
        await runCmd(uvBin, args, { env, timeoutMs: options?.timeoutMs })
        return {
          effectiveScope,
          command: `uv ${args.join(' ')}`,
          message: `Installed ${def.name} globally via uv tool.`
        }
      }
      const args = ['-m', 'pip', 'install', '--user', spec.packageName]
      await runCmd(pyBin, args, { env, timeoutMs: options?.timeoutMs })
      return {
        effectiveScope,
        command: `python3 ${args.join(' ')}`,
        message: `Installed ${def.name} globally via pip.`
      }
    }

    const scopeId = effectiveScope === 'workspace' ? context.workspaceId! : context.repoId!
    const dir = scopedToolDir(effectiveScope, scopeId, def.id, homeDir)
    const venvDir = path.join(dir, '.venv')
    const venvPython =
      process.platform === 'win32'
        ? path.join(venvDir, 'Scripts', 'python.exe')
        : path.join(venvDir, 'bin', 'python')
    const venvPip =
      process.platform === 'win32'
        ? path.join(venvDir, 'Scripts', 'pip.exe')
        : path.join(venvDir, 'bin', 'pip')

    await fs.mkdir(dir, { recursive: true })
    if (uvBin) {
      await runCmd(uvBin, ['venv', venvDir], { env, timeoutMs: options?.timeoutMs })
      await runCmd(uvBin, ['pip', 'install', '--python', venvPython, spec.packageName], {
        env,
        timeoutMs: options?.timeoutMs
      })
      return {
        effectiveScope,
        command: `uv venv ${venvDir} && uv pip install --python ${venvPython} ${spec.packageName}`,
        message: `Installed ${def.name} for ${effectiveScope === 'repo' ? 'repository' : 'worktree'} via uv.`
      }
    }

    await runCmd(pyBin, ['-m', 'venv', venvDir], { env, timeoutMs: options?.timeoutMs })
    await runCmd(venvPip, ['install', spec.packageName], { env, timeoutMs: options?.timeoutMs })
    return {
      effectiveScope,
      command: `python3 -m venv ${venvDir} && ${venvPip} install ${spec.packageName}`,
      message: `Installed ${def.name} for ${effectiveScope === 'repo' ? 'repository' : 'worktree'} via venv.`
    }
  }

  if (spec.strategy === 'script' && spec.scriptUrl) {
    if (process.platform === 'win32') {
      throw new Error(
        `${def.name}'s official installer script requires macOS, Linux, or WSL2. Install it manually on Windows.`
      )
    }
    const scriptEnv = { ...env, ...(spec.scriptEnv ?? {}) }
    const shellCmd = `set -o pipefail; curl -fsSL '${spec.scriptUrl}' | bash`
    await runCmd('/bin/bash', ['-c', shellCmd], { env: scriptEnv, timeoutMs: options?.timeoutMs })
    return {
      effectiveScope: 'global',
      command: `curl -fsSL '${spec.scriptUrl}' | bash`,
      message: `Installed ${def.name} globally via official installer.`
    }
  }

  throw new Error(`No install recipe configured for ${def.name}.`)
}

export async function uninstallHarnessCli(
  harnessId: string,
  scope: RouteScope,
  context: { repoId?: string; workspaceId?: string },
  options?: HarnessInstallOptions
): Promise<{ effectiveScope: RouteScope; command: string; message: string }> {
  const def = findHarnessDefinition(harnessId)
  if (!def) {
    throw new Error(`Unknown harness '${harnessId}'`)
  }

  const homeDir = options?.homeDir ?? os.homedir()

  if (scope === 'repo' || scope === 'workspace') {
    const scopeId = scope === 'repo' ? context.repoId : context.workspaceId
    if (!scopeId) {
      throw new Error(`No active ${scope} selected to uninstall from.`)
    }
    const dir = scopedToolDir(scope, scopeId, def.id, homeDir)
    await fs.rm(dir, { recursive: true, force: true })
    return {
      effectiveScope: scope,
      command: `rm -rf ${dir}`,
      message: `Uninstalled ${def.name} from ${scope === 'repo' ? 'repository' : 'worktree'}.`
    }
  }

  // Global uninstall
  const runCmd = options?.runCommandImpl ?? defaultRunCommand
  const searchDirs = buildSearchPathDirs(homeDir, options?.pathEnv)
  const sep = process.platform === 'win32' ? ';' : ':'
  const env: Record<string, string | undefined> = {
    ...process.env,
    HOME: homeDir,
    PATH: searchDirs.join(sep)
  }
  const spec = def.install

  if (spec.strategy === 'npm' && spec.packageName) {
    const npmBin = (await findBinInDirs(['npm'], searchDirs)) ?? 'npm'
    const args = ['uninstall', '-g', spec.packageName]
    await runCmd(npmBin, args, { env, timeoutMs: options?.timeoutMs })
    return {
      effectiveScope: 'global',
      command: `npm ${args.join(' ')}`,
      message: `Uninstalled ${def.name} globally via npm.`
    }
  }

  if (spec.strategy === 'python' && spec.packageName) {
    const uvBin = await findBinInDirs(['uv'], searchDirs)
    const pyBin = (await findBinInDirs(['python3', 'python'], searchDirs)) ?? 'python3'
    if (uvBin) {
      try {
        const args = ['tool', 'uninstall', spec.packageName]
        await runCmd(uvBin, args, { env, timeoutMs: options?.timeoutMs })
        return {
          effectiveScope: 'global',
          command: `uv ${args.join(' ')}`,
          message: `Uninstalled ${def.name} globally via uv tool.`
        }
      } catch {
        // Fall through to pip uninstall if package was installed outside uv tools.
      }
    }
    const args = ['-m', 'pip', 'uninstall', '-y', spec.packageName]
    await runCmd(pyBin, args, { env, timeoutMs: options?.timeoutMs })
    return {
      effectiveScope: 'global',
      command: `python3 ${args.join(' ')}`,
      message: `Uninstalled ${def.name} globally via pip.`
    }
  }

  // Script-installed CLIs: unlink all matching binaries inside the user's home directory.
  const allBins = await findAllBinsInDirs(spec.bins, searchDirs)
  if (allBins.length === 0) {
    return {
      effectiveScope: 'global',
      command: '',
      message: `${def.name} is not installed globally.`
    }
  }
  const normalizedHome = path.resolve(homeDir)
  const removable = allBins.filter((b) => b.startsWith(`${normalizedHome}${path.sep}`))
  const external = allBins.filter((b) => !b.startsWith(`${normalizedHome}${path.sep}`))
  if (removable.length === 0) {
    throw new Error(
      `${def.name} is managed outside your home folder (${external.join(', ')}). Uninstall it with your system package manager (e.g. brew).`
    )
  }
  for (const binPath of removable) {
    await fs.unlink(binPath)
  }
  const suffix =
    external.length > 0
      ? ` (external copy remains at ${external.join(', ')} — uninstall via your package manager)`
      : ''
  return {
    effectiveScope: 'global',
    command: `rm ${removable.join(' ')}`,
    message: `Removed global ${def.name} binary (${removable.join(', ')})${suffix}.`
  }
}

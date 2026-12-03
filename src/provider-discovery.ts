// Local provider configuration & credential discovery (worker-only).
// Reads local provider config files (such as ~/.omlx/settings.json) without exposing
// secrets back to the panel UI or storing them in plugin storage.
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import type { DiscoveredModel, EngineConfig } from './types'

export interface ResolvedProviderAuth {
  apiKey?: string
  authSource?: 'configured' | 'local-config'
  modelDirs?: string[]
  discoveredPort?: number
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function expandHome(rawPath: string, homeDir: string): string {
  if (rawPath === '~') return homeDir
  if (rawPath.startsWith('~/')) return path.join(homeDir, rawPath.slice(2))
  return rawPath
}

function extractOmlxApiKey(json: Record<string, unknown>): string | undefined {
  const auth = asRecord(json.auth)
  if (auth) {
    if (typeof auth.api_key === 'string' && auth.api_key.trim()) {
      return auth.api_key.trim()
    }
    if (Array.isArray(auth.api_keys)) {
      for (const entry of auth.api_keys) {
        if (typeof entry === 'string' && entry.trim()) return entry.trim()
        const rec = asRecord(entry)
        if (rec && typeof rec.key === 'string' && rec.key.trim()) return rec.key.trim()
      }
    }
  }
  if (typeof json.api_key === 'string' && json.api_key.trim()) {
    return json.api_key.trim()
  }
  const server = asRecord(json.server)
  if (server && typeof server.api_key === 'string' && server.api_key.trim()) {
    return server.api_key.trim()
  }
  return undefined
}

function extractOmlxModelDirs(json: Record<string, unknown>, homeDir: string): string[] {
  const dirs = new Set<string>()
  const addDir = (raw: unknown) => {
    if (typeof raw === 'string' && raw.trim()) {
      dirs.add(expandHome(raw.trim(), homeDir))
    }
  }
  const model = asRecord(json.model)
  if (model) {
    addDir(model.model_dir)
    if (Array.isArray(model.model_dirs)) {
      for (const d of model.model_dirs) addDir(d)
    }
  }
  addDir(json.model_dir)
  if (Array.isArray(json.model_dirs)) {
    for (const d of json.model_dirs) addDir(d)
  }
  dirs.add(path.join(homeDir, '.omlx', 'models'))
  return Array.from(dirs)
}

async function readOmlxSettings(homeDir: string): Promise<{
  apiKey?: string
  modelDirs: string[]
  port?: number
}> {
  const settingsPaths = [
    path.join(homeDir, '.omlx', 'settings.json'),
    path.join(homeDir, 'Library', 'Application Support', 'oMLX', 'settings.json')
  ]

  for (const filePath of settingsPaths) {
    try {
      const raw = await fs.readFile(filePath, 'utf8')
      const parsed = asRecord(JSON.parse(raw))
      if (!parsed) continue
      const server = asRecord(parsed.server)
      const port =
        server && typeof server.port === 'number'
          ? server.port
          : typeof parsed.port === 'number'
            ? parsed.port
            : undefined
      return {
        apiKey: extractOmlxApiKey(parsed) ?? process.env.OMLX_API_KEY?.trim() ?? undefined,
        modelDirs: extractOmlxModelDirs(parsed, homeDir),
        port
      }
    } catch {
      // Try next location.
    }
  }

  return {
    apiKey: process.env.OMLX_API_KEY?.trim() || undefined,
    modelDirs: [path.join(homeDir, '.omlx', 'models')]
  }
}

export async function resolveProviderAuth(
  engine: EngineConfig,
  homeDir: string = os.homedir()
): Promise<ResolvedProviderAuth> {
  // Explicit API key configured by the user in the plugin UI always takes precedence.
  if (engine.apiKey && engine.apiKey.trim()) {
    if (engine.kind === 'omlx') {
      const local = await readOmlxSettings(homeDir)
      return {
        apiKey: engine.apiKey.trim(),
        authSource: 'configured',
        modelDirs: local.modelDirs,
        discoveredPort: local.port
      }
    }
    return {
      apiKey: engine.apiKey.trim(),
      authSource: 'configured'
    }
  }

  switch (engine.kind) {
    case 'omlx': {
      const local = await readOmlxSettings(homeDir)
      return {
        ...(local.apiKey ? { apiKey: local.apiKey, authSource: 'local-config' as const } : {}),
        modelDirs: local.modelDirs,
        discoveredPort: local.port
      }
    }
    case 'vllm': {
      const envKey = process.env.VLLM_API_KEY?.trim()
      return envKey ? { apiKey: envKey, authSource: 'local-config' } : {}
    }
    case 'llamacpp': {
      const envKey = process.env.LLAMA_API_KEY?.trim()
      return envKey ? { apiKey: envKey, authSource: 'local-config' } : {}
    }
    default:
      return {}
  }
}

async function hasModelConfig(dirPath: string): Promise<boolean> {
  try {
    await fs.access(path.join(dirPath, 'config.json'))
    return true
  } catch {
    return false
  }
}

/**
 * Fallback disk discovery for local MLX / oMLX model directories when the server is stopped
 * or returns an empty list. Supports both flat `<model-dir>/<name>` and `<model-dir>/<org>/<name>`.
 */
export async function discoverDiskModels(
  modelDirs: readonly string[],
  ownerTag: string
): Promise<DiscoveredModel[]> {
  const seen = new Set<string>()
  const found: DiscoveredModel[] = []

  for (const rootDir of modelDirs) {
    let entries: Array<{ name: string; isDirectory(): boolean; isFile(): boolean }>
    try {
      entries = await fs.readdir(rootDir, { withFileTypes: true })
    } catch {
      continue
    }

    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue
      const fullPath = path.join(rootDir, entry.name)
      if (await hasModelConfig(fullPath)) {
        if (!seen.has(entry.name)) {
          seen.add(entry.name)
          found.push({
            id: entry.name,
            label: `${entry.name} (on disk)`,
            ownedBy: ownerTag,
            source: 'disk'
          })
        }
        continue
      }

      // Check 2-level org/repo layout (e.g. mlx-community/Qwen3-Coder-30B)
      try {
        const subEntries = await fs.readdir(fullPath, { withFileTypes: true })
        for (const sub of subEntries) {
          if (!sub.isDirectory() || sub.name.startsWith('.')) continue
          const subPath = path.join(fullPath, sub.name)
          if (await hasModelConfig(subPath)) {
            const id = `${entry.name}/${sub.name}`
            if (!seen.has(id)) {
              seen.add(id)
              found.push({
                id,
                label: `${id} (on disk)`,
                ownedBy: ownerTag,
                source: 'disk'
              })
            }
          }
        }
      } catch {
        // Ignore unreadable subdirectory.
      }
    }
  }

  return found.sort((a, b) => a.id.localeCompare(b.id))
}

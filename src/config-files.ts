// Safe hidden config-file sync & backup/restore for each harness.
// Always creates a `<file>.local-models.bak` backup before the first managed edit.
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import {
  anthropicBaseUrl,
  BUILT_IN_HARNESSES,
  findHarnessDefinition,
  openAiBaseUrl,
  type ConfigFileStatus,
  type EngineConfig,
  type HarnessDefinition,
  type HarnessRoute
} from './types'

const BACKUP_SUFFIX = '.switchboard.bak'
const TOML_BEGIN = '# BEGIN switchboard (managed by Orca Switchboard plugin)'
const TOML_END = '# END switchboard'
const YAML_BEGIN = '# BEGIN switchboard (managed by Orca Switchboard plugin)'
const YAML_END = '# END switchboard'

export interface SyncMetadata {
  lastSyncedAt: number
  lastSyncedModel: string
  lastSyncedEngine: string
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath)
    return true
  } catch {
    return false
  }
}

export function resolveConfigPath(harnessId: string, homeDir: string = os.homedir()): string {
  switch (harnessId) {
    case 'claude':
      return path.join(homeDir, '.claude', 'settings.json')
    case 'codex':
      return path.join(homeDir, '.codex', 'config.toml')
    case 'opencode':
      return path.join(homeDir, '.config', 'opencode', 'opencode.json')
    case 'gemini':
      return path.join(homeDir, '.gemini', 'settings.json')
    case 'pi':
      return path.join(homeDir, '.pi', 'agent', 'models.json')
    case 'omp':
      return path.join(homeDir, '.omp', 'agent', 'models.json')
    case 'cline':
      return path.join(homeDir, '.cline', 'data', 'globalState.json')
    case 'aider':
      return path.join(homeDir, '.aider.conf.yml')
    case 'goose':
      return path.join(homeDir, '.config', 'goose', 'config.yaml')
    case 'qwen':
      return path.join(homeDir, '.qwen', 'settings.json')
    case 'cursor':
      return path.join(homeDir, '.cursor', 'cli-config.json')
    case 'amp':
      return path.join(homeDir, '.config', 'amp', 'settings.json')
    case 'droid':
      return path.join(homeDir, '.factory', 'settings.json')
    case 'kilo':
      return path.join(homeDir, '.kilocode', 'cli', 'config.json')
    case 'kimi':
      return path.join(homeDir, '.kimi', 'config.toml')
    case 'hermes':
      return path.join(homeDir, '.hermes', 'config.json')
    default:
      return path.join(homeDir, `.${harnessId}`, 'settings.json')
  }
}

export function backupPathFor(configPath: string): string {
  return `${configPath}${BACKUP_SUFFIX}`
}

async function ensureBackup(configPath: string): Promise<void> {
  const bak = backupPathFor(configPath)
  if ((await fileExists(configPath)) && !(await fileExists(bak))) {
    await fs.copyFile(configPath, bak)
  }
}

async function atomicWrite(filePath: string, content: string): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true })
  const tmpPath = `${filePath}.switchboard.tmp.${Date.now()}`
  await fs.writeFile(tmpPath, content, 'utf8')
  await fs.rename(tmpPath, filePath)
}

async function readJsonObject(filePath: string): Promise<Record<string, unknown>> {
  if (!(await fileExists(filePath))) return {}
  const raw = await fs.readFile(filePath, 'utf8')
  if (!raw.trim()) return {}
  const parsed = JSON.parse(raw) as unknown
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Expected a JSON object in ${filePath}`)
  }
  return parsed as Record<string, unknown>
}

function asObject(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? { ...(value as Record<string, unknown>) }
    : {}
}

function stripManagedBlock(text: string, beginMarker: string, endMarker: string): string {
  const escapedBegin = beginMarker.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const escapedEnd = endMarker.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const re = new RegExp(`\\n?${escapedBegin}[\\s\\S]*?${escapedEnd}\\n?`, 'g')
  return text.replace(re, '\n').replace(/^\n+/, '')
}

function upsertTopLevelTomlKey(text: string, key: string, valueLiteral: string): string {
  const lines = text.split('\n')
  const firstTableIdx = lines.findIndex((line) => /^\s*\[/.test(line))
  const searchEnd = firstTableIdx === -1 ? lines.length : firstTableIdx
  const keyRe = new RegExp(`^\\s*${key}\\s*=`)

  for (let i = 0; i < searchEnd; i++) {
    if (keyRe.test(lines[i])) {
      lines[i] = `${key} = ${valueLiteral}`
      return lines.join('\n')
    }
  }

  const insertAt = firstTableIdx === -1 ? 0 : firstTableIdx
  lines.splice(insertAt, 0, `${key} = ${valueLiteral}`)
  return lines.join('\n')
}

function escapeTomlString(value: string): string {
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
}

export async function inspectConfigFiles(
  syncMeta: Record<string, SyncMetadata>,
  homeDir: string = os.homedir(),
  harnesses: readonly HarnessDefinition[] = BUILT_IN_HARNESSES
): Promise<ConfigFileStatus[]> {
  return Promise.all(
    harnesses.map(async (harness) => {
      const filePath = resolveConfigPath(harness.id, homeDir)
      const [exists, hasBackup] = await Promise.all([
        fileExists(filePath),
        fileExists(backupPathFor(filePath))
      ])
      const meta = syncMeta[harness.id]
      return {
        harnessId: harness.id,
        harnessName: harness.name,
        path: filePath,
        exists,
        hasBackup,
        lastSyncedAt: meta?.lastSyncedAt ?? null,
        lastSyncedModel: meta?.lastSyncedModel ?? null,
        lastSyncedEngine: meta?.lastSyncedEngine ?? null,
        format: harness.configFormat
      }
    })
  )
}

export async function syncHarnessConfigFile(
  harnessId: string,
  engine: EngineConfig,
  route: HarnessRoute,
  homeDir: string = os.homedir()
): Promise<{ path: string; metadata: SyncMetadata }> {
  const def = findHarnessDefinition(harnessId)
  const canonicalId = def ? def.id : harnessId
  const configPath = resolveConfigPath(canonicalId, homeDir)
  const v1Url = openAiBaseUrl(engine.baseUrl)
  const anthUrl = anthropicBaseUrl(engine.baseUrl)
  const token = engine.apiKey || engine.kind || 'local'
  const providerId = `local-${engine.id.replace(/[^a-zA-Z0-9_-]/g, '-')}`

  await ensureBackup(configPath)

  switch (canonicalId) {
    case 'claude': {
      const json = await readJsonObject(configPath)
      const env = asObject(json.env)
      env.ANTHROPIC_BASE_URL = anthUrl
      env.ANTHROPIC_AUTH_TOKEN = token
      env.ANTHROPIC_MODEL = route.modelId
      env.ANTHROPIC_DEFAULT_SONNET_MODEL = route.modelId
      env.ANTHROPIC_DEFAULT_OPUS_MODEL = route.modelId
      env.ANTHROPIC_DEFAULT_HAIKU_MODEL = route.modelId
      env.CLAUDE_CODE_MAX_CONTEXT_TOKENS = String(route.contextLength)
      env.CLAUDE_CODE_ATTRIBUTION_HEADER = '0'
      json.env = env
      json.model = route.modelId
      await atomicWrite(configPath, `${JSON.stringify(json, null, 2)}\n`)
      break
    }

    case 'opencode': {
      const json = await readJsonObject(configPath)
      const provider = asObject(json.provider)
      const existingProvider = asObject(provider[providerId])
      const existingModels = asObject(existingProvider.models)
      existingModels[route.modelId] = {
        name: route.modelId,
        limit: {
          context: route.contextLength,
          output: Math.min(16384, Math.floor(route.contextLength / 2))
        }
      }
      provider[providerId] = {
        ...existingProvider,
        npm: '@ai-sdk/openai-compatible',
        name: `${engine.name} (Local)`,
        options: {
          ...asObject(existingProvider.options),
          baseURL: v1Url,
          apiKey: token
        },
        models: existingModels
      }
      if (!json.$schema) {
        json.$schema = 'https://opencode.ai/config.json'
      }
      json.provider = provider
      json.model = `${providerId}/${route.modelId}`
      await atomicWrite(configPath, `${JSON.stringify(json, null, 2)}\n`)
      break
    }

    case 'pi':
    case 'omp': {
      const json = await readJsonObject(configPath)
      const providers = asObject(json.providers)
      providers[providerId] = {
        baseUrl: v1Url,
        apiKey: token,
        api: 'openai-completions',
        models: [
          {
            id: route.modelId,
            name: route.modelId,
            contextWindow: route.contextLength,
            maxTokens: Math.min(16384, Math.floor(route.contextLength / 2)),
            reasoning: false,
            input: ['text']
          }
        ]
      }
      json.providers = providers
      await atomicWrite(configPath, `${JSON.stringify(json, null, 2)}\n`)
      break
    }

    case 'codex':
    case 'kimi': {
      const existing = (await fileExists(configPath)) ? await fs.readFile(configPath, 'utf8') : ''
      const cleaned = stripManagedBlock(existing, TOML_BEGIN, TOML_END)
      const providerKey = `local_${engine.id.replace(/[^a-zA-Z0-9_]/g, '_')}`
      let updated = upsertTopLevelTomlKey(cleaned, 'model_provider', escapeTomlString(providerKey))
      updated = upsertTopLevelTomlKey(updated, 'model', escapeTomlString(route.modelId))
      const block = [
        TOML_BEGIN,
        `[model_providers.${providerKey}]`,
        `name = ${escapeTomlString(`${engine.name} (Local)`)}`,
        `base_url = ${escapeTomlString(v1Url)}`,
        `env_key = "OPENAI_API_KEY"`,
        `wire_api = "chat"`,
        TOML_END
      ].join('\n')
      const finalToml = `${updated.trimEnd()}\n\n${block}\n`
      await atomicWrite(configPath, finalToml)
      break
    }

    case 'cline': {
      const json = await readJsonObject(configPath)
      json.apiProvider = 'openai'
      json.openAiBaseUrl = v1Url
      json.openAiApiKey = token
      json.openAiModelId = route.modelId
      json.openAiModelInfo = {
        ...asObject(json.openAiModelInfo),
        contextWindow: route.contextLength,
        maxTokens: Math.min(16384, Math.floor(route.contextLength / 2)),
        supportsPromptCache: true
      }
      await atomicWrite(configPath, `${JSON.stringify(json, null, 2)}\n`)
      break
    }

    case 'qwen': {
      const json = await readJsonObject(configPath)
      const security = asObject(json.security)
      security.auth = {
        ...asObject(security.auth),
        selectedType: 'openai',
        apiKey: token,
        baseUrl: v1Url
      }
      json.security = security
      json.model = {
        ...asObject(json.model),
        name: route.modelId
      }
      await atomicWrite(configPath, `${JSON.stringify(json, null, 2)}\n`)
      break
    }

    case 'gemini': {
      const json = await readJsonObject(configPath)
      const model = asObject(json.model)
      model.name = route.modelId
      json.model = model
      json.localInference = {
        engineId: engine.id,
        engineName: engine.name,
        baseUrl: v1Url,
        modelId: route.modelId,
        contextLength: route.contextLength
      }
      await atomicWrite(configPath, `${JSON.stringify(json, null, 2)}\n`)
      break
    }

    case 'aider': {
      const existing = (await fileExists(configPath)) ? await fs.readFile(configPath, 'utf8') : ''
      const cleaned = stripManagedBlock(existing, YAML_BEGIN, YAML_END)
      const modelLine =
        engine.kind === 'ollama' ? `ollama_chat/${route.modelId}` : `openai/${route.modelId}`
      const block = [
        YAML_BEGIN,
        `model: ${modelLine}`,
        `openai-api-base: ${v1Url}`,
        `openai-api-key: ${token}`,
        YAML_END
      ].join('\n')
      await atomicWrite(configPath, `${cleaned.trimEnd()}\n\n${block}\n`.trimStart())
      break
    }

    case 'goose': {
      const existing = (await fileExists(configPath)) ? await fs.readFile(configPath, 'utf8') : ''
      const cleaned = stripManagedBlock(existing, YAML_BEGIN, YAML_END)
      const block = [
        YAML_BEGIN,
        `GOOSE_PROVIDER: ${engine.kind === 'ollama' ? 'ollama' : 'openai'}`,
        `GOOSE_MODEL: ${route.modelId}`,
        `OPENAI_HOST: ${anthUrl}`,
        YAML_END
      ].join('\n')
      await atomicWrite(configPath, `${cleaned.trimEnd()}\n\n${block}\n`.trimStart())
      break
    }

    default: {
      // Generic JSON settings merge (cursor, amp, droid, kilo, hermes, etc.)
      const json = await readJsonObject(configPath)
      json.model = route.modelId
      json.baseUrl = v1Url
      json.apiKey = token
      json.localInference = {
        engineId: engine.id,
        engineName: engine.name,
        baseUrl: v1Url,
        anthropicBaseUrl: anthUrl,
        modelId: route.modelId,
        contextLength: route.contextLength
      }
      await atomicWrite(configPath, `${JSON.stringify(json, null, 2)}\n`)
      break
    }
  }

  return {
    path: configPath,
    metadata: {
      lastSyncedAt: Date.now(),
      lastSyncedModel: route.modelId,
      lastSyncedEngine: engine.name
    }
  }
}

export async function restoreHarnessConfigFile(
  harnessId: string,
  homeDir: string = os.homedir()
): Promise<{ path: string; action: 'restored' | 'cleared'; message: string }> {
  const def = findHarnessDefinition(harnessId)
  const canonicalId = def ? def.id : harnessId
  const configPath = resolveConfigPath(canonicalId, homeDir)
  const bak = backupPathFor(configPath)

  if (await fileExists(bak)) {
    await fs.copyFile(bak, configPath)
    await fs.unlink(bak)
    return {
      path: configPath,
      action: 'restored',
      message: `Restored ${path.basename(configPath)} from backup.`
    }
  }

  // No backup means the file was created by this plugin or never backed up; clean up managed keys cleanly.
  if (!(await fileExists(configPath))) {
    return {
      path: configPath,
      action: 'cleared',
      message: 'No config file to restore.'
    }
  }

  if (def?.configFormat === 'toml') {
    const raw = await fs.readFile(configPath, 'utf8')
    const cleaned = stripManagedBlock(raw, TOML_BEGIN, TOML_END)
    await atomicWrite(configPath, cleaned)
    return {
      path: configPath,
      action: 'cleared',
      message: 'Removed managed local-models block.'
    }
  }

  if (def?.configFormat === 'yaml') {
    const raw = await fs.readFile(configPath, 'utf8')
    const cleaned = stripManagedBlock(raw, YAML_BEGIN, YAML_END)
    await atomicWrite(configPath, cleaned)
    return {
      path: configPath,
      action: 'cleared',
      message: 'Removed managed local-models block.'
    }
  }

  if (canonicalId === 'claude') {
    const json = await readJsonObject(configPath)
    const env = asObject(json.env)
    for (const k of [
      'ANTHROPIC_BASE_URL',
      'ANTHROPIC_AUTH_TOKEN',
      'ANTHROPIC_MODEL',
      'ANTHROPIC_DEFAULT_SONNET_MODEL',
      'ANTHROPIC_DEFAULT_OPUS_MODEL',
      'ANTHROPIC_DEFAULT_HAIKU_MODEL',
      'CLAUDE_CODE_MAX_CONTEXT_TOKENS',
      'CLAUDE_CODE_ATTRIBUTION_HEADER'
    ]) {
      delete env[k]
    }
    json.env = env
    delete json.model
    await atomicWrite(configPath, `${JSON.stringify(json, null, 2)}\n`)
    return {
      path: configPath,
      action: 'cleared',
      message: 'Cleared local model overrides from Claude settings.'
    }
  }

  return {
    path: configPath,
    action: 'cleared',
    message: 'No backup file found; left existing file untouched.'
  }
}

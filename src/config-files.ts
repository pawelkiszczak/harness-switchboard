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
  type DiscoveredModel,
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
  lastSyncedAt?: number
  lastSyncedModel?: string
  lastSyncedEngine?: string
  catalogSyncedAt?: number
  catalogModelCount?: number
}

export interface CatalogEngineEntry {
  engine: EngineConfig
  models: DiscoveredModel[]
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
    case 'opencode2':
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
    case 'freehand':
      return path.join(homeDir, '.freehand', 'config.json')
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

function stripTopLevelLocalTomlOverrides(text: string): string {
  const lines = text.split('\n')
  const firstTableIdx = lines.findIndex((line) => /^\s*\[/.test(line))
  const searchEnd = firstTableIdx === -1 ? lines.length : firstTableIdx
  const localProviderRe = /^\s*model_provider\s*=\s*(?:"local_[^"]*"|'local_[^']*')\s*(?:#.*)?$/
  const topModelRe = /^\s*model\s*=\s*(?:"(?:[^"\\]|\\.)*"|'[^']*')\s*(?:#.*)?$/

  let matchedLocalProvider = false
  for (let i = 0; i < searchEnd; i++) {
    if (localProviderRe.test(lines[i])) {
      matchedLocalProvider = true
      break
    }
  }
  if (!matchedLocalProvider) return text

  const kept: string[] = []
  for (let i = 0; i < lines.length; i++) {
    if (i < searchEnd && (localProviderRe.test(lines[i]) || topModelRe.test(lines[i]))) {
      continue
    }
    kept.push(lines[i])
  }
  const joined = kept.join('\n').replace(/^\n+/, '')
  return joined ? `${joined.trimEnd()}\n` : ''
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
        ...(typeof meta?.catalogSyncedAt === 'number' ? { catalogSyncedAt: meta.catalogSyncedAt } : {}),
        ...(typeof meta?.catalogModelCount === 'number'
          ? { catalogModelCount: meta.catalogModelCount }
          : {}),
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

    case 'opencode':
    case 'opencode2': {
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
      const existingProvider = asObject(providers[providerId])
      const existingModels = Array.isArray(existingProvider.models)
        ? existingProvider.models.filter(
            (m): m is Record<string, unknown> =>
              Boolean(m) && typeof m === 'object' && !Array.isArray(m)
          )
        : []
      const newEntry = {
        id: route.modelId,
        name: route.modelId,
        contextWindow: route.contextLength,
        maxTokens: Math.min(16384, Math.floor(route.contextLength / 2)),
        reasoning: false,
        input: ['text']
      }
      const nextModels = [
        ...existingModels.filter((m) => m.id !== route.modelId),
        newEntry
      ]
      providers[providerId] = {
        ...existingProvider,
        baseUrl: v1Url,
        apiKey: token,
        api: 'openai-completions',
        models: nextModels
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

    case 'freehand': {
      const json = await readJsonObject(configPath)
      const useAnthropic = engine.apiSupport === 'anthropic'
      json.provider = useAnthropic ? 'anthropic' : 'openai-chat'
      json.model = route.modelId
      json.api_base = useAnthropic ? anthUrl : v1Url
      json.api_key_env = useAnthropic ? 'ANTHROPIC_API_KEY' : 'OPENAI_API_KEY'
      json.auth = engine.apiKey ? 'api_key' : 'none'
      await atomicWrite(configPath, `${JSON.stringify(json, null, 2)}\n`)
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

/**
 * Publishes all discovered local engines & models into multi-provider harness config files
 * (Pi, OMP, OpenCode / OpenCode 2, Codex, Hermes) WITHOUT overwriting the user's default cloud model.
 * Makes local models immediately selectable inside Orca Bots and Native Chat pickers.
 */
export async function publishBotCatalogToConfigFile(
  harnessId: string,
  entries: readonly CatalogEngineEntry[],
  defaultContextLength: number = 65536,
  homeDir: string = os.homedir(),
  existingMeta?: SyncMetadata
): Promise<{ path: string; modelCount: number; metadata: SyncMetadata }> {
  const def = findHarnessDefinition(harnessId)
  const canonicalId = def ? def.id : harnessId
  const configPath = resolveConfigPath(canonicalId, homeDir)
  const validEntries = entries.filter((e) => e.models.length > 0)
  const totalModels = validEntries.reduce((sum, e) => sum + e.models.length, 0)

  await ensureBackup(configPath)

  switch (canonicalId) {
    case 'pi':
    case 'omp': {
      const json = await readJsonObject(configPath)
      const providers = asObject(json.providers)
      for (const { engine, models } of validEntries) {
        const providerId = `local-${engine.id.replace(/[^a-zA-Z0-9_-]/g, '-')}`
        const v1Url = openAiBaseUrl(engine.baseUrl)
        const token = engine.apiKey || engine.kind || 'local'
        providers[providerId] = {
          baseUrl: v1Url,
          apiKey: token,
          api: 'openai-completions',
          models: models.map((m) => {
            const ctx = m.contextLength ?? defaultContextLength
            return {
              id: m.id,
              name: m.id,
              contextWindow: ctx,
              maxTokens: Math.min(16384, Math.floor(ctx / 2)),
              reasoning: false,
              input: ['text']
            }
          })
        }
      }
      json.providers = providers
      await atomicWrite(configPath, `${JSON.stringify(json, null, 2)}\n`)
      break
    }

    case 'opencode':
    case 'opencode2': {
      const json = await readJsonObject(configPath)
      const provider = asObject(json.provider)
      for (const { engine, models } of validEntries) {
        const providerId = `local-${engine.id.replace(/[^a-zA-Z0-9_-]/g, '-')}`
        const v1Url = openAiBaseUrl(engine.baseUrl)
        const token = engine.apiKey || engine.kind || 'local'
        const existingProvider = asObject(provider[providerId])
        const modelMap: Record<string, unknown> = {}
        for (const m of models) {
          const ctx = m.contextLength ?? defaultContextLength
          modelMap[m.id] = {
            name: m.id,
            limit: {
              context: ctx,
              output: Math.min(16384, Math.floor(ctx / 2))
            }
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
          models: modelMap
        }
      }
      if (!json.$schema) {
        json.$schema = 'https://opencode.ai/config.json'
      }
      json.provider = provider
      // Preserve existing json.model (default cloud model) untouched.
      await atomicWrite(configPath, `${JSON.stringify(json, null, 2)}\n`)
      break
    }

    case 'codex': {
      const existing = (await fileExists(configPath)) ? await fs.readFile(configPath, 'utf8') : ''
      const cleaned = stripManagedBlock(existing, TOML_BEGIN, TOML_END)
      const sections: string[] = [TOML_BEGIN]
      for (const { engine } of validEntries) {
        const providerKey = `local_${engine.id.replace(/[^a-zA-Z0-9_]/g, '_')}`
        const v1Url = openAiBaseUrl(engine.baseUrl)
        sections.push(
          `[model_providers.${providerKey}]`,
          `name = ${escapeTomlString(`${engine.name} (Local)`)}`,
          `base_url = ${escapeTomlString(v1Url)}`,
          `env_key = "OPENAI_API_KEY"`,
          `wire_api = "chat"`,
          ''
        )
      }
      sections.push(TOML_END)
      const prefix = cleaned.trimEnd()
      const finalToml = prefix ? `${prefix}\n\n${sections.join('\n')}\n` : `${sections.join('\n')}\n`
      // Preserves existing top-level `model` and `model_provider` untouched.
      await atomicWrite(configPath, finalToml)
      break
    }

    case 'hermes': {
      const json = await readJsonObject(configPath)
      const localProviders = asObject(json.localProviders)
      for (const { engine, models } of validEntries) {
        const providerId = `local-${engine.id.replace(/[^a-zA-Z0-9_-]/g, '-')}`
        localProviders[providerId] = {
          name: `${engine.name} (Local)`,
          baseUrl: openAiBaseUrl(engine.baseUrl),
          anthropicBaseUrl: anthropicBaseUrl(engine.baseUrl),
          apiKey: engine.apiKey || engine.kind || 'local',
          models: models.map((m) => ({
            id: m.id,
            contextLength: m.contextLength ?? defaultContextLength
          }))
        }
      }
      json.localProviders = localProviders
      // Preserve existing top-level default model/baseUrl untouched.
      await atomicWrite(configPath, `${JSON.stringify(json, null, 2)}\n`)
      break
    }

    default:
      throw new Error(`Harness '${canonicalId}' does not support multi-provider Bot catalog sync.`)
  }

  return {
    path: configPath,
    modelCount: totalModels,
    metadata: {
      ...(existingMeta?.lastSyncedAt ? { lastSyncedAt: existingMeta.lastSyncedAt } : {}),
      ...(existingMeta?.lastSyncedModel ? { lastSyncedModel: existingMeta.lastSyncedModel } : {}),
      ...(existingMeta?.lastSyncedEngine ? { lastSyncedEngine: existingMeta.lastSyncedEngine } : {}),
      catalogSyncedAt: Date.now(),
      catalogModelCount: totalModels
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
    const cleaned = stripTopLevelLocalTomlOverrides(stripManagedBlock(raw, TOML_BEGIN, TOML_END))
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

  if (canonicalId === 'pi' || canonicalId === 'omp') {
    const json = await readJsonObject(configPath)
    const providers = asObject(json.providers)
    for (const key of Object.keys(providers)) {
      if (key.startsWith('local-')) delete providers[key]
    }
    json.providers = providers
    await atomicWrite(configPath, `${JSON.stringify(json, null, 2)}\n`)
    return {
      path: configPath,
      action: 'cleared',
      message: `Removed local Switchboard providers from ${path.basename(configPath)}.`
    }
  }

  if (canonicalId === 'opencode' || canonicalId === 'opencode2') {
    const json = await readJsonObject(configPath)
    const provider = asObject(json.provider)
    for (const key of Object.keys(provider)) {
      if (key.startsWith('local-')) delete provider[key]
    }
    json.provider = provider
    if (typeof json.model === 'string' && json.model.startsWith('local-')) {
      delete json.model
    }
    await atomicWrite(configPath, `${JSON.stringify(json, null, 2)}\n`)
    return {
      path: configPath,
      action: 'cleared',
      message: 'Removed local Switchboard providers from opencode.json.'
    }
  }

  if (canonicalId === 'hermes') {
    const json = await readJsonObject(configPath)
    delete json.localProviders
    delete json.localInference
    await atomicWrite(configPath, `${JSON.stringify(json, null, 2)}\n`)
    return {
      path: configPath,
      action: 'cleared',
      message: 'Removed local Switchboard providers from Hermes config.'
    }
  }

  if (canonicalId === 'freehand') {
    const json = await readJsonObject(configPath)
    for (const k of ['provider', 'model', 'api_base', 'api_key_env', 'auth']) {
      delete json[k]
    }
    await atomicWrite(configPath, `${JSON.stringify(json, null, 2)}\n`)
    return {
      path: configPath,
      action: 'cleared',
      message: 'Cleared local model overrides from Freehand config.'
    }
  }

  if (canonicalId === 'cline') {
    const json = await readJsonObject(configPath)
    if (json.apiProvider === 'openai') delete json.apiProvider
    delete json.openAiBaseUrl
    delete json.openAiApiKey
    delete json.openAiModelId
    delete json.openAiModelInfo
    delete json.localInference
    await atomicWrite(configPath, `${JSON.stringify(json, null, 2)}\n`)
    return {
      path: configPath,
      action: 'cleared',
      message: 'Cleared local model overrides from Cline settings.'
    }
  }

  if (canonicalId === 'qwen') {
    const json = await readJsonObject(configPath)
    if (json.security && typeof json.security === 'object' && !Array.isArray(json.security)) {
      const security = asObject(json.security)
      if (security.auth && typeof security.auth === 'object' && !Array.isArray(security.auth)) {
        const auth = asObject(security.auth)
        if (auth.selectedType === 'openai') delete auth.selectedType
        delete auth.apiKey
        delete auth.baseUrl
        if (Object.keys(auth).length === 0) delete security.auth
        else security.auth = auth
      }
      if (Object.keys(security).length === 0) delete json.security
      else json.security = security
    }
    if (json.model && typeof json.model === 'object' && !Array.isArray(json.model)) {
      const model = asObject(json.model)
      delete model.name
      if (Object.keys(model).length === 0) delete json.model
      else json.model = model
    }
    delete json.localInference
    await atomicWrite(configPath, `${JSON.stringify(json, null, 2)}\n`)
    return {
      path: configPath,
      action: 'cleared',
      message: 'Cleared local model overrides from Qwen settings.'
    }
  }

  if (canonicalId === 'gemini') {
    const json = await readJsonObject(configPath)
    const hadLocal = Boolean(json.localInference)
    delete json.localInference
    if (hadLocal && json.model && typeof json.model === 'object' && !Array.isArray(json.model)) {
      const model = asObject(json.model)
      delete model.name
      if (Object.keys(model).length === 0) delete json.model
      else json.model = model
    }
    await atomicWrite(configPath, `${JSON.stringify(json, null, 2)}\n`)
    return {
      path: configPath,
      action: 'cleared',
      message: 'Cleared local model overrides from Gemini settings.'
    }
  }

  if (def?.configFormat === 'json') {
    const json = await readJsonObject(configPath)
    if (json.localInference && typeof json.localInference === 'object') {
      delete json.localInference
      delete json.model
      delete json.baseUrl
      delete json.apiKey
      await atomicWrite(configPath, `${JSON.stringify(json, null, 2)}\n`)
      return {
        path: configPath,
        action: 'cleared',
        message: `Cleared local model overrides from ${path.basename(configPath)}.`
      }
    }
  }

  return {
    path: configPath,
    action: 'cleared',
    message: 'No backup file found; left existing file untouched.'
  }
}

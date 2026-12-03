// Pure shared types and constants — imported by both src/panel.tsx and src/worker.ts.
// Keep this file free of Node built-ins so Orca's sandboxed components panel can import it.

export type EngineKind =
  | 'ollama'
  | 'lmstudio'
  | 'omlx'
  | 'llamacpp'
  | 'vllm'
  | 'mlxlm'
  | 'custom'

export type EngineApiSupport = 'both' | 'openai' | 'anthropic'

export interface EngineConfig {
  id: string
  name: string
  kind: EngineKind
  baseUrl: string
  apiSupport: EngineApiSupport
  apiKey?: string
  enabled: boolean
  builtIn?: boolean
}

export interface DiscoveredModel {
  id: string
  label: string
  ownedBy?: string
  contextLength?: number
  loaded?: boolean
  source?: 'live' | 'disk'
}

export interface EngineStatus {
  engine: EngineConfig
  online: boolean
  authRequired?: boolean
  authSource?: 'configured' | 'local-config'
  latencyMs: number | null
  models: DiscoveredModel[]
  modelCountHint?: number
  error?: string
  checkedAt: number
}

export type HarnessApiPreference = 'anthropic' | 'openai' | 'both'

export type ConfigFormat = 'json' | 'toml' | 'yaml'

export interface HarnessDefinition {
  id: string
  name: string
  aliases: string[]
  apiPreference: HarnessApiPreference
  configPathLabel: string
  configFormat: ConfigFormat
  supportsLaunchHook: boolean
  supportsFileSync: boolean
  notes: string
}

export type RouteMode = 'cloud' | 'local'

export interface HarnessRoute {
  mode: RouteMode
  engineId: string
  modelId: string
  contextLength: number
  syncToFile?: boolean
}

export interface ConfigFileStatus {
  harnessId: string
  harnessName: string
  path: string
  exists: boolean
  hasBackup: boolean
  lastSyncedAt: number | null
  lastSyncedModel: string | null
  lastSyncedEngine: string | null
  format: ConfigFormat
  error?: string
}

export interface FavoritesState {
  harnesses: string[]
  engines: string[]
  models: string[]
}

export const EMPTY_FAVORITES: FavoritesState = {
  harnesses: [],
  engines: [],
  models: []
}

export interface HiddenState {
  harnesses: string[]
  engines: string[]
  models: string[]
}

export const EMPTY_HIDDEN: HiddenState = {
  harnesses: [],
  engines: [],
  models: []
}

export function modelFavoriteKey(engineId: string, modelId: string): string {
  return `${engineId}::${modelId}`
}

export interface PluginSnapshot {
  engines: EngineStatus[]
  harnesses: HarnessDefinition[]
  globalRoutes: Record<string, HarnessRoute>
  workspaceRoutes: Record<string, Record<string, HarnessRoute>>
  configFiles: ConfigFileStatus[]
  favorites: FavoritesState
  hidden: HiddenState
  focusedWorkspace: {
    workspaceId: string
    displayName: string
    branch: string
  } | null
  lastProbedAt: number | null
}

export const DEFAULT_ENGINES: readonly EngineConfig[] = [
  {
    id: 'omlx',
    name: 'oMLX',
    kind: 'omlx',
    baseUrl: 'http://127.0.0.1:8000',
    apiSupport: 'both',
    enabled: true,
    builtIn: true
  },
  {
    id: 'ollama',
    name: 'Ollama',
    kind: 'ollama',
    baseUrl: 'http://127.0.0.1:11434',
    apiSupport: 'both',
    apiKey: 'ollama',
    enabled: true,
    builtIn: true
  },
  {
    id: 'lmstudio',
    name: 'LM Studio',
    kind: 'lmstudio',
    baseUrl: 'http://127.0.0.1:1234',
    apiSupport: 'both',
    apiKey: 'lm-studio',
    enabled: true,
    builtIn: true
  },
  {
    id: 'llamacpp',
    name: 'llama.cpp',
    kind: 'llamacpp',
    baseUrl: 'http://127.0.0.1:8080',
    apiSupport: 'both',
    enabled: true,
    builtIn: true
  },
  {
    id: 'vllm',
    name: 'vLLM / vLLM-MLX',
    kind: 'vllm',
    baseUrl: 'http://127.0.0.1:8000',
    apiSupport: 'both',
    enabled: true,
    builtIn: true
  },
  {
    id: 'mlxlm',
    name: 'MLX-LM',
    kind: 'mlxlm',
    baseUrl: 'http://127.0.0.1:8081',
    apiSupport: 'openai',
    enabled: true,
    builtIn: true
  }
]

export const BUILT_IN_HARNESSES: readonly HarnessDefinition[] = [
  {
    id: 'claude',
    name: 'Claude Code',
    aliases: ['claude-code', 'claudecode'],
    apiPreference: 'anthropic',
    configPathLabel: '~/.claude/settings.json',
    configFormat: 'json',
    supportsLaunchHook: true,
    supportsFileSync: true,
    notes: 'Uses Anthropic /v1/messages endpoint (oMLX, LM Studio, Ollama, llama.cpp).'
  },
  {
    id: 'codex',
    name: 'Codex CLI',
    aliases: ['codex-cli', 'openai-codex'],
    apiPreference: 'openai',
    configPathLabel: '~/.codex/config.toml',
    configFormat: 'toml',
    supportsLaunchHook: true,
    supportsFileSync: true,
    notes: 'Injects -c model_provider overrides on launch or syncs [model_providers.local_models].'
  },
  {
    id: 'opencode',
    name: 'OpenCode',
    aliases: ['open-code'],
    apiPreference: 'openai',
    configPathLabel: '~/.config/opencode/opencode.json',
    configFormat: 'json',
    supportsLaunchHook: true,
    supportsFileSync: true,
    notes: 'Uses isolated OPENCODE_CONFIG overlay on launch or syncs ~/.config/opencode/opencode.json.'
  },
  {
    id: 'gemini',
    name: 'Gemini CLI',
    aliases: ['gemini-cli'],
    apiPreference: 'openai',
    configPathLabel: '~/.gemini/settings.json',
    configFormat: 'json',
    supportsLaunchHook: true,
    supportsFileSync: true,
    notes: 'Passes local endpoint env vars + --model and optionally updates ~/.gemini/settings.json.'
  },
  {
    id: 'pi',
    name: 'Pi',
    aliases: ['pi-coding-agent'],
    apiPreference: 'openai',
    configPathLabel: '~/.pi/agent/models.json',
    configFormat: 'json',
    supportsLaunchHook: true,
    supportsFileSync: true,
    notes: 'Registers local provider in ~/.pi/agent/models.json and passes --model <engine>/<model>.'
  },
  {
    id: 'omp',
    name: 'oh-my-pi (OMP)',
    aliases: ['oh-my-pi'],
    apiPreference: 'openai',
    configPathLabel: '~/.omp/agent/models.json',
    configFormat: 'json',
    supportsLaunchHook: true,
    supportsFileSync: true,
    notes: 'Registers local provider in ~/.omp/agent/models.json and passes --model <engine>/<model>.'
  },
  {
    id: 'cline',
    name: 'Cline',
    aliases: ['cline-cli'],
    apiPreference: 'openai',
    configPathLabel: '~/.cline/data/globalState.json',
    configFormat: 'json',
    supportsLaunchHook: true,
    supportsFileSync: true,
    notes: 'Syncs OpenAI-compatible local provider settings for Cline CLI / extension state.'
  },
  {
    id: 'aider',
    name: 'Aider',
    aliases: ['aider-chat'],
    apiPreference: 'openai',
    configPathLabel: '~/.aider.conf.yml',
    configFormat: 'yaml',
    supportsLaunchHook: true,
    supportsFileSync: true,
    notes: 'Sets OPENAI_API_BASE + --model openai/<model> or syncs ~/.aider.conf.yml.'
  },
  {
    id: 'goose',
    name: 'Goose',
    aliases: ['goose-cli'],
    apiPreference: 'openai',
    configPathLabel: '~/.config/goose/config.yaml',
    configFormat: 'yaml',
    supportsLaunchHook: true,
    supportsFileSync: true,
    notes: 'Sets GOOSE_PROVIDER=openai, OPENAI_HOST, and GOOSE_MODEL.'
  },
  {
    id: 'qwen',
    name: 'Qwen Code',
    aliases: ['qwen-code', 'qwen-cli'],
    apiPreference: 'openai',
    configPathLabel: '~/.qwen/settings.json',
    configFormat: 'json',
    supportsLaunchHook: true,
    supportsFileSync: true,
    notes: 'Sets OPENAI_BASE_URL + OPENAI_MODEL or syncs ~/.qwen/settings.json.'
  },
  {
    id: 'cursor',
    name: 'Cursor CLI',
    aliases: ['cursor-agent', 'agent'],
    apiPreference: 'openai',
    configPathLabel: '~/.cursor/cli-config.json',
    configFormat: 'json',
    supportsLaunchHook: true,
    supportsFileSync: true,
    notes: 'Routes CLI launches via OpenAI-compatible env vars and --model.'
  },
  {
    id: 'amp',
    name: 'Amp',
    aliases: ['amp-cli'],
    apiPreference: 'both',
    configPathLabel: '~/.config/amp/settings.json',
    configFormat: 'json',
    supportsLaunchHook: true,
    supportsFileSync: true,
    notes: 'Injects OpenAI & Anthropic base URL env vars on launch.'
  },
  {
    id: 'droid',
    name: 'Factory Droid',
    aliases: ['factory-droid'],
    apiPreference: 'both',
    configPathLabel: '~/.factory/settings.json',
    configFormat: 'json',
    supportsLaunchHook: true,
    supportsFileSync: true,
    notes: 'Injects local endpoint env vars and --model on launch.'
  },
  {
    id: 'kilo',
    name: 'Kilo Code',
    aliases: ['kilocode', 'kilo-cli'],
    apiPreference: 'openai',
    configPathLabel: '~/.kilocode/cli/config.json',
    configFormat: 'json',
    supportsLaunchHook: true,
    supportsFileSync: true,
    notes: 'Injects local OpenAI-compatible env vars or syncs Kilo CLI config.'
  },
  {
    id: 'kimi',
    name: 'Kimi CLI',
    aliases: ['kimi-cli'],
    apiPreference: 'openai',
    configPathLabel: '~/.kimi/config.toml',
    configFormat: 'toml',
    supportsLaunchHook: true,
    supportsFileSync: true,
    notes: 'Injects OpenAI-compatible env vars and --model on launch.'
  },
  {
    id: 'hermes',
    name: 'Hermes',
    aliases: ['hermes-agent'],
    apiPreference: 'openai',
    configPathLabel: '~/.hermes/config.json',
    configFormat: 'json',
    supportsLaunchHook: true,
    supportsFileSync: true,
    notes: 'Injects OpenAI-compatible env vars or syncs Hermes JSON config.'
  }
]

export const CONTEXT_PRESETS = [16384, 32768, 65536, 131072, 262144, 524288, 1048576] as const

export function normalizeBaseUrl(raw: string): string {
  return raw.trim().replace(/\/+$/, '').replace(/\/v1$/i, '')
}

export function openAiBaseUrl(baseUrl: string): string {
  return `${normalizeBaseUrl(baseUrl)}/v1`
}

export function anthropicBaseUrl(baseUrl: string): string {
  return normalizeBaseUrl(baseUrl)
}

export function findHarnessDefinition(agentId: string): HarnessDefinition | undefined {
  const normalized = agentId.trim().toLowerCase()
  return BUILT_IN_HARNESSES.find(
    (h) => h.id === normalized || h.aliases.includes(normalized)
  )
}

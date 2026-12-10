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
  /** Only populated in worker memory at runtime; never persisted in plain storage or sent to panels. */
  apiKey?: string
  /** True when an encrypted API key is stored in Orca's OS keyring (`orca.secrets`). */
  hasSecretKey?: boolean
  enabled: boolean
  builtIn?: boolean
}

export interface DiscoveredModel {
  id: string
  label: string
  ownedBy?: string
  contextLength?: number
  loaded?: boolean
  vramBytes?: number
  source?: 'live' | 'disk'
}

export interface EngineStatus {
  engine: EngineConfig
  online: boolean
  authRequired?: boolean
  authSource?: 'secret' | 'configured' | 'local-config'
  latencyMs: number | null
  models: DiscoveredModel[]
  modelCountHint?: number
  vramUsedBytes?: number
  supportsLifecycle?: boolean
  error?: string
  checkedAt: number
}

export interface SmokeTestResult {
  ok: boolean
  engineId: string
  modelId: string
  latencyMs: number | null
  openaiOk?: boolean
  openaiStatus?: number
  anthropicOk?: boolean
  anthropicStatus?: number
  message: string
  checkedAt: number
}

export type HarnessApiPreference = 'anthropic' | 'openai' | 'both'

export type ConfigFormat = 'json' | 'toml' | 'yaml'

export type HarnessInstallStrategy = 'npm' | 'python' | 'script'

export interface HarnessInstallSpec {
  bins: string[]
  strategy: HarnessInstallStrategy
  packageName?: string
  pinnedVersion?: string
  scriptUrl?: string
  scriptEnv?: Record<string, string>
  supportsScopedInstall: boolean
}

export interface HarnessInstallStatus {
  harnessId: string
  installed: boolean
  resolvedScope: RouteScope | null
  binaryPath: string | null
  globalInstalled: boolean
  repoInstalled: boolean
  workspaceInstalled: boolean
  supportsScopedInstall: boolean
  pinnedVersion: string | null
  globalCommand: string
  scopedCommand: string | null
}

export interface HarnessDefinition {
  id: string
  name: string
  aliases: string[]
  apiPreference: HarnessApiPreference
  configPathLabel: string
  configFormat: ConfigFormat
  supportsLaunchHook: boolean
  supportsFileSync: boolean
  supportsBots: boolean
  supportsBotCatalog: boolean
  install: HarnessInstallSpec
  notes: string
}

export type RouteMode = 'cloud' | 'local'
export type RouteScope = 'global' | 'repo' | 'workspace'
export type OfflineFallbackMode = 'strict' | 'cloud' | 'backup-engine'

export interface FallbackPolicy {
  mode: OfflineFallbackMode
  timeoutMs: number
  backupEngineId: string
  backupModelId: string
}

export const DEFAULT_FALLBACK_POLICY: FallbackPolicy = {
  mode: 'strict',
  timeoutMs: 450,
  backupEngineId: '',
  backupModelId: ''
}

export type ReasoningEffort = 'low' | 'medium' | 'high' | 'max'

export interface HarnessRoute {
  mode: RouteMode
  engineId: string
  modelId: string
  contextLength: number
  syncToFile?: boolean
  reasoningEffort?: ReasoningEffort
  extraArgs?: string
  extraEnv?: Record<string, string>
}

export interface SwitchboardPreset {
  id: string
  name: string
  routes: Record<string, HarnessRoute>
  fallbackPolicy?: FallbackPolicy
  createdAt: number
  updatedAt: number
}

export interface BridgeStatus {
  enabled: boolean
  running: boolean
  url: string | null
  targetEngineId: string | null
  targetEngineName: string | null
  requestCount: number
  lastLatencyMs: number | null
  lastError: string | null
}

export const EMPTY_BRIDGE_STATUS: BridgeStatus = {
  enabled: false,
  running: false,
  url: null,
  targetEngineId: null,
  targetEngineName: null,
  requestCount: 0,
  lastLatencyMs: null,
  lastError: null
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
  catalogSyncedAt?: number | null
  catalogModelCount?: number | null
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

export interface FocusedWorkspace {
  workspaceId: string
  displayName: string
  branch: string
  repoId?: string
  repoName?: string
}

export interface PluginSnapshot {
  engines: EngineStatus[]
  harnesses: HarnessDefinition[]
  harnessInstalls: Record<string, HarnessInstallStatus>
  globalRoutes: Record<string, HarnessRoute>
  repoRoutes: Record<string, Record<string, HarnessRoute>>
  workspaceRoutes: Record<string, Record<string, HarnessRoute>>
  presets: SwitchboardPreset[]
  bridge: BridgeStatus
  configFiles: ConfigFileStatus[]
  favorites: FavoritesState
  hidden: HiddenState
  fallbackPolicy: FallbackPolicy
  focusedWorkspace: FocusedWorkspace | null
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
    supportsBots: true,
    supportsBotCatalog: false,
    install: {
      bins: ['claude'],
      strategy: 'npm',
      packageName: '@anthropic-ai/claude-code',
      pinnedVersion: '2.1.337',
      supportsScopedInstall: true
    },
    notes: 'Uses Anthropic /v1/messages endpoint (oMLX, LM Studio, Ollama, llama.cpp). Sync file to route Orca Bots & Native Chat.'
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
    supportsBots: true,
    supportsBotCatalog: true,
    install: {
      bins: ['codex'],
      strategy: 'npm',
      packageName: '@openai/codex',
      pinnedVersion: '0.175.0',
      supportsScopedInstall: true
    },
    notes: 'Injects -c model_provider overrides on launch or registers [model_providers.local_*] in ~/.codex/config.toml.'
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
    supportsBots: true,
    supportsBotCatalog: true,
    install: {
      bins: ['opencode'],
      strategy: 'npm',
      packageName: 'opencode-ai',
      pinnedVersion: '1.19.6',
      supportsScopedInstall: true
    },
    notes: 'Uses isolated OPENCODE_CONFIG overlay on launch or publishes local providers into ~/.config/opencode/opencode.json for Bots & Chat.'
  },
  {
    id: 'opencode2',
    name: 'OpenCode 2',
    aliases: ['opencode-2', 'open-code-2'],
    apiPreference: 'openai',
    configPathLabel: '~/.config/opencode/opencode.json',
    configFormat: 'json',
    supportsLaunchHook: true,
    supportsFileSync: true,
    supportsBots: true,
    supportsBotCatalog: true,
    install: {
      bins: ['opencode2', 'opencode'],
      strategy: 'npm',
      packageName: 'opencode-ai',
      pinnedVersion: '1.19.6',
      supportsScopedInstall: true
    },
    notes: 'OpenCode v2 runtime (Orca Bots & Native Chat). Uses OPENCODE_CONFIG overlay in terminals or publishes local providers into ~/.config/opencode/opencode.json.'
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
    supportsBots: false,
    supportsBotCatalog: false,
    install: {
      bins: ['gemini'],
      strategy: 'npm',
      packageName: '@google/gemini-cli',
      pinnedVersion: '0.73.0',
      supportsScopedInstall: true
    },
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
    supportsBots: true,
    supportsBotCatalog: true,
    install: {
      bins: ['pi'],
      strategy: 'npm',
      packageName: '@mariozechner/pi-coding-agent',
      pinnedVersion: '0.73.1',
      supportsScopedInstall: true
    },
    notes: 'Registers local providers in ~/.pi/agent/models.json (visible in Orca Bots & Native Chat pickers) and passes --model <engine>/<model>.'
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
    supportsBots: true,
    supportsBotCatalog: true,
    install: {
      bins: ['omp'],
      strategy: 'npm',
      packageName: '@oh-my-pi/pi-coding-agent',
      pinnedVersion: '19.4.9',
      supportsScopedInstall: true
    },
    notes: 'Registers local providers in ~/.omp/agent/models.json (visible in Orca Bots & Native Chat pickers) and passes --model <engine>/<model>.'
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
    supportsBots: true,
    supportsBotCatalog: false,
    install: {
      bins: ['cline'],
      strategy: 'npm',
      packageName: 'cline',
      pinnedVersion: '3.0.76',
      supportsScopedInstall: true
    },
    notes: 'Syncs OpenAI-compatible local provider settings for Cline CLI, Orca Bots, and extension state.'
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
    supportsBots: false,
    supportsBotCatalog: false,
    install: {
      bins: ['aider'],
      strategy: 'python',
      packageName: 'aider-chat',
      pinnedVersion: '0.86.2',
      supportsScopedInstall: true
    },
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
    supportsBots: true,
    supportsBotCatalog: false,
    install: {
      bins: ['goose'],
      strategy: 'script',
      scriptUrl: 'https://github.com/aaif-goose/goose/releases/download/stable/download_cli.sh',
      scriptEnv: { CONFIGURE: 'false' },
      supportsScopedInstall: false
    },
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
    supportsBots: true,
    supportsBotCatalog: false,
    install: {
      bins: ['qwen'],
      strategy: 'npm',
      packageName: '@qwen-code/qwen-code',
      pinnedVersion: '0.29.8',
      supportsScopedInstall: true
    },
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
    supportsBots: true,
    supportsBotCatalog: false,
    install: {
      bins: ['cursor-agent', 'agent'],
      strategy: 'script',
      scriptUrl: 'https://cursor.com/install',
      supportsScopedInstall: false
    },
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
    supportsBots: false,
    supportsBotCatalog: false,
    install: {
      bins: ['amp'],
      strategy: 'npm',
      packageName: '@sourcegraph/amp',
      pinnedVersion: '0.0.1796817645-g356eb0',
      supportsScopedInstall: true
    },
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
    supportsBots: true,
    supportsBotCatalog: false,
    install: {
      bins: ['droid'],
      strategy: 'script',
      scriptUrl: 'https://app.factory.ai/cli',
      supportsScopedInstall: false
    },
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
    supportsBots: true,
    supportsBotCatalog: false,
    install: {
      bins: ['kilocode', 'kilo'],
      strategy: 'npm',
      packageName: '@kilocode/cli',
      pinnedVersion: '7.8.40',
      supportsScopedInstall: true
    },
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
    supportsBots: true,
    supportsBotCatalog: false,
    install: {
      bins: ['kimi'],
      strategy: 'script',
      scriptUrl: 'https://code.kimi.com/kimi-code/install.sh',
      supportsScopedInstall: false
    },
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
    supportsBots: true,
    supportsBotCatalog: true,
    install: {
      bins: ['hermes'],
      strategy: 'script',
      scriptUrl: 'https://hermes-agent.nousresearch.com/install.sh',
      supportsScopedInstall: false
    },
    notes: 'Injects OpenAI-compatible env vars or publishes local providers into ~/.hermes/config.json for Bots.'
  },
  {
    id: 'freehand',
    name: 'Freehand',
    aliases: ['freehand-ai', 'microsoft-freehand'],
    apiPreference: 'both',
    configPathLabel: '~/.freehand/config.json',
    configFormat: 'json',
    supportsLaunchHook: true,
    supportsFileSync: true,
    supportsBots: false,
    supportsBotCatalog: false,
    install: {
      bins: ['freehand'],
      strategy: 'python',
      packageName: 'freehand-ai',
      pinnedVersion: '0.1.5',
      supportsScopedInstall: true
    },
    notes: 'Microsoft Research Freehand. Injects --provider openai-chat --api-base --model --api-key-env on launch or syncs ~/.freehand/config.json.'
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

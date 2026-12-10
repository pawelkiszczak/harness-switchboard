// Orca trusted-worker for Local Models:
// - Auto-discovers running local inference engines & models
// - Intercepts agent launches via `agent.launch.before` (global & per-workspace routing)
// - Safely syncs/restores hidden harness config files on demand
// - Keeps open right-sidebar panels and the status bar in sync
import * as os from 'node:os'
import type { JsonValue, OrcaWorkerApi } from 'orca/worker'
import './protocol'
import { AnthropicOpenAiBridge, type BridgeUpstreamTarget } from './anthropic-bridge'
import {
  inspectConfigFiles,
  publishBotCatalogToConfigFile,
  resolveConfigPath,
  restoreHarnessConfigFile,
  syncHarnessConfigFile,
  type CatalogEngineEntry,
  type SyncMetadata
} from './config-files'
import {
  checkEngineReachable,
  loadEngineModel,
  probeAllEngines,
  probeEngine,
  smokeTestEngine,
  unloadEngineModel,
  type FetchLike
} from './engines'
import {
  inspectAllHarnessInstalls,
  installScopedHarnessCli,
  resolveScopedBinDirsForLaunch,
  uninstallScopedHarnessCli,
  type RunCommandLike
} from './harness-install'
import { applyLaunchRoute } from './harnesses'
import { resolveProviderAuth } from './provider-discovery'
import {
  BUILT_IN_HARNESSES,
  DEFAULT_ENGINES,
  DEFAULT_FALLBACK_POLICY,
  EMPTY_BRIDGE_STATUS,
  EMPTY_FAVORITES,
  EMPTY_HIDDEN,
  findHarnessDefinition,
  modelFavoriteKey,
  normalizeBaseUrl,
  type BridgeStatus,
  type EngineConfig,
  type EngineStatus,
  type FallbackPolicy,
  type FavoritesState,
  type HarnessRoute,
  type HiddenState,
  type OfflineFallbackMode,
  type PluginSnapshot,
  type RouteScope,
  type SwitchboardPreset
} from './types'

const KEY_ENGINES = 'engines'
const KEY_GLOBAL_ROUTES = 'globalRoutes'
const KEY_REPO_ROUTES = 'repoRoutes'
const KEY_WORKSPACE_ROUTES = 'workspaceRoutes'
const KEY_PRESETS = 'presets'
const KEY_SYNC_META = 'syncMeta'
const KEY_ENGINE_CACHE = 'engineCache'
const KEY_FAVORITES = 'favorites'
const KEY_HIDDEN = 'hidden'
const KEY_FALLBACK_POLICY = 'fallbackPolicy'
const SECRET_ENGINE_KEY_PREFIX = 'engine-api-key:'
const BUILTIN_PLACEHOLDER_KEYS = new Set(['ollama', 'lm-studio'])

interface WorkerDeps {
  fetchImpl?: FetchLike
  homeDir?: string
  overlayDir?: string
  pathEnv?: string
  runCommandImpl?: RunCommandLike
}

let testDeps: WorkerDeps | null = null

export function setWorkerDepsForTest(deps: WorkerDeps | null): void {
  testDeps = deps
}

export function getActiveBridgeAuthTokenForTest(): string | null {
  return activeBridge?.getAuthToken() ?? null
}

function getHomeDir(): string {
  return testDeps?.homeDir ?? os.homedir()
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function toJsonValue(value: unknown): JsonValue {
  return JSON.parse(JSON.stringify(value)) as JsonValue
}

async function loadEngineSecret(orca: OrcaWorkerApi, engineId: string): Promise<string | null> {
  try {
    const val = await orca.secrets.get(`${SECRET_ENGINE_KEY_PREFIX}${engineId}`)
    return typeof val === 'string' && val.trim() ? val.trim() : null
  } catch {
    return null
  }
}

async function saveEngineSecret(
  orca: OrcaWorkerApi,
  engineId: string,
  apiKey: string | null
): Promise<void> {
  const keyName = `${SECRET_ENGINE_KEY_PREFIX}${engineId}`
  if (!apiKey || !apiKey.trim()) {
    try {
      await orca.secrets.delete(keyName)
    } catch {
      // Ignore if secret was absent or unavailable.
    }
    return
  }
  await orca.secrets.set(keyName, apiKey.trim())
}

function sanitizeEngineForPublic(engine: EngineConfig, hasSecretKey: boolean): EngineConfig {
  const clean: EngineConfig = {
    id: engine.id,
    name: engine.name,
    kind: engine.kind,
    baseUrl: normalizeBaseUrl(engine.baseUrl),
    apiSupport: engine.apiSupport,
    enabled: engine.enabled,
    ...(engine.builtIn ? { builtIn: true } : {}),
    ...(hasSecretKey ? { hasSecretKey: true } : {})
  }
  return clean
}

function sanitizeStatusesForPublic(
  statuses: readonly EngineStatus[],
  secretEngineIds: ReadonlySet<string>
): EngineStatus[] {
  return statuses.map((s) => {
    const hasSecret = secretEngineIds.has(s.engine.id) || Boolean(s.engine.hasSecretKey)
    return {
      ...s,
      engine: sanitizeEngineForPublic(s.engine, hasSecret),
      ...(hasSecret ? { authSource: 'secret' as const } : {})
    }
  })
}

async function loadEngines(orca: OrcaWorkerApi): Promise<EngineConfig[]> {
  const stored = await orca.storage.get(KEY_ENGINES)
  let rawEngines: EngineConfig[]
  let needsPlaintextMigration = false

  if (!Array.isArray(stored) || stored.length === 0) {
    rawEngines = DEFAULT_ENGINES.map((e) => sanitizeEngineForPublic(e, false))
  } else {
    const byId = new Map<string, EngineConfig>()
    for (const preset of DEFAULT_ENGINES) {
      byId.set(preset.id, { ...preset })
    }
    rawEngines = []
    const seen = new Set<string>()
    for (const item of stored) {
      if (!isRecord(item) || typeof item.id !== 'string' || typeof item.baseUrl !== 'string') continue
      const preset = byId.get(item.id)
      // Migrate any legacy plaintext apiKey stored in v0.1/v0.2 into orca.secrets.
      if (
        typeof item.apiKey === 'string' &&
        item.apiKey.trim() &&
        !BUILTIN_PLACEHOLDER_KEYS.has(item.apiKey.trim())
      ) {
        try {
          await saveEngineSecret(orca, item.id, item.apiKey.trim())
          needsPlaintextMigration = true
        } catch {
          // If OS keyring unavailable, still avoid keeping plaintext in snapshot.
        }
      } else if (typeof item.apiKey === 'string') {
        needsPlaintextMigration = true
      }
      const engine: EngineConfig = {
        id: item.id,
        name: typeof item.name === 'string' ? item.name : preset?.name ?? item.id,
        kind: (typeof item.kind === 'string' ? item.kind : preset?.kind ?? 'custom') as EngineConfig['kind'],
        baseUrl: normalizeBaseUrl(item.baseUrl),
        apiSupport: (typeof item.apiSupport === 'string'
          ? item.apiSupport
          : preset?.apiSupport ?? 'openai') as EngineConfig['apiSupport'],
        enabled: typeof item.enabled === 'boolean' ? item.enabled : true,
        ...(preset || item.builtIn ? { builtIn: true } : {})
      }
      rawEngines.push(engine)
      seen.add(engine.id)
    }
    for (const preset of DEFAULT_ENGINES) {
      if (!seen.has(preset.id)) {
        rawEngines.push(sanitizeEngineForPublic(preset, false))
      }
    }
  }

  const withSecretFlags = await Promise.all(
    rawEngines.map(async (e) => {
      const secret = await loadEngineSecret(orca, e.id)
      return sanitizeEngineForPublic(e, Boolean(secret))
    })
  )

  if (needsPlaintextMigration) {
    await saveEngines(orca, withSecretFlags)
  }

  return withSecretFlags
}

async function saveEngines(orca: OrcaWorkerApi, engines: EngineConfig[]): Promise<void> {
  // Never persist plaintext apiKey into orca.storage.
  const sanitized = engines.map((e) => sanitizeEngineForPublic(e, Boolean(e.hasSecretKey)))
  await orca.storage.set(KEY_ENGINES, toJsonValue(sanitized))
}

async function loadPresets(orca: OrcaWorkerApi): Promise<SwitchboardPreset[]> {
  const stored = await orca.storage.get(KEY_PRESETS)
  if (!Array.isArray(stored)) return []
  return stored.filter(
    (item): item is SwitchboardPreset =>
      isRecord(item) &&
      typeof item.id === 'string' &&
      typeof item.name === 'string' &&
      isRecord(item.routes)
  ) as unknown as SwitchboardPreset[]
}

async function savePresets(orca: OrcaWorkerApi, presets: SwitchboardPreset[]): Promise<void> {
  await orca.storage.set(KEY_PRESETS, toJsonValue(presets))
}

async function loadGlobalRoutes(orca: OrcaWorkerApi): Promise<Record<string, HarnessRoute>> {
  const stored = await orca.storage.get(KEY_GLOBAL_ROUTES)
  if (!isRecord(stored)) return {}
  return stored as unknown as Record<string, HarnessRoute>
}

async function saveGlobalRoutes(
  orca: OrcaWorkerApi,
  routes: Record<string, HarnessRoute>
): Promise<void> {
  await orca.storage.set(KEY_GLOBAL_ROUTES, toJsonValue(routes))
}

async function loadWorkspaceRoutes(
  orca: OrcaWorkerApi
): Promise<Record<string, Record<string, HarnessRoute>>> {
  const stored = await orca.storage.get(KEY_WORKSPACE_ROUTES)
  if (!isRecord(stored)) return {}
  return stored as unknown as Record<string, Record<string, HarnessRoute>>
}

async function saveWorkspaceRoutes(
  orca: OrcaWorkerApi,
  routes: Record<string, Record<string, HarnessRoute>>
): Promise<void> {
  await orca.storage.set(KEY_WORKSPACE_ROUTES, toJsonValue(routes))
}

async function loadRepoRoutes(
  orca: OrcaWorkerApi
): Promise<Record<string, Record<string, HarnessRoute>>> {
  const stored = await orca.storage.get(KEY_REPO_ROUTES)
  if (!isRecord(stored)) return {}
  return stored as unknown as Record<string, Record<string, HarnessRoute>>
}

async function saveRepoRoutes(
  orca: OrcaWorkerApi,
  routes: Record<string, Record<string, HarnessRoute>>
): Promise<void> {
  await orca.storage.set(KEY_REPO_ROUTES, toJsonValue(routes))
}

function normalizeFallbackMode(val: unknown): OfflineFallbackMode {
  if (val === 'cloud' || val === 'backup-engine' || val === 'strict') return val
  return DEFAULT_FALLBACK_POLICY.mode
}

async function loadFallbackPolicy(orca: OrcaWorkerApi): Promise<FallbackPolicy> {
  let mode: OfflineFallbackMode = DEFAULT_FALLBACK_POLICY.mode
  let timeoutMs = DEFAULT_FALLBACK_POLICY.timeoutMs
  let backupEngineId = DEFAULT_FALLBACK_POLICY.backupEngineId
  let backupModelId = DEFAULT_FALLBACK_POLICY.backupModelId

  // Storage fallback is only consulted when orca.settings is unavailable (or failed to persist).
  const stored = await orca.storage.get(KEY_FALLBACK_POLICY)
  if (isRecord(stored)) {
    if (typeof stored.mode === 'string') mode = normalizeFallbackMode(stored.mode)
    if (typeof stored.timeoutMs === 'number' && stored.timeoutMs >= 150 && stored.timeoutMs <= 3000) {
      timeoutMs = stored.timeoutMs
    }
    if (typeof stored.backupEngineId === 'string') backupEngineId = stored.backupEngineId.trim()
    if (typeof stored.backupModelId === 'string') backupModelId = stored.backupModelId.trim()
  }

  // Orca native plugin settings take precedence whenever present so Settings UI edits are never shadowed.
  try {
    const sMode = await orca.settings.get('offlineFallbackMode')
    if (sMode === 'strict' || sMode === 'cloud' || sMode === 'backup-engine') mode = sMode
    const sTimeout = await orca.settings.get('offlineFallbackTimeoutMs')
    if (typeof sTimeout === 'number' && sTimeout >= 150 && sTimeout <= 3000) timeoutMs = sTimeout
    const sEngine = await orca.settings.get('offlineBackupEngineId')
    if (typeof sEngine === 'string') backupEngineId = sEngine.trim()
    const sModel = await orca.settings.get('offlineBackupModelId')
    if (typeof sModel === 'string') backupModelId = sModel.trim()
  } catch {
    // Ignore when settings are unavailable in isolated tests; storage copy remains fallback.
  }

  return { mode, timeoutMs, backupEngineId, backupModelId }
}

async function saveFallbackPolicy(orca: OrcaWorkerApi, policy: FallbackPolicy): Promise<void> {
  let savedToSettings = false
  try {
    await orca.settings.set('offlineFallbackMode', policy.mode)
    await orca.settings.set('offlineFallbackTimeoutMs', policy.timeoutMs)
    await orca.settings.set('offlineBackupEngineId', policy.backupEngineId)
    await orca.settings.set('offlineBackupModelId', policy.backupModelId)
    savedToSettings = true
  } catch {
    // Settings API unavailable or read-only in headless test; fall back to plugin storage.
  }

  if (savedToSettings) {
    // Clear any legacy storage override so Orca Settings remains the single source of truth.
    try {
      await orca.storage.delete(KEY_FALLBACK_POLICY)
    } catch {
      // Ignore if key was absent.
    }
  } else {
    await orca.storage.set(KEY_FALLBACK_POLICY, toJsonValue(policy))
  }
}

async function getDefaultContextLength(orca: OrcaWorkerApi): Promise<number> {
  try {
    const val = await orca.settings.get('defaultContextLength')
    if (typeof val === 'number' && val >= 4096 && val <= 1048576) return val
  } catch {
    // Fallback to default.
  }
  return 65536
}

async function loadSyncMeta(orca: OrcaWorkerApi): Promise<Record<string, SyncMetadata>> {
  const stored = await orca.storage.get(KEY_SYNC_META)
  if (!isRecord(stored)) return {}
  return stored as unknown as Record<string, SyncMetadata>
}

async function saveSyncMeta(
  orca: OrcaWorkerApi,
  meta: Record<string, SyncMetadata>
): Promise<void> {
  await orca.storage.set(KEY_SYNC_META, toJsonValue(meta))
}

async function loadFavorites(orca: OrcaWorkerApi): Promise<FavoritesState> {
  const stored = await orca.storage.get(KEY_FAVORITES)
  if (!isRecord(stored)) {
    return {
      harnesses: [...EMPTY_FAVORITES.harnesses],
      engines: [...EMPTY_FAVORITES.engines],
      models: [...EMPTY_FAVORITES.models]
    }
  }
  const toStringList = (v: unknown): string[] =>
    Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []
  return {
    harnesses: toStringList(stored.harnesses),
    engines: toStringList(stored.engines),
    models: toStringList(stored.models)
  }
}

async function saveFavorites(orca: OrcaWorkerApi, favorites: FavoritesState): Promise<void> {
  await orca.storage.set(KEY_FAVORITES, toJsonValue(favorites))
}

async function loadHidden(orca: OrcaWorkerApi): Promise<HiddenState> {
  const stored = await orca.storage.get(KEY_HIDDEN)
  if (!isRecord(stored)) {
    return {
      harnesses: [...EMPTY_HIDDEN.harnesses],
      engines: [...EMPTY_HIDDEN.engines],
      models: [...EMPTY_HIDDEN.models]
    }
  }
  const toStringList = (v: unknown): string[] =>
    Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []
  return {
    harnesses: toStringList(stored.harnesses),
    engines: toStringList(stored.engines),
    models: toStringList(stored.models)
  }
}

async function saveHidden(orca: OrcaWorkerApi, hidden: HiddenState): Promise<void> {
  await orca.storage.set(KEY_HIDDEN, toJsonValue(hidden))
}

async function loadCachedStatuses(
  orca: OrcaWorkerApi,
  engines: EngineConfig[]
): Promise<{ statuses: EngineStatus[]; lastProbedAt: number | null }> {
  const stored = await orca.storage.get(KEY_ENGINE_CACHE)
  if (isRecord(stored) && Array.isArray(stored.statuses)) {
    const byId = new Map<string, EngineStatus>()
    for (const s of stored.statuses) {
      if (isRecord(s) && isRecord(s.engine) && typeof s.engine.id === 'string') {
        byId.set(s.engine.id, s as unknown as EngineStatus)
      }
    }
    const statuses: EngineStatus[] = engines.map((engine) => {
      const cached = byId.get(engine.id)
      if (cached && cached.engine.baseUrl === engine.baseUrl && cached.engine.enabled === engine.enabled) {
        return { ...cached, engine }
      }
      return {
        engine,
        online: false,
        latencyMs: null,
        models: [],
        checkedAt: 0
      }
    })
    return {
      statuses,
      lastProbedAt: typeof stored.lastProbedAt === 'number' ? stored.lastProbedAt : null
    }
  }
  return {
    statuses: engines.map((engine) => ({
      engine,
      online: false,
      latencyMs: null,
      models: [],
      checkedAt: 0
    })),
    lastProbedAt: null
  }
}

async function saveCachedStatuses(
  orca: OrcaWorkerApi,
  statuses: EngineStatus[],
  lastProbedAt: number
): Promise<void> {
  await orca.storage.set(KEY_ENGINE_CACHE, toJsonValue({ statuses, lastProbedAt }))
}

async function getProbeTimeout(orca: OrcaWorkerApi): Promise<number> {
  try {
    const val = await orca.settings.get('probeTimeoutMs')
    if (typeof val === 'number' && val >= 300 && val <= 10000) return val
  } catch {
    // Fallback to default if settings unavailable.
  }
  return 1500
}

async function getAutoSyncSetting(orca: OrcaWorkerApi): Promise<boolean> {
  try {
    const val = await orca.settings.get('autoSyncConfigFiles')
    return val === true
  } catch {
    return false
  }
}

async function resolveRepoForWorkspace(
  orca: OrcaWorkerApi,
  workspaceId: string | null | undefined
): Promise<{ repoId: string; repoName: string } | null> {
  if (!workspaceId) return null

  try {
    if (orca.host.has('workspace.list')) {
      const listRes = await orca.host.call('workspace.list')
      const workspaces = listRes?.workspaces ?? []
      const matched = workspaces.find(
        (w) => w.id === workspaceId || (w.path && workspaceId.endsWith(`::${w.path}`))
      )
      if (matched?.projectId) {
        return {
          repoId: matched.projectId,
          repoName: matched.project?.trim() || matched.projectId
        }
      }
    }
  } catch {
    // workspace.list may be unavailable on older hosts or minimal test mocks.
  }

  // Fallback for Orca's `<repoId>::<worktreePath>` workspace key convention.
  const sepIdx = workspaceId.indexOf('::')
  if (sepIdx > 0) {
    const repoId = workspaceId.slice(0, sepIdx)
    let repoName = repoId
    try {
      if (orca.host.has('project.list')) {
        const projRes = await orca.host.call('project.list')
        const proj = projRes?.projects?.find((p) => p.id === repoId)
        if (proj?.name) repoName = proj.name
      }
    } catch {
      // Optional enrichment.
    }
    return { repoId, repoName }
  }

  return null
}

async function readFocusedWorkspace(
  orca: OrcaWorkerApi
): Promise<PluginSnapshot['focusedWorkspace']> {
  try {
    const ctx = await orca.host.call('workspace.readContext')
    if (ctx && ctx.workspaceId) {
      const repo = await resolveRepoForWorkspace(orca, ctx.workspaceId)
      return {
        workspaceId: ctx.workspaceId,
        displayName: ctx.displayName,
        branch: ctx.branch,
        ...(repo ? { repoId: repo.repoId, repoName: repo.repoName } : {})
      }
    }
  } catch {
    // Focused workspace is optional.
  }
  return null
}

function resolveEffectiveRoute(
  harnessId: string,
  workspaceId: string | null | undefined,
  repoId: string | null | undefined,
  globalRoutes: Record<string, HarnessRoute>,
  repoRoutes: Record<string, Record<string, HarnessRoute>>,
  workspaceRoutes: Record<string, Record<string, HarnessRoute>>
): { route: HarnessRoute; scope: RouteScope } | null {
  const def = findHarnessDefinition(harnessId)
  const canonicalId = def ? def.id : harnessId.trim().toLowerCase()
  if (workspaceId && workspaceRoutes[workspaceId]?.[canonicalId]) {
    return { route: workspaceRoutes[workspaceId][canonicalId], scope: 'workspace' }
  }
  if (repoId && repoRoutes[repoId]?.[canonicalId]) {
    return { route: repoRoutes[repoId][canonicalId], scope: 'repo' }
  }
  if (globalRoutes[canonicalId]) {
    return { route: globalRoutes[canonicalId], scope: 'global' }
  }
  return null
}

async function updateStatusBar(
  orca: OrcaWorkerApi,
  snapshot: PluginSnapshot
): Promise<void> {
  const onlineEngines = snapshot.engines.filter((e) => e.online).length
  const activeScopesByHarness = new Map<string, RouteScope>()
  for (const [id, r] of Object.entries(snapshot.globalRoutes)) {
    if (r.mode === 'local' && Boolean(r.modelId)) activeScopesByHarness.set(id, 'global')
  }
  const repoId = snapshot.focusedWorkspace?.repoId
  if (repoId) {
    for (const [id, r] of Object.entries(snapshot.repoRoutes[repoId] ?? {})) {
      if (r.mode === 'local' && Boolean(r.modelId)) activeScopesByHarness.set(id, 'repo')
    }
  }
  const wsId = snapshot.focusedWorkspace?.workspaceId
  if (wsId) {
    for (const [id, r] of Object.entries(snapshot.workspaceRoutes[wsId] ?? {})) {
      if (r.mode === 'local' && Boolean(r.modelId)) activeScopesByHarness.set(id, 'workspace')
    }
  }
  const totalActive = activeScopesByHarness.size
  const activeScopes = new Set(activeScopesByHarness.values())
  const primaryScopeLabel = activeScopes.has('workspace')
    ? 'Worktree'
    : activeScopes.has('repo')
      ? 'Repo'
      : activeScopes.has('global')
        ? 'Global'
        : null
  const scopeList = [
    ...(activeScopes.has('workspace') ? ['Worktree'] : []),
    ...(activeScopes.has('repo') ? ['Repo'] : []),
    ...(activeScopes.has('global') ? ['Global'] : [])
  ]

  const text =
    totalActive > 0
      ? `Switchboard: ${totalActive} active${primaryScopeLabel ? ` (${primaryScopeLabel})` : ''}`
      : onlineEngines > 0
        ? `Switchboard: ${onlineEngines} up`
        : 'Switchboard'

  const tooltip =
    totalActive > 0
      ? `${totalActive} local harness route(s) active [${scopeList.join(', ')}] · ${onlineEngines} engine(s) online`
      : `${onlineEngines} local inference engine(s) online · All harnesses using Cloud/Default`

  try {
    await orca.host.call('statusBar.update', {
      id: 'harness-switchboard-status',
      text,
      tone: totalActive > 0 ? 'accent' : onlineEngines > 0 ? 'success' : 'neutral',
      tooltip
    })
  } catch {
    // Ignore when statusBar is unavailable (e.g. older host or headless tests without statusBar).
  }
}

async function withSecretOnlyAuth(
  orca: OrcaWorkerApi,
  engine: EngineConfig
): Promise<EngineConfig> {
  const secretKey = await loadEngineSecret(orca, engine.id)
  if (secretKey) {
    return { ...engine, apiKey: secretKey, hasSecretKey: true }
  }
  return engine
}

async function withResolvedEngineAuth(
  orca: OrcaWorkerApi,
  engine: EngineConfig
): Promise<EngineConfig> {
  const secretKey = await loadEngineSecret(orca, engine.id)
  if (secretKey) {
    return { ...engine, apiKey: secretKey, hasSecretKey: true }
  }
  const auth = await resolveProviderAuth(engine, getHomeDir())
  if (auth.apiKey) {
    return { ...engine, apiKey: auth.apiKey }
  }
  const builtInDefault = DEFAULT_ENGINES.find((d) => d.id === engine.id)?.apiKey
  if (builtInDefault) {
    return { ...engine, apiKey: builtInDefault }
  }
  return engine
}

let activeBridge: AnthropicOpenAiBridge | null = null

function getCurrentBridgeStatus(): BridgeStatus {
  return activeBridge ? activeBridge.getStatus() : { ...EMPTY_BRIDGE_STATUS }
}

async function buildBridgeTargets(
  orca: OrcaWorkerApi,
  primaryBase: EngineConfig,
  engines: readonly EngineConfig[],
  fallbackPolicy: FallbackPolicy
): Promise<BridgeUpstreamTarget[]> {
  const primaryResolved = await withResolvedEngineAuth(orca, primaryBase)
  const targets: BridgeUpstreamTarget[] = [
    { engine: primaryResolved, apiKey: primaryResolved.apiKey }
  ]
  if (
    fallbackPolicy.mode === 'backup-engine' &&
    fallbackPolicy.backupEngineId &&
    fallbackPolicy.backupEngineId !== primaryBase.id
  ) {
    const backupBase = engines.find(
      (e) => e.id === fallbackPolicy.backupEngineId && e.enabled && e.apiSupport !== 'anthropic'
    )
    if (backupBase) {
      const backupResolved = await withResolvedEngineAuth(orca, backupBase)
      targets.push({
        engine: backupResolved,
        apiKey: backupResolved.apiKey,
        ...(fallbackPolicy.backupModelId.trim()
          ? { model: fallbackPolicy.backupModelId.trim() }
          : {})
      })
    }
  }
  return targets
}

async function buildSnapshot(
  orca: OrcaWorkerApi,
  options?: { probe?: boolean }
): Promise<PluginSnapshot> {
  const [
    engines,
    globalRoutes,
    repoRoutes,
    workspaceRoutes,
    presets,
    syncMeta,
    favorites,
    hidden,
    fallbackPolicy,
    focusedWorkspace
  ] = await Promise.all([
    loadEngines(orca),
    loadGlobalRoutes(orca),
    loadRepoRoutes(orca),
    loadWorkspaceRoutes(orca),
    loadPresets(orca),
    loadSyncMeta(orca),
    loadFavorites(orca),
    loadHidden(orca),
    loadFallbackPolicy(orca),
    readFocusedWorkspace(orca)
  ])

  const secretEngineIds = new Set(engines.filter((e) => e.hasSecretKey).map((e) => e.id))
  let statuses: EngineStatus[]
  let lastProbedAt: number | null

  if (options?.probe) {
    const timeoutMs = await getProbeTimeout(orca)
    const enginesWithAuth = await Promise.all(
      engines.map((e) => withSecretOnlyAuth(orca, e))
    )
    const rawStatuses = await probeAllEngines(enginesWithAuth, timeoutMs, {
      fetchImpl: testDeps?.fetchImpl,
      homeDir: getHomeDir()
    })
    statuses = sanitizeStatusesForPublic(rawStatuses, secretEngineIds)
    lastProbedAt = Date.now()
    await saveCachedStatuses(orca, statuses, lastProbedAt)
  } else {
    const cached = await loadCachedStatuses(orca, engines)
    statuses = sanitizeStatusesForPublic(cached.statuses, secretEngineIds)
    lastProbedAt = cached.lastProbedAt
  }

  const [configFiles, harnessInstalls] = await Promise.all([
    inspectConfigFiles(syncMeta, getHomeDir(), BUILT_IN_HARNESSES),
    inspectAllHarnessInstalls(
      {
        ...(focusedWorkspace?.repoId ? { repoId: focusedWorkspace.repoId } : {}),
        ...(focusedWorkspace?.workspaceId ? { workspaceId: focusedWorkspace.workspaceId } : {})
      },
      { homeDir: getHomeDir(), pathEnv: testDeps?.pathEnv },
      BUILT_IN_HARNESSES
    )
  ])

  const snapshot: PluginSnapshot = {
    engines: statuses,
    harnesses: BUILT_IN_HARNESSES.map((h) => ({ ...h })),
    harnessInstalls,
    globalRoutes,
    repoRoutes,
    workspaceRoutes,
    presets,
    bridge: getCurrentBridgeStatus(),
    configFiles,
    favorites,
    hidden,
    fallbackPolicy,
    focusedWorkspace,
    lastProbedAt
  }

  await updateStatusBar(orca, snapshot)
  return snapshot
}

async function publishLocalCatalogToBots(
  orca: OrcaWorkerApi,
  requestedHarnessIds?: string[]
): Promise<{ harnesses: string[]; modelCount: number; errors: string[]; snapshot: PluginSnapshot }> {
  const [engines, hidden, syncMeta, defaultContextLength] = await Promise.all([
    loadEngines(orca),
    loadHidden(orca),
    loadSyncMeta(orca),
    getDefaultContextLength(orca)
  ])

  let cached = await loadCachedStatuses(orca, engines)
  const hasAnyModels = cached.statuses.some((s) => s.models.length > 0)
  if (!hasAnyModels) {
    const timeoutMs = await getProbeTimeout(orca)
    const enginesWithAuth = await Promise.all(
      engines.map((e) => withSecretOnlyAuth(orca, e))
    )
    const probed = await probeAllEngines(enginesWithAuth, timeoutMs, {
      fetchImpl: testDeps?.fetchImpl,
      homeDir: getHomeDir()
    })
    const secretIds = new Set(engines.filter((e) => e.hasSecretKey).map((e) => e.id))
    const safeProbed = sanitizeStatusesForPublic(probed, secretIds)
    await saveCachedStatuses(orca, safeProbed, Date.now())
    cached = { statuses: safeProbed, lastProbedAt: Date.now() }
  }

  const catalogEntries: CatalogEngineEntry[] = []
  for (const status of cached.statuses) {
    if (!status.engine.enabled) continue
    if (hidden.engines.includes(status.engine.id)) continue
    const visibleModels = status.models.filter(
      (m) =>
        !hidden.models.includes(modelFavoriteKey(status.engine.id, m.id)) &&
        !hidden.models.includes(m.id)
    )
    if (visibleModels.length === 0) continue
    const resolvedEngine = await withResolvedEngineAuth(orca, status.engine)
    catalogEntries.push({ engine: resolvedEngine, models: visibleModels })
  }

  const totalModels = catalogEntries.reduce((sum, e) => sum + e.models.length, 0)
  if (totalModels === 0) {
    const snapshot = await buildSnapshot(orca, { probe: false })
    return {
      harnesses: [],
      modelCount: 0,
      errors: ['No local models discovered yet. Start an inference engine and refresh first.'],
      snapshot
    }
  }

  const defaultTargets = BUILT_IN_HARNESSES.filter((h) => h.supportsBotCatalog).map((h) => h.id)
  const targetIds =
    requestedHarnessIds && requestedHarnessIds.length > 0
      ? requestedHarnessIds
          .map((id) => findHarnessDefinition(id)?.id ?? id.trim().toLowerCase())
          .filter((id) => findHarnessDefinition(id)?.supportsBotCatalog)
      : defaultTargets

  const publishedHarnesses: string[] = []
  const errors: string[] = []
  const writtenMetaByPath = new Map<string, SyncMetadata>()
  const homeDir = getHomeDir()

  for (const harnessId of targetIds) {
    const configPath = resolveConfigPath(harnessId, homeDir)
    const alreadyWritten = writtenMetaByPath.get(configPath)
    if (alreadyWritten) {
      // Shared config file (e.g. opencode & opencode2) — avoid double-writing the same file.
      syncMeta[harnessId] = {
        ...(syncMeta[harnessId] ?? {}),
        catalogSyncedAt: alreadyWritten.catalogSyncedAt,
        catalogModelCount: alreadyWritten.catalogModelCount
      }
      publishedHarnesses.push(harnessId)
      continue
    }
    try {
      const res = await publishBotCatalogToConfigFile(
        harnessId,
        catalogEntries,
        defaultContextLength,
        homeDir,
        syncMeta[harnessId]
      )
      writtenMetaByPath.set(res.path, res.metadata)
      syncMeta[harnessId] = res.metadata
      publishedHarnesses.push(harnessId)
    } catch (err) {
      errors.push(`${harnessId}: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  // Keep opencode and opencode2 sync metadata in sync when only one was explicitly targeted.
  if (syncMeta.opencode?.catalogSyncedAt && !publishedHarnesses.includes('opencode2')) {
    syncMeta.opencode2 = {
      ...(syncMeta.opencode2 ?? {}),
      catalogSyncedAt: syncMeta.opencode.catalogSyncedAt,
      catalogModelCount: syncMeta.opencode.catalogModelCount
    }
  } else if (syncMeta.opencode2?.catalogSyncedAt && !publishedHarnesses.includes('opencode')) {
    syncMeta.opencode = {
      ...(syncMeta.opencode ?? {}),
      catalogSyncedAt: syncMeta.opencode2.catalogSyncedAt,
      catalogModelCount: syncMeta.opencode2.catalogModelCount
    }
  }

  await saveSyncMeta(orca, syncMeta)
  const snapshot = await buildSnapshot(orca, { probe: false })
  broadcast(orca, snapshot)
  return { harnesses: publishedHarnesses, modelCount: totalModels, errors, snapshot }
}

function broadcast(orca: OrcaWorkerApi, snapshot: PluginSnapshot): void {
  orca.panels.post('state.changed', toJsonValue(snapshot) as unknown as PluginSnapshot)
}

function prependScopedPath(
  env: Record<string, string>,
  scopedBinDirs: readonly string[]
): Record<string, string> {
  if (scopedBinDirs.length === 0) return env
  const sep = process.platform === 'win32' ? ';' : ':'
  const existingPath = env.PATH ?? process.env.PATH ?? ''
  const nextPath = existingPath
    ? `${scopedBinDirs.join(sep)}${sep}${existingPath}`
    : scopedBinDirs.join(sep)
  return { ...env, PATH: nextPath }
}

export default function activate(orca: OrcaWorkerApi): { dispose(): void } {
  const bridge = new AnthropicOpenAiBridge()
  activeBridge = bridge

  async function syncActiveBridgeTargets(orcaInstance: OrcaWorkerApi): Promise<void> {
    const status = bridge.getStatus()
    if (!status.running) return
    const [engines, fallbackPolicy] = await Promise.all([
      loadEngines(orcaInstance),
      loadFallbackPolicy(orcaInstance)
    ])
    const targetId = status.targetEngineId
    const primaryBase = targetId ? engines.find((e) => e.id === targetId) : undefined
    if (!primaryBase || !primaryBase.enabled || primaryBase.apiSupport === 'anthropic') {
      await bridge.stop()
      return
    }
    const targets = await buildBridgeTargets(orcaInstance, primaryBase, engines, fallbackPolicy)
    await bridge.start(targets)
  }

  // 1. Intercept agent launches in Orca and apply active local routing cleanly
  //    (3-tier scope: Worktree -> Repo -> Global, optional health-aware offline fallback,
  //    opt-in localhost Anthropic<->OpenAI bridge for Claude Code, and scoped PATH injection).
  orca.hooks.on('agent.launch.before', async (event, next) => {
    const [engines, globalRoutes, repoRoutes, workspaceRoutes, fallbackPolicy, repoInfo] =
      await Promise.all([
        loadEngines(orca),
        loadGlobalRoutes(orca),
        loadRepoRoutes(orca),
        loadWorkspaceRoutes(orca),
        loadFallbackPolicy(orca),
        resolveRepoForWorkspace(orca, event.workspaceId)
      ])

    const scopedBinDirs = await resolveScopedBinDirsForLaunch(
      event.agent,
      { workspaceId: event.workspaceId, repoId: repoInfo?.repoId },
      getHomeDir()
    )
    const baseEnv = prependScopedPath(event.env, scopedBinDirs)

    const resolved = resolveEffectiveRoute(
      event.agent,
      event.workspaceId,
      repoInfo?.repoId,
      globalRoutes,
      repoRoutes,
      workspaceRoutes
    )
    if (!resolved || resolved.route.mode !== 'local' || !resolved.route.modelId) {
      return scopedBinDirs.length > 0 ? next({ ...event, env: baseEnv }) : next(event)
    }

    let activeRoute = resolved.route
    const baseEngine = engines.find((e) => e.id === activeRoute.engineId)
    if (!baseEngine) {
      orca.log(
        `Skipping local route for ${event.agent}: engine '${activeRoute.engineId}' not found`
      )
      return scopedBinDirs.length > 0 ? next({ ...event, env: baseEnv }) : next(event)
    }
    let engine = await withResolvedEngineAuth(orca, baseEngine)

    const def = findHarnessDefinition(event.agent)
    const canonicalId = def ? def.id : event.agent.trim().toLowerCase()
    const harnessLabel = def?.name ?? event.agent

    // Health-aware pre-flight fallback when configured (cloud or backup-engine).
    if (fallbackPolicy.mode !== 'strict') {
      const probeBudgetMs = Math.min(
        fallbackPolicy.timeoutMs,
        fallbackPolicy.mode === 'backup-engine' ? 750 : 1400
      )
      const reach = await checkEngineReachable(engine, probeBudgetMs, {
        fetchImpl: testDeps?.fetchImpl,
        homeDir: getHomeDir()
      })
      if (!reach.online) {
        if (
          fallbackPolicy.mode === 'backup-engine' &&
          fallbackPolicy.backupEngineId &&
          fallbackPolicy.backupEngineId !== engine.id
        ) {
          const backupBase = engines.find((e) => e.id === fallbackPolicy.backupEngineId)
          if (backupBase) {
            const backupResolved = await withResolvedEngineAuth(orca, backupBase)
            const backupReach = await checkEngineReachable(
              backupResolved,
              probeBudgetMs,
              { fetchImpl: testDeps?.fetchImpl, homeDir: getHomeDir() }
            )
            if (backupReach.online) {
              const backupModelId =
                fallbackPolicy.backupModelId ||
                backupReach.models[0]?.id ||
                activeRoute.modelId
              const msg = `${harnessLabel}: ${engine.name} offline — fell back to ${backupResolved.name} (${backupModelId}).`
              orca.log(msg)
              void orca.host
                .call('notifications.show', { title: 'Harness Switchboard', body: msg })
                .catch(() => {})
              engine = backupResolved
              activeRoute = {
                ...activeRoute,
                engineId: backupResolved.id,
                modelId: backupModelId
              }
            } else {
              const msg = `${harnessLabel}: ${engine.name} and backup ${backupResolved.name} offline — fell back to Cloud / Default.`
              orca.log(msg)
              void orca.host
                .call('notifications.show', { title: 'Harness Switchboard', body: msg })
                .catch(() => {})
              return scopedBinDirs.length > 0 ? next({ ...event, env: baseEnv }) : next(event)
            }
          } else {
            const msg = `${harnessLabel}: ${engine.name} offline (backup engine '${fallbackPolicy.backupEngineId}' not found) — fell back to Cloud / Default.`
            orca.log(msg)
            void orca.host
              .call('notifications.show', { title: 'Harness Switchboard', body: msg })
              .catch(() => {})
            return scopedBinDirs.length > 0 ? next({ ...event, env: baseEnv }) : next(event)
          }
        } else {
          const msg = `${harnessLabel}: ${engine.name} offline — fell back to Cloud / Default.`
          orca.log(msg)
          void orca.host
            .call('notifications.show', { title: 'Harness Switchboard', body: msg })
            .catch(() => {})
          return scopedBinDirs.length > 0 ? next({ ...event, env: baseEnv }) : next(event)
        }
      }
    }

    // If opt-in localhost Anthropic<->OpenAI bridge is running for this engine, route Claude Code through it
    // using the bridge's per-start random bearer token (so Claude Code never needs the raw upstream API key).
    const bridgeStatus = bridge.getStatus()
    const bridgeToken = bridge.getAuthToken()
    if (
      canonicalId === 'claude' &&
      bridgeStatus.running &&
      bridgeStatus.url &&
      bridgeToken &&
      bridgeStatus.targetEngineId === engine.id
    ) {
      engine = {
        ...engine,
        baseUrl: bridgeStatus.url,
        apiSupport: 'anthropic',
        apiKey: bridgeToken
      }
    }

    // Respect autoSyncConfigFiles (default false): never implicitly write ~/.pi/agent/models.json
    // or ~/.omp/agent/models.json during launch unless the user explicitly opted in.
    if ((canonicalId === 'pi' || canonicalId === 'omp') && (await getAutoSyncSetting(orca))) {
      try {
        const { metadata } = await syncHarnessConfigFile(canonicalId, engine, activeRoute, getHomeDir())
        const syncMeta = await loadSyncMeta(orca)
        syncMeta[canonicalId] = {
          ...(syncMeta[canonicalId] ?? {}),
          ...metadata
        }
        await saveSyncMeta(orca, syncMeta)
      } catch (err) {
        orca.log(`Could not auto-sync ${canonicalId} models.json: ${String(err)}`)
      }
    }

    const patch = await applyLaunchRoute(
      event.agent,
      event.command,
      baseEnv,
      engine,
      activeRoute,
      { overlayDir: testDeps?.overlayDir }
    )
    orca.log(
      `Routed ${event.agent} -> ${engine.name} (${activeRoute.modelId}) [${resolved.scope}]`
    )
    return next({
      ...event,
      command: patch.command,
      env: patch.env
    })
  })

  // 2. Panel RPC handlers
  orca.panels.handle('state.get', async (input) => {
    return buildSnapshot(orca, { probe: Boolean(input?.probe) })
  })

  orca.panels.handle('engines.probe', async () => {
    const snapshot = await buildSnapshot(orca, { probe: true })
    broadcast(orca, snapshot)
    return snapshot
  })

  orca.panels.handle('engines.discover', async ({ engineId }) => {
    const engines = await loadEngines(orca)
    const target = engines.find((e) => e.id === engineId)
    if (!target) {
      const err = new Error(`Engine '${engineId}' not found`) as Error & { code?: string }
      err.code = 'invalid_params'
      throw err
    }

    const timeoutMs = await getProbeTimeout(orca)
    const targetWithAuth = await withSecretOnlyAuth(orca, target)
    const freshRaw = await probeEngine(targetWithAuth, timeoutMs, {
      fetchImpl: testDeps?.fetchImpl,
      homeDir: getHomeDir()
    })
    const secretIds = new Set(engines.filter((e) => e.hasSecretKey).map((e) => e.id))
    const freshStatus = sanitizeStatusesForPublic([freshRaw], secretIds)[0]

    const cached = await loadCachedStatuses(orca, engines)
    const nextStatuses = cached.statuses.map((s) =>
      s.engine.id === engineId ? freshStatus : s
    )
    const now = Date.now()
    await saveCachedStatuses(orca, nextStatuses, now)

    const snapshot = await buildSnapshot(orca, { probe: false })
    broadcast(orca, snapshot)
    return { status: freshStatus, snapshot }
  })

  orca.panels.handle('engines.upsert', async (input) => {
    const engines = await loadEngines(orca)
    const cleanUrl = normalizeBaseUrl(input.baseUrl)
    if (!cleanUrl || !/^https?:\/\//i.test(cleanUrl)) {
      const err = new Error('Engine URL must start with http:// or https://') as Error & {
        code?: string
      }
      err.code = 'invalid_params'
      throw err
    }

    const slug = (input.id?.trim() || input.name.trim())
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, '-')
      .replace(/^-+|-+$/g, '')
    const id = slug || `custom-${Date.now()}`
    const existingIdx = engines.findIndex((e) => e.id === id)
    const builtIn = DEFAULT_ENGINES.some((d) => d.id === id)

    // Store any supplied API key strictly in encrypted orca.secrets (never in plain storage).
    if (typeof input.apiKey === 'string' && input.apiKey.trim()) {
      await saveEngineSecret(orca, id, input.apiKey.trim())
    }
    const hasSecret = Boolean(await loadEngineSecret(orca, id))

    const updated: EngineConfig = sanitizeEngineForPublic(
      {
        id,
        name: input.name.trim() || id,
        kind: input.kind,
        baseUrl: cleanUrl,
        apiSupport: input.apiSupport,
        enabled: input.enabled ?? true,
        ...(builtIn ? { builtIn: true } : {})
      },
      hasSecret
    )

    if (existingIdx >= 0) {
      engines[existingIdx] = updated
    } else {
      engines.push(updated)
    }

    await saveEngines(orca, engines)
    await syncActiveBridgeTargets(orca)
    const snapshot = await buildSnapshot(orca, { probe: true })
    broadcast(orca, snapshot)
    return snapshot
  })

  orca.panels.handle('engines.remove', async ({ id }) => {
    const engines = await loadEngines(orca)
    const preset = DEFAULT_ENGINES.find((d) => d.id === id)
    await saveEngineSecret(orca, id, null)
    const nextEngines = preset
      ? engines.map((e) => (e.id === id ? sanitizeEngineForPublic(preset, false) : e))
      : engines.filter((e) => e.id !== id)

    await saveEngines(orca, nextEngines)
    await syncActiveBridgeTargets(orca)
    const snapshot = await buildSnapshot(orca, { probe: false })
    broadcast(orca, snapshot)
    return snapshot
  })

  orca.panels.handle('engines.setSecret', async ({ engineId, apiKey }) => {
    const engines = await loadEngines(orca)
    const target = engines.find((e) => e.id === engineId)
    if (!target) {
      const err = new Error(`Engine '${engineId}' not found`) as Error & { code?: string }
      err.code = 'invalid_params'
      throw err
    }
    await saveEngineSecret(orca, engineId, apiKey)
    await syncActiveBridgeTargets(orca)
    const snapshot = await buildSnapshot(orca, { probe: true })
    broadcast(orca, snapshot)
    return snapshot
  })

  orca.panels.handle('engines.loadModel', async ({ engineId, modelId }) => {
    const engines = await loadEngines(orca)
    const target = engines.find((e) => e.id === engineId)
    if (!target || !modelId.trim()) {
      const err = new Error(`Engine '${engineId}' or model '${modelId}' invalid`) as Error & {
        code?: string
      }
      err.code = 'invalid_params'
      throw err
    }
    const resolved = await withResolvedEngineAuth(orca, target)
    const res = await loadEngineModel(resolved, modelId.trim(), 15000, {
      fetchImpl: testDeps?.fetchImpl,
      homeDir: getHomeDir()
    })
    const snapshot = await buildSnapshot(orca, { probe: true })
    broadcast(orca, snapshot)
    return { ...res, snapshot }
  })

  orca.panels.handle('engines.unloadModel', async ({ engineId, modelId }) => {
    const engines = await loadEngines(orca)
    const target = engines.find((e) => e.id === engineId)
    if (!target || !modelId.trim()) {
      const err = new Error(`Engine '${engineId}' or model '${modelId}' invalid`) as Error & {
        code?: string
      }
      err.code = 'invalid_params'
      throw err
    }
    const resolved = await withResolvedEngineAuth(orca, target)
    const res = await unloadEngineModel(resolved, modelId.trim(), 10000, {
      fetchImpl: testDeps?.fetchImpl,
      homeDir: getHomeDir()
    })
    const snapshot = await buildSnapshot(orca, { probe: true })
    broadcast(orca, snapshot)
    return { ...res, snapshot }
  })

  orca.panels.handle('engines.smokeTest', async ({ engineId, modelId }) => {
    const engines = await loadEngines(orca)
    const target = engines.find((e) => e.id === engineId)
    if (!target) {
      const err = new Error(`Engine '${engineId}' not found`) as Error & { code?: string }
      err.code = 'invalid_params'
      throw err
    }
    const cached = await loadCachedStatuses(orca, engines)
    const models = cached.statuses.find((s) => s.engine.id === engineId)?.models ?? []
    const chosenModel =
      modelId?.trim() ||
      models.find((m) => m.loaded)?.id ||
      models.find((m) => m.source !== 'disk')?.id ||
      models[0]?.id ||
      'default'
    const resolved = await withResolvedEngineAuth(orca, target)
    return smokeTestEngine(resolved, chosenModel, 10000, {
      fetchImpl: testDeps?.fetchImpl,
      homeDir: getHomeDir()
    })
  })

  orca.panels.handle('presets.save', async ({ id, name, includeFallback }) => {
    const cleanName = name.trim()
    if (!cleanName) {
      const err = new Error('Preset name cannot be empty') as Error & { code?: string }
      err.code = 'invalid_params'
      throw err
    }
    const [presets, globalRoutes, fallbackPolicy] = await Promise.all([
      loadPresets(orca),
      loadGlobalRoutes(orca),
      loadFallbackPolicy(orca)
    ])
    const now = Date.now()
    const presetId =
      id?.trim() ||
      `${cleanName.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '') || 'preset'}-${now.toString(36)}`
    const idx = presets.findIndex((p) => p.id === presetId)
    const entry: SwitchboardPreset = {
      id: presetId,
      name: cleanName,
      routes: toJsonValue(globalRoutes) as unknown as Record<string, HarnessRoute>,
      ...(includeFallback ? { fallbackPolicy } : {}),
      createdAt: idx >= 0 ? presets[idx].createdAt : now,
      updatedAt: now
    }
    if (idx >= 0) presets[idx] = entry
    else presets.push(entry)
    await savePresets(orca, presets)
    const snapshot = await buildSnapshot(orca, { probe: false })
    broadcast(orca, snapshot)
    return snapshot
  })

  async function applyPresetById(
    presetId: string
  ): Promise<{ presetName: string; routeCount: number; snapshot: PluginSnapshot }> {
    const presets = await loadPresets(orca)
    const preset = presets.find((p) => p.id === presetId)
    if (!preset) {
      const err = new Error(`Preset '${presetId}' not found`) as Error & { code?: string }
      err.code = 'invalid_params'
      throw err
    }
    await saveGlobalRoutes(orca, preset.routes)
    if (preset.fallbackPolicy) {
      await saveFallbackPolicy(orca, preset.fallbackPolicy)
    }
    const snapshot = await buildSnapshot(orca, { probe: false })
    broadcast(orca, snapshot)
    const routeCount = Object.values(preset.routes).filter((r) => r.mode === 'local').length
    return { presetName: preset.name, routeCount, snapshot }
  }

  orca.panels.handle('presets.apply', async ({ id }) => {
    return applyPresetById(id)
  })

  orca.panels.handle('presets.rename', async ({ id, name }) => {
    const cleanName = name.trim()
    if (!cleanName) {
      const err = new Error('Preset name cannot be empty') as Error & { code?: string }
      err.code = 'invalid_params'
      throw err
    }
    const presets = await loadPresets(orca)
    const idx = presets.findIndex((p) => p.id === id)
    if (idx < 0) {
      const err = new Error(`Preset '${id}' not found`) as Error & { code?: string }
      err.code = 'invalid_params'
      throw err
    }
    presets[idx] = { ...presets[idx], name: cleanName, updatedAt: Date.now() }
    await savePresets(orca, presets)
    const snapshot = await buildSnapshot(orca, { probe: false })
    broadcast(orca, snapshot)
    return snapshot
  })

  orca.panels.handle('presets.delete', async ({ id }) => {
    const presets = await loadPresets(orca)
    const next = presets.filter((p) => p.id !== id)
    await savePresets(orca, next)
    const snapshot = await buildSnapshot(orca, { probe: false })
    broadcast(orca, snapshot)
    return snapshot
  })

  orca.panels.handle('bridge.configure', async ({ enabled, engineId }) => {
    if (!enabled) {
      const status = await bridge.stop()
      const snapshot = await buildSnapshot(orca, { probe: false })
      broadcast(orca, snapshot)
      return { bridge: status, snapshot }
    }
    const [engines, fallbackPolicy] = await Promise.all([
      loadEngines(orca),
      loadFallbackPolicy(orca)
    ])
    let primaryBase: EngineConfig | undefined
    if (engineId) {
      const explicit = engines.find((e) => e.id === engineId)
      if (explicit && explicit.apiSupport === 'anthropic') {
        const err = new Error('Target engine must support OpenAI /v1/chat/completions.') as Error & {
          code?: string
        }
        err.code = 'invalid_params'
        throw err
      }
      primaryBase = explicit
    } else {
      primaryBase = engines.find(
        (e) => e.enabled && (e.apiSupport === 'openai' || e.apiSupport === 'both')
      )
    }
    if (!primaryBase) {
      const err = new Error('No OpenAI-compatible engine found for the compatibility bridge.') as Error & {
        code?: string
      }
      err.code = 'invalid_params'
      throw err
    }
    const targets = await buildBridgeTargets(orca, primaryBase, engines, fallbackPolicy)
    const status = await bridge.start(targets)
    const snapshot = await buildSnapshot(orca, { probe: false })
    broadcast(orca, snapshot)
    return { bridge: status, snapshot }
  })

  orca.panels.handle('routes.set', async ({ harnessId, scope, repoId, workspaceId, route }) => {
    const def = findHarnessDefinition(harnessId)
    const canonicalId = def ? def.id : harnessId.trim().toLowerCase()

    if (scope === 'workspace') {
      if (!workspaceId) {
        const err = new Error('workspaceId is required for workspace-scoped routes') as Error & {
          code?: string
        }
        err.code = 'invalid_params'
        throw err
      }
      const wsRoutes = await loadWorkspaceRoutes(orca)
      const current = { ...(wsRoutes[workspaceId] ?? {}) }
      if (!route) {
        delete current[canonicalId]
      } else {
        current[canonicalId] = route
      }
      if (Object.keys(current).length === 0) {
        delete wsRoutes[workspaceId]
      } else {
        wsRoutes[workspaceId] = current
      }
      await saveWorkspaceRoutes(orca, wsRoutes)
    } else if (scope === 'repo') {
      if (!repoId) {
        const err = new Error('repoId is required for repo-scoped routes') as Error & {
          code?: string
        }
        err.code = 'invalid_params'
        throw err
      }
      const rRoutes = await loadRepoRoutes(orca)
      const current = { ...(rRoutes[repoId] ?? {}) }
      if (!route) {
        delete current[canonicalId]
      } else {
        current[canonicalId] = route
      }
      if (Object.keys(current).length === 0) {
        delete rRoutes[repoId]
      } else {
        rRoutes[repoId] = current
      }
      await saveRepoRoutes(orca, rRoutes)
    } else {
      const globalRoutes = await loadGlobalRoutes(orca)
      if (!route || route.mode === 'cloud') {
        delete globalRoutes[canonicalId]
      } else {
        globalRoutes[canonicalId] = route
      }
      await saveGlobalRoutes(orca, globalRoutes)

      // Optional auto-sync to hidden config file when enabled in settings.
      const autoSync = await getAutoSyncSetting(orca)
      if (autoSync) {
        const syncMeta = await loadSyncMeta(orca)
        if (route && route.mode === 'local' && route.modelId) {
          const engines = await loadEngines(orca)
          const baseEngine = engines.find((e) => e.id === route.engineId)
          if (baseEngine) {
            const engine = await withResolvedEngineAuth(orca, baseEngine)
            const { metadata } = await syncHarnessConfigFile(
              canonicalId,
              engine,
              route,
              getHomeDir()
            )
            syncMeta[canonicalId] = {
              ...(syncMeta[canonicalId] ?? {}),
              ...metadata
            }
            await saveSyncMeta(orca, syncMeta)
          }
        } else {
          await restoreHarnessConfigFile(canonicalId, getHomeDir())
          delete syncMeta[canonicalId]
          await saveSyncMeta(orca, syncMeta)
        }
      }
    }

    const snapshot = await buildSnapshot(orca, { probe: false })
    broadcast(orca, snapshot)
    return snapshot
  })

  orca.panels.handle('routes.resetAll', async (input) => {
    const scope = input?.scope ?? 'global'
    if (scope === 'workspace' && input?.workspaceId) {
      const wsRoutes = await loadWorkspaceRoutes(orca)
      delete wsRoutes[input.workspaceId]
      await saveWorkspaceRoutes(orca, wsRoutes)
    } else if (scope === 'repo' && input?.repoId) {
      const rRoutes = await loadRepoRoutes(orca)
      delete rRoutes[input.repoId]
      await saveRepoRoutes(orca, rRoutes)
    } else {
      await saveGlobalRoutes(orca, {})
    }
    const snapshot = await buildSnapshot(orca, { probe: false })
    broadcast(orca, snapshot)
    return snapshot
  })

  orca.panels.handle('fallback.set', async (input) => {
    const current = await loadFallbackPolicy(orca)
    const nextPolicy: FallbackPolicy = {
      mode: input.mode ? normalizeFallbackMode(input.mode) : current.mode,
      timeoutMs:
        typeof input.timeoutMs === 'number' && input.timeoutMs >= 150 && input.timeoutMs <= 3000
          ? Math.round(input.timeoutMs)
          : current.timeoutMs,
      backupEngineId:
        typeof input.backupEngineId === 'string'
          ? input.backupEngineId.trim()
          : current.backupEngineId,
      backupModelId:
        typeof input.backupModelId === 'string'
          ? input.backupModelId.trim()
          : current.backupModelId
    }
    await saveFallbackPolicy(orca, nextPolicy)
    await syncActiveBridgeTargets(orca)
    const snapshot = await buildSnapshot(orca, { probe: false })
    broadcast(orca, snapshot)
    return snapshot
  })

  orca.panels.handle('favorites.toggle', async ({ kind, id }) => {
    const cleanId = id.trim()
    if (!cleanId) {
      const err = new Error('Favorite id cannot be empty') as Error & { code?: string }
      err.code = 'invalid_params'
      throw err
    }
    const favs = await loadFavorites(orca)
    const bucketKey =
      kind === 'harness' ? 'harnesses' : kind === 'engine' ? 'engines' : 'models'
    const current = favs[bucketKey]
    const nextList = current.includes(cleanId)
      ? current.filter((item) => item !== cleanId)
      : [cleanId, ...current]
    const updated: FavoritesState = {
      ...favs,
      [bucketKey]: nextList
    }
    await saveFavorites(orca, updated)
    const snapshot = await buildSnapshot(orca, { probe: false })
    broadcast(orca, snapshot)
    return snapshot
  })

  orca.panels.handle('hidden.toggle', async ({ kind, id }) => {
    const cleanId = id.trim()
    if (!cleanId) {
      const err = new Error('Hidden id cannot be empty') as Error & { code?: string }
      err.code = 'invalid_params'
      throw err
    }
    const hidden = await loadHidden(orca)
    const bucketKey =
      kind === 'harness' ? 'harnesses' : kind === 'engine' ? 'engines' : 'models'
    const current = hidden[bucketKey]
    const nextList = current.includes(cleanId)
      ? current.filter((item) => item !== cleanId)
      : [cleanId, ...current]
    const updated: HiddenState = {
      ...hidden,
      [bucketKey]: nextList
    }
    await saveHidden(orca, updated)
    const snapshot = await buildSnapshot(orca, { probe: false })
    broadcast(orca, snapshot)
    return snapshot
  })

  orca.panels.handle('config.sync', async ({ harnessId, workspaceId, repoId }) => {
    const def = findHarnessDefinition(harnessId)
    const canonicalId = def ? def.id : harnessId.trim().toLowerCase()
    const [engines, globalRoutes, repoRoutes, workspaceRoutes, syncMeta, repoInfo] =
      await Promise.all([
        loadEngines(orca),
        loadGlobalRoutes(orca),
        loadRepoRoutes(orca),
        loadWorkspaceRoutes(orca),
        loadSyncMeta(orca),
        repoId ? Promise.resolve({ repoId, repoName: repoId }) : resolveRepoForWorkspace(orca, workspaceId)
      ])

    const resolved = resolveEffectiveRoute(
      canonicalId,
      workspaceId,
      repoId ?? repoInfo?.repoId,
      globalRoutes,
      repoRoutes,
      workspaceRoutes
    )
    const route = resolved?.route ?? null
    if (!route || route.mode !== 'local' || !route.modelId) {
      const err = new Error(
        `No local model selected for ${def?.name ?? canonicalId}. Pick an engine and model first.`
      ) as Error & { code?: string }
      err.code = 'invalid_params'
      throw err
    }

    const baseEngine = engines.find((e) => e.id === route.engineId)
    if (!baseEngine) {
      const err = new Error(`Engine '${route.engineId}' not found`) as Error & { code?: string }
      err.code = 'invalid_params'
      throw err
    }
    const engine = await withResolvedEngineAuth(orca, baseEngine)

    const { path: filePath, metadata } = await syncHarnessConfigFile(
      canonicalId,
      engine,
      route,
      getHomeDir()
    )
    syncMeta[canonicalId] = {
      ...(syncMeta[canonicalId] ?? {}),
      ...metadata
    }
    await saveSyncMeta(orca, syncMeta)

    const snapshot = await buildSnapshot(orca, { probe: false })
    broadcast(orca, snapshot)
    const configFile = snapshot.configFiles.find((f) => f.harnessId === canonicalId) ?? {
      harnessId: canonicalId,
      harnessName: def?.name ?? canonicalId,
      path: filePath,
      exists: true,
      hasBackup: false,
      lastSyncedAt: metadata.lastSyncedAt ?? null,
      lastSyncedModel: metadata.lastSyncedModel ?? null,
      lastSyncedEngine: metadata.lastSyncedEngine ?? null,
      format: def?.configFormat ?? 'json'
    }

    return {
      result: {
        ok: true,
        harnessId: canonicalId,
        path: filePath,
        action: 'synced',
        message: `Synced ${def?.name ?? canonicalId} to ${engine.name} (${route.modelId}).`,
        configFile
      },
      snapshot
    }
  })

  orca.panels.handle('config.restore', async ({ harnessId }) => {
    const def = findHarnessDefinition(harnessId)
    const canonicalId = def ? def.id : harnessId.trim().toLowerCase()
    const syncMeta = await loadSyncMeta(orca)
    const restored = await restoreHarnessConfigFile(canonicalId, getHomeDir())
    delete syncMeta[canonicalId]
    // Clear sibling metadata for harnesses sharing the same config file (opencode <-> opencode2).
    if (canonicalId === 'opencode') delete syncMeta.opencode2
    if (canonicalId === 'opencode2') delete syncMeta.opencode
    await saveSyncMeta(orca, syncMeta)

    const snapshot = await buildSnapshot(orca, { probe: false })
    broadcast(orca, snapshot)
    const configFile = snapshot.configFiles.find((f) => f.harnessId === canonicalId) ?? {
      harnessId: canonicalId,
      harnessName: def?.name ?? canonicalId,
      path: restored.path,
      exists: false,
      hasBackup: false,
      lastSyncedAt: null,
      lastSyncedModel: null,
      lastSyncedEngine: null,
      format: def?.configFormat ?? 'json'
    }

    return {
      result: {
        ok: true,
        harnessId: canonicalId,
        path: restored.path,
        action: restored.action,
        message: restored.message,
        configFile
      },
      snapshot
    }
  })

  orca.panels.handle('config.syncAll', async () => {
    const [engines, globalRoutes, syncMeta] = await Promise.all([
      loadEngines(orca),
      loadGlobalRoutes(orca),
      loadSyncMeta(orca)
    ])
    let count = 0
    const errors: string[] = []

    for (const [harnessId, route] of Object.entries(globalRoutes)) {
      if (route.mode !== 'local' || !route.modelId) continue
      const baseEngine = engines.find((e) => e.id === route.engineId)
      if (!baseEngine) {
        errors.push(`${harnessId}: engine '${route.engineId}' not found`)
        continue
      }
      try {
        const engine = await withResolvedEngineAuth(orca, baseEngine)
        const { metadata } = await syncHarnessConfigFile(harnessId, engine, route, getHomeDir())
        syncMeta[harnessId] = {
          ...(syncMeta[harnessId] ?? {}),
          ...metadata
        }
        count += 1
      } catch (err) {
        errors.push(`${harnessId}: ${err instanceof Error ? err.message : String(err)}`)
      }
    }

    await saveSyncMeta(orca, syncMeta)
    const snapshot = await buildSnapshot(orca, { probe: false })
    broadcast(orca, snapshot)
    return { count, errors, snapshot }
  })

  orca.panels.handle('config.restoreAll', async () => {
    const syncMeta = await loadSyncMeta(orca)
    const files = await inspectConfigFiles(syncMeta, getHomeDir(), BUILT_IN_HARNESSES)
    let count = 0
    const errors: string[] = []
    const restoredPaths = new Set<string>()

    for (const file of files) {
      if (!file.hasBackup && !syncMeta[file.harnessId]) continue
      if (restoredPaths.has(file.path)) {
        delete syncMeta[file.harnessId]
        continue
      }
      try {
        await restoreHarnessConfigFile(file.harnessId, getHomeDir())
        restoredPaths.add(file.path)
        delete syncMeta[file.harnessId]
        count += 1
      } catch (err) {
        errors.push(`${file.harnessId}: ${err instanceof Error ? err.message : String(err)}`)
      }
    }
    for (const file of files) {
      if (restoredPaths.has(file.path)) {
        delete syncMeta[file.harnessId]
      }
    }

    await saveSyncMeta(orca, syncMeta)
    const snapshot = await buildSnapshot(orca, { probe: false })
    broadcast(orca, snapshot)
    return { count, errors, snapshot }
  })

  orca.panels.handle('bots.publishCatalog', async (input) => {
    return publishLocalCatalogToBots(orca, input?.harnessIds)
  })

  orca.panels.handle(
    'harnesses.install',
    async ({ harnessId, scope, repoId, workspaceId, version, confirmed }) => {
      const def = findHarnessDefinition(harnessId)
      if (!def) {
        const err = new Error(`Unknown harness '${harnessId}'`) as Error & { code?: string }
        err.code = 'invalid_params'
        throw err
      }
      if (scope !== 'repo' && scope !== 'workspace') {
        const err = new Error(
          'In-plugin installation is restricted to Repo or Worktree scopes. For global installs, copy and run the official command in your terminal.'
        ) as Error & { code?: string }
        err.code = 'invalid_params'
        throw err
      }
      if (confirmed !== true) {
        const err = new Error(
          'Explicit user confirmation is required before installing a scoped harness package.'
        ) as Error & { code?: string }
        err.code = 'invalid_params'
        throw err
      }

      const focused = await readFocusedWorkspace(orca)
      const scopeId =
        scope === 'repo' ? (repoId ?? focused?.repoId) : (workspaceId ?? focused?.workspaceId)
      if (!scopeId) {
        const err = new Error(`No active ${scope} selected for scoped harness installation.`) as Error & {
          code?: string
        }
        err.code = 'invalid_params'
        throw err
      }

      const res = await installScopedHarnessCli(def.id, scope, scopeId, {
        homeDir: getHomeDir(),
        pathEnv: testDeps?.pathEnv,
        runCommandImpl: testDeps?.runCommandImpl,
        version,
        confirmed: true
      })

      const snapshot = await buildSnapshot(orca, { probe: false })
      broadcast(orca, snapshot)
      const status = snapshot.harnessInstalls[def.id]
      void orca.host
        .call('notifications.show', { title: 'Harness Switchboard', body: res.message })
        .catch(() => {})

      return {
        ok: true,
        harnessId: def.id,
        scope: res.effectiveScope,
        command: res.command,
        message: res.message,
        status,
        snapshot
      }
    }
  )

  orca.panels.handle('harnesses.uninstall', async ({ harnessId, scope, repoId, workspaceId }) => {
    const def = findHarnessDefinition(harnessId)
    if (!def) {
      const err = new Error(`Unknown harness '${harnessId}'`) as Error & { code?: string }
      err.code = 'invalid_params'
      throw err
    }
    if (scope !== 'repo' && scope !== 'workspace') {
      const err = new Error(
        'Only Repo- or Worktree-scoped harness installs can be removed by the plugin.'
      ) as Error & { code?: string }
      err.code = 'invalid_params'
      throw err
    }

    const focused = await readFocusedWorkspace(orca)
    const scopeId =
      scope === 'repo' ? (repoId ?? focused?.repoId) : (workspaceId ?? focused?.workspaceId)
    if (!scopeId) {
      const err = new Error(`No active ${scope} selected to uninstall from.`) as Error & {
        code?: string
      }
      err.code = 'invalid_params'
      throw err
    }

    const res = await uninstallScopedHarnessCli(def.id, scope, scopeId, getHomeDir())

    const snapshot = await buildSnapshot(orca, { probe: false })
    broadcast(orca, snapshot)
    const status = snapshot.harnessInstalls[def.id]
    void orca.host
      .call('notifications.show', { title: 'Harness Switchboard', body: res.message })
      .catch(() => {})

    return {
      ok: true,
      harnessId: def.id,
      scope: res.effectiveScope,
      command: res.command,
      message: res.message,
      status,
      snapshot
    }
  })

  // 3. Command palette actions
  orca.commands.register('harness-switchboard.refresh', async () => {
    const snapshot = await buildSnapshot(orca, { probe: true })
    broadcast(orca, snapshot)
    const online = snapshot.engines.filter((e) => e.online)
    const modelCount = online.reduce((sum, e) => sum + e.models.length, 0)
    const msg = `${online.length} local engine(s) online · ${modelCount} model(s) discovered`
    void orca.host.call('notifications.show', { title: 'Harness Switchboard', body: msg }).catch(() => {})
    return msg
  })

  orca.commands.register('harness-switchboard.syncAll', async () => {
    const [engines, globalRoutes, syncMeta] = await Promise.all([
      loadEngines(orca),
      loadGlobalRoutes(orca),
      loadSyncMeta(orca)
    ])
    let synced = 0
    for (const [harnessId, route] of Object.entries(globalRoutes)) {
      if (route.mode !== 'local' || !route.modelId) continue
      const baseEngine = engines.find((e) => e.id === route.engineId)
      if (!baseEngine) continue
      const engine = await withResolvedEngineAuth(orca, baseEngine)
      const { metadata } = await syncHarnessConfigFile(harnessId, engine, route, getHomeDir())
      syncMeta[harnessId] = {
        ...(syncMeta[harnessId] ?? {}),
        ...metadata
      }
      synced += 1
    }
    await saveSyncMeta(orca, syncMeta)
    const snapshot = await buildSnapshot(orca, { probe: false })
    broadcast(orca, snapshot)
    const msg =
      synced > 0
        ? `Synced ${synced} harness config file(s) with backups.`
        : 'No active local harness routes to sync.'
    void orca.host.call('notifications.show', { title: 'Harness Switchboard', body: msg }).catch(() => {})
    return msg
  })

  orca.commands.register('harness-switchboard.publishBotCatalog', async () => {
    const res = await publishLocalCatalogToBots(orca)
    const msg =
      res.harnesses.length > 0
        ? `Published ${res.modelCount} local model(s) to ${res.harnesses.length} Bot/Chat harness registry files.`
        : res.errors[0] || 'No local models available to publish.'
    void orca.host
      .call('notifications.show', { title: 'Harness Switchboard', body: msg })
      .catch(() => {})
    return msg
  })

  orca.commands.register('harness-switchboard.resetAll', async () => {
    await saveGlobalRoutes(orca, {})
    const snapshot = await buildSnapshot(orca, { probe: false })
    broadcast(orca, snapshot)
    const msg = 'All global harness routes reset to Cloud / Default.'
    void orca.host.call('notifications.show', { title: 'Harness Switchboard', body: msg }).catch(() => {})
    return msg
  })

  for (const slot of [1, 2, 3] as const) {
    orca.commands.register(`harness-switchboard.applyPreset${slot}`, async () => {
      const presets = await loadPresets(orca)
      const target = presets[slot - 1]
      if (!target) {
        const msg = `No saved preset in slot ${slot}. Save one in the Harness Switchboard sidebar first.`
        void orca.host.call('notifications.show', { title: 'Harness Switchboard', body: msg }).catch(() => {})
        return msg
      }
      const res = await applyPresetById(target.id)
      const msg = `Applied preset "${res.presetName}" (${res.routeCount} local route(s)).`
      void orca.host.call('notifications.show', { title: 'Harness Switchboard', body: msg }).catch(() => {})
      return msg
    })
  }

  return {
    dispose() {
      if (activeBridge === bridge) activeBridge = null
      void bridge.stop()
    }
  }
}

export async function deactivate(): Promise<void> {
  const bridge = activeBridge
  activeBridge = null
  if (bridge) {
    await bridge.stop()
  }
}

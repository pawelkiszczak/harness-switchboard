// Orca trusted-worker for Local Models:
// - Auto-discovers running local inference engines & models
// - Intercepts agent launches via `agent.launch.before` (global & per-workspace routing)
// - Safely syncs/restores hidden harness config files on demand
// - Keeps open right-sidebar panels and the status bar in sync
import * as os from 'node:os'
import type { JsonValue, OrcaWorkerApi } from 'orca/worker'
import './protocol'
import {
  inspectConfigFiles,
  publishBotCatalogToConfigFile,
  resolveConfigPath,
  restoreHarnessConfigFile,
  syncHarnessConfigFile,
  type CatalogEngineEntry,
  type SyncMetadata
} from './config-files'
import { checkEngineReachable, probeAllEngines, probeEngine, type FetchLike } from './engines'
import {
  inspectAllHarnessInstalls,
  installHarnessCli,
  resolveScopedBinDirsForLaunch,
  uninstallHarnessCli,
  type RunCommandLike
} from './harness-install'
import { applyLaunchRoute } from './harnesses'
import { resolveProviderAuth } from './provider-discovery'
import {
  BUILT_IN_HARNESSES,
  DEFAULT_ENGINES,
  DEFAULT_FALLBACK_POLICY,
  EMPTY_FAVORITES,
  EMPTY_HIDDEN,
  findHarnessDefinition,
  modelFavoriteKey,
  normalizeBaseUrl,
  type EngineConfig,
  type EngineStatus,
  type FallbackPolicy,
  type FavoritesState,
  type HarnessRoute,
  type HiddenState,
  type OfflineFallbackMode,
  type PluginSnapshot,
  type RouteScope
} from './types'

const KEY_ENGINES = 'engines'
const KEY_GLOBAL_ROUTES = 'globalRoutes'
const KEY_REPO_ROUTES = 'repoRoutes'
const KEY_WORKSPACE_ROUTES = 'workspaceRoutes'
const KEY_SYNC_META = 'syncMeta'
const KEY_ENGINE_CACHE = 'engineCache'
const KEY_FAVORITES = 'favorites'
const KEY_HIDDEN = 'hidden'
const KEY_FALLBACK_POLICY = 'fallbackPolicy'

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

function getHomeDir(): string {
  return testDeps?.homeDir ?? os.homedir()
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function toJsonValue(value: unknown): JsonValue {
  return JSON.parse(JSON.stringify(value)) as JsonValue
}

async function loadEngines(orca: OrcaWorkerApi): Promise<EngineConfig[]> {
  const stored = await orca.storage.get(KEY_ENGINES)
  if (!Array.isArray(stored) || stored.length === 0) {
    return DEFAULT_ENGINES.map((e) => ({ ...e }))
  }
  const byId = new Map<string, EngineConfig>()
  for (const preset of DEFAULT_ENGINES) {
    byId.set(preset.id, { ...preset })
  }
  const result: EngineConfig[] = []
  const seen = new Set<string>()
  for (const item of stored) {
    if (!isRecord(item) || typeof item.id !== 'string' || typeof item.baseUrl !== 'string') continue
    const preset = byId.get(item.id)
    const engine: EngineConfig = {
      id: item.id,
      name: typeof item.name === 'string' ? item.name : preset?.name ?? item.id,
      kind: (typeof item.kind === 'string' ? item.kind : preset?.kind ?? 'custom') as EngineConfig['kind'],
      baseUrl: normalizeBaseUrl(item.baseUrl),
      apiSupport: (typeof item.apiSupport === 'string'
        ? item.apiSupport
        : preset?.apiSupport ?? 'openai') as EngineConfig['apiSupport'],
      apiKey: typeof item.apiKey === 'string' ? item.apiKey : preset?.apiKey,
      enabled: typeof item.enabled === 'boolean' ? item.enabled : true,
      builtIn: preset ? true : Boolean(item.builtIn)
    }
    result.push(engine)
    seen.add(engine.id)
  }
  // Ensure any newly introduced built-in presets appear too.
  for (const preset of DEFAULT_ENGINES) {
    if (!seen.has(preset.id)) {
      result.push({ ...preset })
    }
  }
  return result
}

async function saveEngines(orca: OrcaWorkerApi, engines: EngineConfig[]): Promise<void> {
  await orca.storage.set(KEY_ENGINES, toJsonValue(engines))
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

async function withResolvedEngineAuth(engine: EngineConfig): Promise<EngineConfig> {
  const auth = await resolveProviderAuth(engine, getHomeDir())
  if (auth.apiKey && auth.apiKey !== engine.apiKey) {
    return { ...engine, apiKey: auth.apiKey }
  }
  return engine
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
    loadSyncMeta(orca),
    loadFavorites(orca),
    loadHidden(orca),
    loadFallbackPolicy(orca),
    readFocusedWorkspace(orca)
  ])

  let statuses: EngineStatus[]
  let lastProbedAt: number | null

  if (options?.probe) {
    const timeoutMs = await getProbeTimeout(orca)
    statuses = await probeAllEngines(engines, timeoutMs, {
      fetchImpl: testDeps?.fetchImpl,
      homeDir: getHomeDir()
    })
    lastProbedAt = Date.now()
    await saveCachedStatuses(orca, statuses, lastProbedAt)
  } else {
    const cached = await loadCachedStatuses(orca, engines)
    statuses = cached.statuses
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
    const probed = await probeAllEngines(engines, timeoutMs, {
      fetchImpl: testDeps?.fetchImpl,
      homeDir: getHomeDir()
    })
    await saveCachedStatuses(orca, probed, Date.now())
    cached = { statuses: probed, lastProbedAt: Date.now() }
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
    const resolvedEngine = await withResolvedEngineAuth(status.engine)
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

export default function activate(orca: OrcaWorkerApi): void {
  // 1. Intercept agent launches in Orca and apply active local routing cleanly
  //    (3-tier scope: Worktree -> Repo -> Global, plus optional health-aware offline fallback
  //    and automatic PATH injection for Worktree/Repo-scoped harness installs).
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
    let engine = await withResolvedEngineAuth(baseEngine)

    const def = findHarnessDefinition(event.agent)
    const canonicalId = def ? def.id : event.agent.trim().toLowerCase()
    const harnessLabel = def?.name ?? event.agent

    // Health-aware pre-flight fallback when configured (cloud or backup-engine).
    if (fallbackPolicy.mode !== 'strict') {
      const reach = await checkEngineReachable(engine, fallbackPolicy.timeoutMs, {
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
            const backupResolved = await withResolvedEngineAuth(backupBase)
            const backupReach = await checkEngineReachable(
              backupResolved,
              fallbackPolicy.timeoutMs,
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

    // Pi & OMP resolve custom provider IDs from their models.json file.
    // Ensure the provider entry exists before launch so `--model local-<engine>/<model>` works immediately.
    if (canonicalId === 'pi' || canonicalId === 'omp') {
      try {
        await syncHarnessConfigFile(canonicalId, engine, activeRoute, getHomeDir())
      } catch (err) {
        orca.log(`Could not ensure ${canonicalId} models.json: ${String(err)}`)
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
    const freshStatus = await probeEngine(target, timeoutMs, {
      fetchImpl: testDeps?.fetchImpl,
      homeDir: getHomeDir()
    })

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

    const updated: EngineConfig = {
      id,
      name: input.name.trim() || id,
      kind: input.kind,
      baseUrl: cleanUrl,
      apiSupport: input.apiSupport,
      apiKey: input.apiKey?.trim() || undefined,
      enabled: input.enabled ?? true,
      builtIn
    }

    if (existingIdx >= 0) {
      engines[existingIdx] = updated
    } else {
      engines.push(updated)
    }

    await saveEngines(orca, engines)
    const snapshot = await buildSnapshot(orca, { probe: true })
    broadcast(orca, snapshot)
    return snapshot
  })

  orca.panels.handle('engines.remove', async ({ id }) => {
    const engines = await loadEngines(orca)
    const preset = DEFAULT_ENGINES.find((d) => d.id === id)
    const nextEngines = preset
      ? engines.map((e) => (e.id === id ? { ...preset } : e))
      : engines.filter((e) => e.id !== id)

    await saveEngines(orca, nextEngines)
    const snapshot = await buildSnapshot(orca, { probe: false })
    broadcast(orca, snapshot)
    return snapshot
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
            const engine = await withResolvedEngineAuth(baseEngine)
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
    const engine = await withResolvedEngineAuth(baseEngine)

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
        const engine = await withResolvedEngineAuth(baseEngine)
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

    for (const file of files) {
      if (!file.hasBackup && !syncMeta[file.harnessId]) continue
      try {
        await restoreHarnessConfigFile(file.harnessId, getHomeDir())
        delete syncMeta[file.harnessId]
        count += 1
      } catch (err) {
        errors.push(`${file.harnessId}: ${err instanceof Error ? err.message : String(err)}`)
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

  orca.panels.handle('harnesses.install', async ({ harnessId, scope, repoId, workspaceId }) => {
    const def = findHarnessDefinition(harnessId)
    if (!def) {
      const err = new Error(`Unknown harness '${harnessId}'`) as Error & { code?: string }
      err.code = 'invalid_params'
      throw err
    }

    const focused = await readFocusedWorkspace(orca)
    const targetRepoId = repoId ?? focused?.repoId
    const targetWsId = workspaceId ?? focused?.workspaceId

    if (scope === 'repo' && def.install.supportsScopedInstall && !targetRepoId) {
      const err = new Error('repoId is required for repository-scoped harness installation') as Error & {
        code?: string
      }
      err.code = 'invalid_params'
      throw err
    }
    if (scope === 'workspace' && def.install.supportsScopedInstall && !targetWsId) {
      const err = new Error('workspaceId is required for worktree-scoped harness installation') as Error & {
        code?: string
      }
      err.code = 'invalid_params'
      throw err
    }

    const res = await installHarnessCli(
      def.id,
      scope,
      {
        ...(targetRepoId ? { repoId: targetRepoId } : {}),
        ...(targetWsId ? { workspaceId: targetWsId } : {})
      },
      {
        homeDir: getHomeDir(),
        pathEnv: testDeps?.pathEnv,
        runCommandImpl: testDeps?.runCommandImpl
      }
    )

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

  orca.panels.handle('harnesses.uninstall', async ({ harnessId, scope, repoId, workspaceId }) => {
    const def = findHarnessDefinition(harnessId)
    if (!def) {
      const err = new Error(`Unknown harness '${harnessId}'`) as Error & { code?: string }
      err.code = 'invalid_params'
      throw err
    }

    const focused = await readFocusedWorkspace(orca)
    const targetRepoId = repoId ?? focused?.repoId
    const targetWsId = workspaceId ?? focused?.workspaceId

    if (scope === 'repo' && !targetRepoId) {
      const err = new Error('No active repository selected to uninstall from.') as Error & {
        code?: string
      }
      err.code = 'invalid_params'
      throw err
    }
    if (scope === 'workspace' && !targetWsId) {
      const err = new Error('No active worktree selected to uninstall from.') as Error & {
        code?: string
      }
      err.code = 'invalid_params'
      throw err
    }

    const res = await uninstallHarnessCli(
      def.id,
      scope,
      {
        ...(targetRepoId ? { repoId: targetRepoId } : {}),
        ...(targetWsId ? { workspaceId: targetWsId } : {})
      },
      {
        homeDir: getHomeDir(),
        pathEnv: testDeps?.pathEnv,
        runCommandImpl: testDeps?.runCommandImpl
      }
    )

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
      const engine = await withResolvedEngineAuth(baseEngine)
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
}

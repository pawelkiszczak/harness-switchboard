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
  restoreHarnessConfigFile,
  syncHarnessConfigFile,
  type SyncMetadata
} from './config-files'
import { probeAllEngines, probeEngine, type FetchLike } from './engines'
import { applyLaunchRoute } from './harnesses'
import { resolveProviderAuth } from './provider-discovery'
import {
  BUILT_IN_HARNESSES,
  DEFAULT_ENGINES,
  EMPTY_FAVORITES,
  EMPTY_HIDDEN,
  findHarnessDefinition,
  normalizeBaseUrl,
  type EngineConfig,
  type EngineStatus,
  type FavoritesState,
  type HarnessRoute,
  type HiddenState,
  type PluginSnapshot
} from './types'

const KEY_ENGINES = 'engines'
const KEY_GLOBAL_ROUTES = 'globalRoutes'
const KEY_WORKSPACE_ROUTES = 'workspaceRoutes'
const KEY_SYNC_META = 'syncMeta'
const KEY_ENGINE_CACHE = 'engineCache'
const KEY_FAVORITES = 'favorites'
const KEY_HIDDEN = 'hidden'

interface WorkerDeps {
  fetchImpl?: FetchLike
  homeDir?: string
  overlayDir?: string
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

async function readFocusedWorkspace(
  orca: OrcaWorkerApi
): Promise<PluginSnapshot['focusedWorkspace']> {
  try {
    const ctx = await orca.host.call('workspace.readContext')
    if (ctx && ctx.workspaceId) {
      return {
        workspaceId: ctx.workspaceId,
        displayName: ctx.displayName,
        branch: ctx.branch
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
  globalRoutes: Record<string, HarnessRoute>,
  workspaceRoutes: Record<string, Record<string, HarnessRoute>>
): HarnessRoute | null {
  const def = findHarnessDefinition(harnessId)
  const canonicalId = def ? def.id : harnessId.trim().toLowerCase()
  if (workspaceId && workspaceRoutes[workspaceId]?.[canonicalId]) {
    return workspaceRoutes[workspaceId][canonicalId]
  }
  return globalRoutes[canonicalId] ?? null
}

async function updateStatusBar(
  orca: OrcaWorkerApi,
  snapshot: PluginSnapshot
): Promise<void> {
  const onlineEngines = snapshot.engines.filter((e) => e.online).length
  const activeGlobal = Object.values(snapshot.globalRoutes).filter(
    (r) => r.mode === 'local' && Boolean(r.modelId)
  ).length
  const wsId = snapshot.focusedWorkspace?.workspaceId
  const activeWs = wsId
    ? Object.values(snapshot.workspaceRoutes[wsId] ?? {}).filter(
        (r) => r.mode === 'local' && Boolean(r.modelId)
      ).length
    : 0
  const totalActive = activeGlobal + activeWs

  const text =
    totalActive > 0
      ? `Switchboard: ${totalActive} active`
      : onlineEngines > 0
        ? `Switchboard: ${onlineEngines} up`
        : 'Switchboard'

  const tooltip =
    totalActive > 0
      ? `${totalActive} local harness route(s) active · ${onlineEngines} engine(s) online`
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
  const [engines, globalRoutes, workspaceRoutes, syncMeta, favorites, hidden, focusedWorkspace] =
    await Promise.all([
      loadEngines(orca),
      loadGlobalRoutes(orca),
      loadWorkspaceRoutes(orca),
      loadSyncMeta(orca),
      loadFavorites(orca),
      loadHidden(orca),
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

  const configFiles = await inspectConfigFiles(syncMeta, getHomeDir(), BUILT_IN_HARNESSES)

  const snapshot: PluginSnapshot = {
    engines: statuses,
    harnesses: BUILT_IN_HARNESSES.map((h) => ({ ...h })),
    globalRoutes,
    workspaceRoutes,
    configFiles,
    favorites,
    hidden,
    focusedWorkspace,
    lastProbedAt
  }

  await updateStatusBar(orca, snapshot)
  return snapshot
}

function broadcast(orca: OrcaWorkerApi, snapshot: PluginSnapshot): void {
  orca.panels.post('state.changed', toJsonValue(snapshot) as unknown as PluginSnapshot)
}

export default function activate(orca: OrcaWorkerApi): void {
  // 1. Intercept agent launches in Orca and apply active local routing cleanly.
  orca.hooks.on('agent.launch.before', async (event, next) => {
    const [engines, globalRoutes, workspaceRoutes] = await Promise.all([
      loadEngines(orca),
      loadGlobalRoutes(orca),
      loadWorkspaceRoutes(orca)
    ])

    const route = resolveEffectiveRoute(
      event.agent,
      event.workspaceId,
      globalRoutes,
      workspaceRoutes
    )
    if (!route || route.mode !== 'local' || !route.modelId) {
      return next(event)
    }

    const baseEngine = engines.find((e) => e.id === route.engineId)
    if (!baseEngine) {
      orca.log(`Skipping local route for ${event.agent}: engine '${route.engineId}' not found`)
      return next(event)
    }
    const engine = await withResolvedEngineAuth(baseEngine)

    const def = findHarnessDefinition(event.agent)
    const canonicalId = def ? def.id : event.agent.trim().toLowerCase()

    // Pi & OMP resolve custom provider IDs from their models.json file.
    // Ensure the provider entry exists before launch so `--model local-<engine>/<model>` works immediately.
    if (canonicalId === 'pi' || canonicalId === 'omp') {
      try {
        await syncHarnessConfigFile(canonicalId, engine, route, getHomeDir())
      } catch (err) {
        orca.log(`Could not ensure ${canonicalId} models.json: ${String(err)}`)
      }
    }

    const patch = await applyLaunchRoute(
      event.agent,
      event.command,
      event.env,
      engine,
      route,
      { overlayDir: testDeps?.overlayDir }
    )
    orca.log(
      `Routed ${event.agent} -> ${engine.name} (${route.modelId}) [${event.workspaceId ?? 'global'}]`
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

  orca.panels.handle('routes.set', async ({ harnessId, scope, workspaceId, route }) => {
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
            syncMeta[canonicalId] = metadata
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
    } else {
      await saveGlobalRoutes(orca, {})
    }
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

  orca.panels.handle('config.sync', async ({ harnessId, workspaceId }) => {
    const def = findHarnessDefinition(harnessId)
    const canonicalId = def ? def.id : harnessId.trim().toLowerCase()
    const [engines, globalRoutes, workspaceRoutes, syncMeta] = await Promise.all([
      loadEngines(orca),
      loadGlobalRoutes(orca),
      loadWorkspaceRoutes(orca),
      loadSyncMeta(orca)
    ])

    const route = resolveEffectiveRoute(canonicalId, workspaceId, globalRoutes, workspaceRoutes)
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
    syncMeta[canonicalId] = metadata
    await saveSyncMeta(orca, syncMeta)

    const snapshot = await buildSnapshot(orca, { probe: false })
    broadcast(orca, snapshot)
    const configFile = snapshot.configFiles.find((f) => f.harnessId === canonicalId) ?? {
      harnessId: canonicalId,
      harnessName: def?.name ?? canonicalId,
      path: filePath,
      exists: true,
      hasBackup: false,
      lastSyncedAt: metadata.lastSyncedAt,
      lastSyncedModel: metadata.lastSyncedModel,
      lastSyncedEngine: metadata.lastSyncedEngine,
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
        syncMeta[harnessId] = metadata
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
      syncMeta[harnessId] = metadata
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

  orca.commands.register('harness-switchboard.resetAll', async () => {
    await saveGlobalRoutes(orca, {})
    const snapshot = await buildSnapshot(orca, { probe: false })
    broadcast(orca, snapshot)
    const msg = 'All global harness routes reset to Cloud / Default.'
    void orca.host.call('notifications.show', { title: 'Harness Switchboard', body: msg }).catch(() => {})
    return msg
  })
}

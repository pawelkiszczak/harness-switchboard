// Worker-side local inference engine discovery, server fingerprinting & model listing.
import { discoverDiskModels, resolveProviderAuth } from './provider-discovery'
import {
  normalizeBaseUrl,
  openAiBaseUrl,
  type DiscoveredModel,
  type EngineConfig,
  type EngineKind,
  type EngineStatus
} from './types'

export type FetchLike = (
  input: string,
  init?: { method?: string; headers?: Record<string, string>; signal?: AbortSignal }
) => Promise<{
  ok: boolean
  status: number
  headers?: { get(name: string): string | null }
  json(): Promise<unknown>
}>

export interface ProbeOptions {
  fetchImpl?: FetchLike
  homeDir?: string
}

interface FingerprintResult {
  kind: EngineKind | null
  defaultModel?: string
  modelCountHint?: number
}

function parseOpenAiModels(payload: unknown): DiscoveredModel[] {
  if (!payload || typeof payload !== 'object') return []
  const data = (payload as { data?: unknown }).data
  const rawList = Array.isArray(data)
    ? data
    : Array.isArray(payload)
      ? payload
      : []

  const seen = new Set<string>()
  const models: DiscoveredModel[] = []
  for (const item of rawList) {
    if (!item || typeof item !== 'object') continue
    const rec = item as Record<string, unknown>
    const id = typeof rec.id === 'string' ? rec.id : typeof rec.name === 'string' ? rec.name : ''
    if (!id || seen.has(id)) continue
    seen.add(id)
    const maxLen =
      typeof rec.context_length === 'number'
        ? rec.context_length
        : typeof rec.max_model_len === 'number'
          ? rec.max_model_len
          : typeof rec.max_context_length === 'number'
            ? rec.max_context_length
            : undefined
    const loaded = rec.state === 'loaded' ? true : undefined
    models.push({
      id,
      label: loaded ? `${id} (loaded)` : id,
      ownedBy: typeof rec.owned_by === 'string' ? rec.owned_by : undefined,
      contextLength: maxLen,
      ...(loaded ? { loaded: true } : {}),
      source: 'live'
    })
  }
  return models.sort((a, b) => a.id.localeCompare(b.id))
}

function parseOllamaTags(payload: unknown, runningNames: Set<string>): DiscoveredModel[] {
  if (!payload || typeof payload !== 'object') return []
  const raw = (payload as { models?: unknown }).models
  if (!Array.isArray(raw)) return []
  const seen = new Set<string>()
  const models: DiscoveredModel[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const rec = item as Record<string, unknown>
    const id = typeof rec.name === 'string' ? rec.name : typeof rec.model === 'string' ? rec.model : ''
    if (!id || seen.has(id)) continue
    seen.add(id)
    const loaded = runningNames.has(id)
    models.push({
      id,
      label: loaded ? `${id} (loaded)` : id,
      ownedBy: 'ollama',
      ...(loaded ? { loaded: true } : {}),
      source: 'live'
    })
  }
  return models.sort((a, b) => a.id.localeCompare(b.id))
}

async function fetchJsonWithTimeout(
  url: string,
  timeoutMs: number,
  headers: Record<string, string>,
  fetchImpl: FetchLike
): Promise<{ ok: boolean; status: number; serverHeader?: string; data?: unknown; error?: string }> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const res = await fetchImpl(url, { method: 'GET', headers, signal: controller.signal })
    const serverHeader = res.headers?.get('server') ?? undefined
    if (!res.ok) {
      return { ok: false, status: res.status, serverHeader, error: `HTTP ${res.status}` }
    }
    const data = await res.json()
    return { ok: true, status: res.status, serverHeader, data }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    return { ok: false, status: 0, error: message }
  } finally {
    clearTimeout(timer)
  }
}

async function checkRouteExists(
  url: string,
  timeoutMs: number,
  headers: Record<string, string>,
  fetchImpl: FetchLike
): Promise<{ exists: boolean; ok: boolean; data?: unknown }> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const res = await fetchImpl(url, { method: 'GET', headers, signal: controller.signal })
    const exists = res.ok || res.status === 401 || res.status === 403
    let data: unknown
    if (res.ok) {
      try {
        data = await res.json()
      } catch {
        data = undefined
      }
    }
    return { exists, ok: res.ok, data }
  } catch {
    return { exists: false, ok: false }
  } finally {
    clearTimeout(timer)
  }
}

function detectKindFromMetadata(
  models: DiscoveredModel[],
  serverHeader?: string
): FingerprintResult {
  if (serverHeader) {
    const sh = serverHeader.toLowerCase()
    if (sh.includes('llama.cpp') || sh.includes('llamacpp')) return { kind: 'llamacpp' }
    if (sh.includes('omlx')) return { kind: 'omlx' }
    if (sh.includes('vllm')) return { kind: 'vllm' }
    if (sh.includes('ollama')) return { kind: 'ollama' }
  }

  for (const m of models) {
    const owner = m.ownedBy?.toLowerCase()
    if (!owner) continue
    if (owner.includes('vllm')) return { kind: 'vllm' }
    if (owner.includes('omlx')) return { kind: 'omlx' }
    if (owner.includes('llamacpp') || owner.includes('llama.cpp')) return { kind: 'llamacpp' }
    if (owner.includes('lmstudio') || owner.includes('lm-studio')) return { kind: 'lmstudio' }
    if (owner === 'ollama' || owner === 'library') return { kind: 'ollama' }
    if (owner === 'default_owner') return { kind: 'mlxlm' }
  }

  return { kind: null }
}

async function fingerprintServer(
  root: string,
  models: DiscoveredModel[],
  serverHeader: string | undefined,
  timeoutMs: number,
  headers: Record<string, string>,
  fetchImpl: FetchLike
): Promise<FingerprintResult> {
  const fromMeta = detectKindFromMetadata(models, serverHeader)
  if (fromMeta.kind) return fromMeta

  const probeMs = Math.min(timeoutMs, 600)
  const [healthRes, omlxAdmin, vllmVersion, llamaProps, lmStudioApi] = await Promise.all([
    checkRouteExists(`${root}/health`, probeMs, headers, fetchImpl),
    checkRouteExists(`${root}/admin/api/status`, probeMs, headers, fetchImpl),
    checkRouteExists(`${root}/version`, probeMs, headers, fetchImpl),
    checkRouteExists(`${root}/props`, probeMs, headers, fetchImpl),
    checkRouteExists(`${root}/api/v0/models`, probeMs, headers, fetchImpl)
  ])

  if (healthRes.ok && healthRes.data && typeof healthRes.data === 'object') {
    const h = healthRes.data as Record<string, unknown>
    if ('engine_pool' in h || 'omlx' in h || 'kv_cache' in h) {
      const pool =
        h.engine_pool && typeof h.engine_pool === 'object'
          ? (h.engine_pool as Record<string, unknown>)
          : undefined
      return {
        kind: 'omlx',
        defaultModel: typeof h.default_model === 'string' ? h.default_model : undefined,
        modelCountHint: typeof pool?.model_count === 'number' ? pool.model_count : undefined
      }
    }
    if ('model_loaded' in h || 'vllm' in h) {
      return {
        kind: 'vllm',
        defaultModel: typeof h.model_name === 'string' ? h.model_name : undefined
      }
    }
  }

  if (omlxAdmin.exists) return { kind: 'omlx' }

  if (
    vllmVersion.ok &&
    vllmVersion.data &&
    typeof vllmVersion.data === 'object' &&
    typeof (vllmVersion.data as { version?: unknown }).version === 'string'
  ) {
    return { kind: 'vllm' }
  }

  if (llamaProps.ok && llamaProps.data && typeof llamaProps.data === 'object') {
    return { kind: 'llamacpp' }
  }

  if (lmStudioApi.ok) return { kind: 'lmstudio' }

  return { kind: null }
}

function kindDisplayName(kind: EngineKind): string {
  switch (kind) {
    case 'omlx':
      return 'oMLX'
    case 'vllm':
      return 'vLLM / vLLM-MLX'
    case 'ollama':
      return 'Ollama'
    case 'lmstudio':
      return 'LM Studio'
    case 'llamacpp':
      return 'llama.cpp'
    case 'mlxlm':
      return 'MLX-LM'
    default:
      return kind
  }
}

export async function probeEngine(
  engine: EngineConfig,
  timeoutMs: number,
  options?: ProbeOptions
): Promise<EngineStatus> {
  const fetchImpl: FetchLike = options?.fetchImpl ?? (globalThis.fetch as unknown as FetchLike)
  const checkedAt = Date.now()
  if (!engine.enabled) {
    return {
      engine,
      online: false,
      latencyMs: null,
      models: [],
      checkedAt
    }
  }

  const resolvedAuth = await resolveProviderAuth(engine, options?.homeDir)
  const start = Date.now()
  const headers: Record<string, string> = { Accept: 'application/json' }
  if (resolvedAuth.apiKey) {
    headers.Authorization = `Bearer ${resolvedAuth.apiKey}`
  }

  const root = normalizeBaseUrl(engine.baseUrl)
  const v1ModelsUrl = `${openAiBaseUrl(engine.baseUrl)}/models`

  // Ollama: /api/tags + /api/ps (to highlight loaded models).
  if (engine.kind === 'ollama') {
    const [tagsRes, psRes] = await Promise.all([
      fetchJsonWithTimeout(`${root}/api/tags`, timeoutMs, headers, fetchImpl),
      fetchJsonWithTimeout(`${root}/api/ps`, Math.min(timeoutMs, 600), headers, fetchImpl)
    ])
    if (tagsRes.ok) {
      const runningNames = new Set<string>()
      if (psRes.ok && psRes.data && typeof psRes.data === 'object') {
        const rawRunning = (psRes.data as { models?: unknown }).models
        if (Array.isArray(rawRunning)) {
          for (const item of rawRunning) {
            if (item && typeof item === 'object') {
              const name = (item as { name?: unknown }).name
              if (typeof name === 'string') runningNames.add(name)
            }
          }
        }
      }
      return {
        engine,
        online: true,
        ...(resolvedAuth.authSource ? { authSource: resolvedAuth.authSource } : {}),
        latencyMs: Date.now() - start,
        models: parseOllamaTags(tagsRes.data, runningNames),
        checkedAt
      }
    }
    return {
      engine,
      online: false,
      latencyMs: null,
      models: [],
      error: tagsRes.error ?? 'Unreachable',
      checkedAt
    }
  }

  // LM Studio: try rich /api/v0/models first (gives loaded state + max_context_length).
  if (engine.kind === 'lmstudio') {
    const lmsRes = await fetchJsonWithTimeout(`${root}/api/v0/models`, timeoutMs, headers, fetchImpl)
    if (lmsRes.ok) {
      return {
        engine,
        online: true,
        ...(resolvedAuth.authSource ? { authSource: resolvedAuth.authSource } : {}),
        latencyMs: Date.now() - start,
        models: parseOpenAiModels(lmsRes.data),
        checkedAt
      }
    }
  }

  const res = await fetchJsonWithTimeout(v1ModelsUrl, timeoutMs, headers, fetchImpl)
  let models: DiscoveredModel[] = []
  let serverHeader: string | undefined = res.serverHeader
  let authRequired = false

  if (res.ok) {
    models = parseOpenAiModels(res.data)
  } else if (res.status === 401 || res.status === 403) {
    authRequired = true
  } else {
    const fallbackRes = await fetchJsonWithTimeout(`${root}/models`, timeoutMs, headers, fetchImpl)
    if (fallbackRes.ok) {
      models = parseOpenAiModels(fallbackRes.data)
      serverHeader = fallbackRes.serverHeader
    } else if (fallbackRes.status === 401 || fallbackRes.status === 403) {
      authRequired = true
      serverHeader = fallbackRes.serverHeader
    } else {
      // If oMLX server is stopped, check local model directories on disk as a fallback.
      const diskModels =
        engine.kind === 'omlx' && resolvedAuth.modelDirs
          ? await discoverDiskModels(resolvedAuth.modelDirs, 'omlx')
          : []
      return {
        engine,
        online: false,
        ...(resolvedAuth.authSource ? { authSource: resolvedAuth.authSource } : {}),
        latencyMs: null,
        models: diskModels,
        error: res.error ?? fallbackRes.error ?? 'Unreachable',
        checkedAt
      }
    }
  }

  // Fingerprint built-in engines so shared default ports (oMLX vs vLLM/vLLM-MLX on :8000)
  // are accurately attributed and never double-claimed.
  let modelCountHint: number | undefined
  if (engine.builtIn && engine.kind !== 'custom') {
    const fp = await fingerprintServer(
      root,
      models,
      serverHeader,
      timeoutMs,
      headers,
      fetchImpl
    )
    if (fp.kind && fp.kind !== engine.kind) {
      return {
        engine,
        online: false,
        latencyMs: null,
        models: [],
        error: `${root} is running ${kindDisplayName(fp.kind)}, not ${engine.name}`,
        checkedAt
      }
    }
    if (authRequired && fp.defaultModel && models.length === 0) {
      models = [{ id: fp.defaultModel, label: fp.defaultModel, ownedBy: engine.kind, source: 'live' }]
    }
    modelCountHint = fp.modelCountHint
  }

  // If oMLX is online and auth-blocked (no key in ~/.omlx/settings.json either), supplement with disk models.
  if (engine.kind === 'omlx' && authRequired && resolvedAuth.modelDirs) {
    const diskModels = await discoverDiskModels(resolvedAuth.modelDirs, 'omlx')
    const seen = new Set(models.map((m) => m.id))
    for (const dm of diskModels) {
      if (!seen.has(dm.id)) {
        seen.add(dm.id)
        models.push(dm)
      }
    }
  }

  return {
    engine,
    online: true,
    ...(authRequired ? { authRequired: true } : {}),
    ...(resolvedAuth.authSource ? { authSource: resolvedAuth.authSource } : {}),
    latencyMs: Date.now() - start,
    models,
    ...(typeof modelCountHint === 'number' ? { modelCountHint } : {}),
    ...(authRequired
      ? { error: 'API key required — add your API key in the Engines tab to list all models and launch agents.' }
      : {}),
    checkedAt
  }
}

export async function probeAllEngines(
  engines: readonly EngineConfig[],
  timeoutMs: number,
  options?: ProbeOptions
): Promise<EngineStatus[]> {
  return Promise.all(engines.map((engine) => probeEngine(engine, timeoutMs, options)))
}

export interface ReachabilityResult {
  online: boolean
  models: DiscoveredModel[]
  error?: string
}

/**
 * Fast bounded pre-flight check used by `agent.launch.before` when offline fallback is enabled.
 * Keeps launch overhead tiny (single GET bounded by timeoutMs) while returning live models when available.
 */
export async function checkEngineReachable(
  engine: EngineConfig,
  timeoutMs: number,
  options?: ProbeOptions
): Promise<ReachabilityResult> {
  if (!engine.enabled) {
    return { online: false, models: [], error: 'Disabled' }
  }

  const fetchImpl: FetchLike = options?.fetchImpl ?? (globalThis.fetch as unknown as FetchLike)
  const root = normalizeBaseUrl(engine.baseUrl)
  const v1 = openAiBaseUrl(engine.baseUrl)

  const resolvedAuth = await resolveProviderAuth(engine, options?.homeDir)
  const effectiveApiKey = resolvedAuth.apiKey
  const headers: Record<string, string> = {}
  if (effectiveApiKey) {
    headers.Authorization = `Bearer ${effectiveApiKey}`
    headers['x-api-key'] = effectiveApiKey
  }

  if (engine.kind === 'ollama') {
    const res = await fetchJsonWithTimeout(`${root}/api/tags`, timeoutMs, headers, fetchImpl)
    if (res.ok) {
      return { online: true, models: parseOllamaTags(res.data, new Set()) }
    }
    return { online: false, models: [], error: res.error ?? 'Unreachable' }
  }

  const res = await fetchJsonWithTimeout(`${v1}/models`, timeoutMs, headers, fetchImpl)
  if (res.ok) {
    return { online: true, models: parseOpenAiModels(res.data) }
  }
  if (res.status === 401 || res.status === 403) {
    return { online: true, models: [], error: `HTTP ${res.status}` }
  }
  return { online: false, models: [], error: res.error ?? 'Unreachable' }
}

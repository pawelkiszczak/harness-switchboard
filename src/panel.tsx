// Native Orca right-sidebar UI panel for Local Models.
// Uses Orca's semantic layout containers (Box, Stack, Row, List, ListItem, KeyValue, Tabs)
// with native vector icons and persistent favourites for harnesses, engines, and models.
import {
  atom,
  Badge,
  Box,
  Button,
  Callout,
  Code,
  Collapsible,
  EmptyState,
  env,
  Heading,
  IconButton,
  Image,
  Input,
  KeyValue,
  List,
  ListItem,
  on,
  plugin,
  read,
  RelativeTime,
  Row,
  Select,
  set,
  Skeleton,
  Stack,
  Switch,
  Tab,
  Tabs,
  Text,
  Textarea,
  update,
  type IconName,
  type OrcaNode,
  type PanelContext,
  type Tone
} from 'orca'
import './protocol'
import {
  CONTEXT_PRESETS,
  DEFAULT_FALLBACK_POLICY,
  EMPTY_BRIDGE_STATUS,
  EMPTY_FAVORITES,
  EMPTY_HIDDEN,
  modelFavoriteKey,
  type BridgeStatus,
  type ConfigFileStatus,
  type DiscoveredModel,
  type EngineApiSupport,
  type EngineConfig,
  type EngineKind,
  type EngineStatus,
  type FallbackPolicy,
  type FavoritesState,
  type HarnessDefinition,
  type HarnessInstallStatus,
  type HarnessRoute,
  type HiddenState,
  type OfflineFallbackMode,
  type PluginSnapshot,
  type ReasoningEffort,
  type RouteScope,
  type SmokeTestResult,
  type SwitchboardPreset
} from './types'

const FALLBACK_STARTER_HARNESSES = new Set(['claude', 'codex', 'opencode'])

const INITIAL_MODEL_PREVIEW = 8

interface HarnessDraft {
  engineId: string
  modelId: string
  customModelId: string
  contextLength: number
  reasoningEffort: '' | ReasoningEffort
  extraArgs: string
  extraEnvText: string
}

interface EngineDraft {
  name: string
  kind: EngineKind
  baseUrl: string
  apiSupport: EngineApiSupport
  enabled: boolean
}

interface NewEngineDraft extends EngineDraft {
  apiKey: string
}

interface BannerMessage {
  tone: Tone
  text: string
}

// Persistent & ephemeral panel state atoms
const snapshotAtom = atom<PluginSnapshot | null>(null)
const loadingAtom = atom<boolean>(true)
const probingAtom = atom<boolean>(false)
const busyKeyAtom = atom<string | null>(null)
const bannerAtom = atom<BannerMessage | null>(null)
const activeTabAtom = atom('activeTab', 'harnesses', { persist: 'plugin' })
const showOverviewAtom = atom<boolean>(false)
const scopeAtom = atom<RouteScope>('scope', 'global', { persist: 'plugin' })
const backupModelInputAtom = atom<string | null>(null)
const confirmInstallAtom = atom<string | null>(null)
const confirmUninstallAtom = atom<string | null>(null)
const installVersionDraftsAtom = atom<Record<string, string>>({})
const smokeTestsAtom = atom<Record<string, SmokeTestResult>>({})
const engineSecretInputsAtom = atom<Record<string, string>>({})
const presetNameDraftAtom = atom<string>('')
const presetIncludeFallbackAtom = atom<boolean>(false)
const renamingPresetIdAtom = atom<string | null>(null)
const renamePresetValueAtom = atom<string>('')
const bridgeTargetDraftAtom = atom<string | null>(null)
const harnessFilterAtom = atom<string>('')
const expandedHarnessAtom = atom<string | null>('claude')
const expandedEnginesAtom = atom<Record<string, boolean>>({})
const expandedModelsByEngineAtom = atom<Record<string, boolean>>({})
const expandedEngineSettingsAtom = atom<Record<string, boolean>>({})
const harnessDraftsAtom = atom<Record<string, HarnessDraft>>({})
const engineDraftsAtom = atom<Record<string, EngineDraft>>({})
const newEngineDraftAtom = atom<NewEngineDraft>({
  name: '',
  kind: 'custom',
  baseUrl: 'http://127.0.0.1:10100',
  apiSupport: 'both',
  apiKey: '',
  enabled: true
})

// Official brand PNG icons (from @lobehub/icons-static-png, MIT) with light/dark theme switching.
function themedMono(file: string): string {
  const scheme = env.theme.colorScheme === 'dark' ? 'dark' : 'light'
  return `assets/icons/${scheme}/${file}`
}

function harnessBrandIcon(harnessId: string): string | null {
  switch (harnessId) {
    case 'claude':
      return 'assets/icons/color/claudecode-color.png'
    case 'codex':
      return 'assets/icons/color/codex-color.png'
    case 'opencode':
    case 'opencode2':
      return themedMono('opencode.png')
    case 'gemini':
      return 'assets/icons/color/geminicli-color.png'
    case 'pi':
    case 'omp':
      return themedMono('pi.png')
    case 'cline':
      return themedMono('cline.png')
    case 'goose':
      return themedMono('goose.png')
    case 'qwen':
      return 'assets/icons/color/qwen-color.png'
    case 'cursor':
      return themedMono('cursor.png')
    case 'amp':
      return 'assets/icons/color/amp-color.png'
    case 'kilo':
      return themedMono('kilocode.png')
    case 'kimi':
      return 'assets/icons/color/kimi-color.png'
    case 'hermes':
      return themedMono('hermesagent.png')
    case 'freehand':
      return 'assets/icons/color/microsoft-color.png'
    default:
      return null
  }
}

function engineBrandIcon(kind: EngineKind): string | null {
  switch (kind) {
    case 'omlx':
      return themedMono('omlx.png')
    case 'ollama':
      return themedMono('ollama.png')
    case 'lmstudio':
      return themedMono('lmstudio.png')
    case 'vllm':
      return 'assets/icons/color/vllm-color.png'
    case 'mlxlm':
      return themedMono('apple.png')
    default:
      return null
  }
}

function modelBrandIcon(modelId: string): string | null {
  const m = modelId.toLowerCase()
  if (/gemma/.test(m)) return 'assets/icons/color/gemma-color.png'
  if (/gemini/.test(m)) return 'assets/icons/color/gemini-color.png'
  if (/qwen|qwq/.test(m)) return 'assets/icons/color/qwen-color.png'
  if (/deepseek/.test(m)) return 'assets/icons/color/deepseek-color.png'
  if (/llama|meta-llama/.test(m)) return 'assets/icons/color/meta-color.png'
  if (/mistral|mixtral|codestral|devstral|pixtral/.test(m)) return 'assets/icons/color/mistral-color.png'
  if (/nemotron|nvidia/.test(m)) return 'assets/icons/color/nvidia-color.png'
  if (/granite|docling|\bibm\b/.test(m)) return themedMono('ibm.png')
  if (/\bphi[-_0-9]|microsoft/.test(m)) return 'assets/icons/color/microsoft-color.png'
  if (/gpt|openai|\bo[134]\b/.test(m)) return themedMono('openai.png')
  if (/claude/.test(m)) return 'assets/icons/color/claude-color.png'
  if (/kimi|moonshot/.test(m)) return 'assets/icons/color/kimi-color.png'
  if (/\bglm|chatglm|zhipu/.test(m)) return 'assets/icons/color/zhipu-color.png'
  if (/minimax/.test(m)) return 'assets/icons/color/minimax-color.png'
  if (/cohere|command-r/.test(m)) return 'assets/icons/color/cohere-color.png'
  if (/grok/.test(m)) return themedMono('grok.png')
  if (/inkling|pi-adapted/.test(m)) return themedMono('pi.png')
  if (/mlx/.test(m)) return themedMono('apple.png')
  return null
}

function BrandRow({
  imageSrc,
  fallbackIcon,
  title,
  description,
  listLabel,
  actions
}: {
  imageSrc: string | null
  fallbackIcon: IconName
  title: string
  description?: string
  listLabel: string
  actions?: OrcaNode
}) {
  return (
    <Box direction="row" justify="between" align="center" gap="sm">
      {imageSrc ? (
        <Box direction="row" align="center" gap="sm" grow minWidth={0}>
          <Box width={20} height={20} shrink={false} align="center" justify="center">
            <Image src={imageSrc} alt="" size="xs" fit="contain" />
          </Box>
          <Box grow minWidth={0}>
            <Stack gap="none">
              <Text weight="medium" size="sm" truncate>
                {title}
              </Text>
              {description ? (
                <Text muted size="xs" truncate>
                  {description}
                </Text>
              ) : null}
            </Stack>
          </Box>
        </Box>
      ) : (
        <Box grow minWidth={0}>
          <List label={listLabel}>
            <ListItem icon={fallbackIcon} title={title} description={description} />
          </List>
        </Box>
      )}
      {actions ? <Box shrink={false}>{actions}</Box> : null}
    </Box>
  )
}

// Fallback Orca vector icons when no official brand PNG applies
function harnessIcon(harnessId: string): IconName {
  switch (harnessId) {
    case 'claude':
      return 'bot'
    case 'codex':
      return 'terminal'
    case 'opencode':
    case 'opencode2':
      return 'code'
    case 'gemini':
      return 'zap'
    case 'pi':
      return 'blocks'
    case 'omp':
      return 'layers'
    case 'cline':
      return 'agent'
    case 'aider':
      return 'branch'
    case 'goose':
      return 'rocket'
    case 'qwen':
      return 'lightbulb'
    case 'cursor':
      return 'edit'
    case 'amp':
      return 'activity'
    case 'droid':
      return 'hammer'
    case 'kilo':
      return 'gauge'
    case 'kimi':
      return 'globe'
    case 'hermes':
      return 'plug'
    case 'freehand':
      return 'terminal'
    default:
      return 'terminal'
  }
}

function engineIcon(kind: EngineKind): IconName {
  switch (kind) {
    case 'omlx':
      return 'zap'
    case 'ollama':
      return 'package'
    case 'lmstudio':
      return 'layers'
    case 'llamacpp':
      return 'terminal'
    case 'vllm':
      return 'rocket'
    case 'mlxlm':
      return 'gauge'
    default:
      return 'globe'
  }
}

function modelIcon(modelId: string): IconName {
  const m = modelId.toLowerCase()
  if (/embed|bge|e5-|nomic/.test(m)) return 'database'
  if (/transcribe|diariz|whisper|audio|tts|stt|speech/.test(m)) return 'activity'
  if (/docling|vision|ocr|llava|pixtral|[-_]vl\b/.test(m)) return 'file-text'
  if (/coder|codestral|starcoder|devstral|code/.test(m)) return 'code'
  if (/\br1\b|reason|think|qwq|\bo1\b|\bo3\b|\bo4\b|deepseek/.test(m)) return 'lightbulb'
  if (/gemma/.test(m)) return 'zap'
  if (/qwen/.test(m)) return 'bot'
  if (/llama/.test(m)) return 'package'
  if (/mistral|mixtral/.test(m)) return 'rocket'
  if (/gpt|openai/.test(m)) return 'terminal'
  if (/claude/.test(m)) return 'agent'
  if (/granite|ibm/.test(m)) return 'blocks'
  if (/nemotron|nvidia/.test(m)) return 'gauge'
  if (/phi|inkling|mini|small/.test(m)) return 'layers'
  return 'bot'
}

function getFavorites(snap: PluginSnapshot): FavoritesState {
  return snap.favorites ?? EMPTY_FAVORITES
}

function isHarnessFav(snap: PluginSnapshot, harnessId: string): boolean {
  return getFavorites(snap).harnesses.includes(harnessId)
}

function isEngineFav(snap: PluginSnapshot, engineId: string): boolean {
  return getFavorites(snap).engines.includes(engineId)
}

function isModelFav(snap: PluginSnapshot, engineId: string, modelId: string): boolean {
  const key = modelFavoriteKey(engineId, modelId)
  const favs = getFavorites(snap).models
  return favs.includes(key) || favs.includes(modelId)
}

function getHidden(snap: PluginSnapshot): HiddenState {
  return snap.hidden ?? EMPTY_HIDDEN
}

function isHarnessHidden(snap: PluginSnapshot, harnessId: string): boolean {
  return getHidden(snap).harnesses.includes(harnessId)
}

function isEngineHidden(snap: PluginSnapshot, engineId: string): boolean {
  return getHidden(snap).engines.includes(engineId)
}

function isModelHidden(snap: PluginSnapshot, engineId: string, modelId: string): boolean {
  const key = modelFavoriteKey(engineId, modelId)
  const list = getHidden(snap).models
  return list.includes(key) || list.includes(modelId)
}

function isEngineReferencedByRoute(snap: PluginSnapshot, engineId: string): boolean {
  if (Object.values(snap.globalRoutes).some((r) => r.mode === 'local' && r.engineId === engineId)) {
    return true
  }
  for (const repoMap of Object.values(snap.repoRoutes ?? {})) {
    if (Object.values(repoMap).some((r) => r.mode === 'local' && r.engineId === engineId)) {
      return true
    }
  }
  for (const wsMap of Object.values(snap.workspaceRoutes)) {
    if (Object.values(wsMap).some((r) => r.mode === 'local' && r.engineId === engineId)) {
      return true
    }
  }
  return false
}

function isEngineActive(snap: PluginSnapshot, status: EngineStatus): boolean {
  if (isEngineHidden(snap, status.engine.id)) return false
  return (
    status.online ||
    isEngineFav(snap, status.engine.id) ||
    isEngineReferencedByRoute(snap, status.engine.id)
  )
}

function getHarnessInstall(snap: PluginSnapshot, harnessId: string): HarnessInstallStatus | null {
  return snap.harnessInstalls?.[harnessId] ?? null
}

function isHarnessVisibleInPrimary(
  snap: PluginSnapshot,
  harnessId: string,
  scope: RouteScope
): boolean {
  if (isHarnessHidden(snap, harnessId)) return false
  if (isHarnessFav(snap, harnessId)) return true
  if (getEffectiveRoute(snap, harnessId, scope).route?.mode === 'local') return true
  if (getHarnessInstall(snap, harnessId)?.installed) return true
  const cfg = snap.configFiles.find((f) => f.harnessId === harnessId)
  if (cfg?.exists || cfg?.hasBackup || cfg?.lastSyncedModel || cfg?.catalogSyncedAt) return true
  return false
}

function sortEngines(snap: PluginSnapshot, engines: readonly EngineStatus[]): EngineStatus[] {
  return [...engines].sort((a, b) => {
    const aFav = isEngineFav(snap, a.engine.id) ? 0 : 1
    const bFav = isEngineFav(snap, b.engine.id) ? 0 : 1
    if (aFav !== bFav) return aFav - bFav
    const score = (e: EngineStatus) => (e.online ? 0 : e.models.length > 0 ? 1 : 2)
    return score(a) - score(b)
  })
}

function sortModels(
  snap: PluginSnapshot,
  engineId: string,
  models: readonly DiscoveredModel[]
): DiscoveredModel[] {
  return [...models].sort((a, b) => {
    const aFav = isModelFav(snap, engineId, a.id) ? 0 : 1
    const bFav = isModelFav(snap, engineId, b.id) ? 0 : 1
    if (aFav !== bFav) return aFav - bFav
    const aLoaded = a.loaded ? 0 : 1
    const bLoaded = b.loaded ? 0 : 1
    if (aLoaded !== bLoaded) return aLoaded - bLoaded
    return a.id.localeCompare(b.id)
  })
}

function formatContextLabel(tokens: number): string {
  if (tokens >= 1048576) return `${Math.round(tokens / 1048576)}M tokens`
  return `${Math.round(tokens / 1024)}K tokens`
}

function formatVramBytes(bytes?: number): string | null {
  if (!bytes || bytes <= 0) return null
  const gb = bytes / (1024 * 1024 * 1024)
  if (gb >= 1) return `${gb.toFixed(gb >= 10 ? 1 : 2)} GB VRAM`
  const mb = Math.round(bytes / (1024 * 1024))
  return mb > 0 ? `${mb} MB VRAM` : null
}

function formatExtraEnv(extraEnv?: Record<string, string>): string {
  if (!extraEnv) return ''
  return Object.entries(extraEnv)
    .map(([k, v]) => `${k}=${v}`)
    .join('\n')
}

function parseExtraEnv(raw: string): Record<string, string> | undefined {
  const out: Record<string, string> = {}
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const eq = trimmed.indexOf('=')
    if (eq <= 0) continue
    const key = trimmed.slice(0, eq).trim()
    const val = trimmed.slice(eq + 1).trim()
    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
      out[key] = val
    }
  }
  return Object.keys(out).length > 0 ? out : undefined
}

function closestContextPreset(tokens?: number): number {
  if (!tokens || tokens <= 0) return 65536
  const target = Math.min(tokens, 1048576)
  let best: number = CONTEXT_PRESETS[0]
  let bestDiff = Math.abs(target - best)
  for (const preset of CONTEXT_PRESETS) {
    const diff = Math.abs(target - preset)
    if (diff < bestDiff) {
      best = preset
      bestDiff = diff
    }
  }
  return best
}

function getEffectiveRoute(
  snap: PluginSnapshot,
  harnessId: string,
  scope: RouteScope
): { route: HarnessRoute | null; source: RouteScope | null; inherited: boolean } {
  const wsId = snap.focusedWorkspace?.workspaceId
  const repoId = snap.focusedWorkspace?.repoId
  const repoRoutes = snap.repoRoutes ?? {}

  if (scope === 'workspace' && wsId) {
    const wsRoute = snap.workspaceRoutes[wsId]?.[harnessId]
    if (wsRoute) return { route: wsRoute, source: 'workspace', inherited: false }
    if (repoId && repoRoutes[repoId]?.[harnessId]) {
      return { route: repoRoutes[repoId][harnessId], source: 'repo', inherited: true }
    }
    const globalRoute = snap.globalRoutes[harnessId] ?? null
    return { route: globalRoute, source: globalRoute ? 'global' : null, inherited: Boolean(globalRoute) }
  }

  if (scope === 'repo' && repoId) {
    const repoRoute = repoRoutes[repoId]?.[harnessId]
    if (repoRoute) return { route: repoRoute, source: 'repo', inherited: false }
    const globalRoute = snap.globalRoutes[harnessId] ?? null
    return { route: globalRoute, source: globalRoute ? 'global' : null, inherited: Boolean(globalRoute) }
  }

  const globalRoute = snap.globalRoutes[harnessId] ?? null
  return { route: globalRoute, source: globalRoute ? 'global' : null, inherited: false }
}

function resolveScope(scope: RouteScope, snap: PluginSnapshot): RouteScope {
  if (scope === 'workspace' && snap.focusedWorkspace?.workspaceId) return 'workspace'
  if (scope === 'repo' && snap.focusedWorkspace?.repoId) return 'repo'
  return 'global'
}

function getFallbackPolicy(snap: PluginSnapshot): FallbackPolicy {
  return snap.fallbackPolicy ?? DEFAULT_FALLBACK_POLICY
}

function defaultEngineForHarness(snap: PluginSnapshot, harness: HarnessDefinition): string {
  const ordered = sortEngines(snap, snap.engines)
  const onlineCompatible = ordered.find(
    (e) =>
      e.online &&
      (harness.apiPreference === 'anthropic'
        ? e.engine.apiSupport === 'both' || e.engine.apiSupport === 'anthropic'
        : true)
  )
  if (onlineCompatible) return onlineCompatible.engine.id
  const onlineAny = ordered.find((e) => e.online)
  if (onlineAny) return onlineAny.engine.id
  return ordered[0]?.engine.id ?? 'omlx'
}

function draftScopeKey(snap: PluginSnapshot, harnessId: string, scope: RouteScope): string {
  const effectiveScope = resolveScope(scope, snap)
  const scopeId =
    effectiveScope === 'workspace'
      ? snap.focusedWorkspace?.workspaceId ?? ''
      : effectiveScope === 'repo'
        ? snap.focusedWorkspace?.repoId ?? ''
        : 'global'
  return `${effectiveScope}:${scopeId}:${harnessId}`
}

function getOrCreateDraft(
  snap: PluginSnapshot,
  harness: HarnessDefinition,
  route: HarnessRoute | null,
  scope: RouteScope
): HarnessDraft {
  const key = draftScopeKey(snap, harness.id, scope)
  const existing = read(harnessDraftsAtom)[key]
  if (existing) return existing

  const engineId = route?.engineId ?? defaultEngineForHarness(snap, harness)
  const engineStatus = snap.engines.find((e) => e.engine.id === engineId)
  const sortedModels = sortModels(snap, engineId, engineStatus?.models ?? [])
  const discoveredIds = sortedModels.map((m) => m.id)
  const savedModel = route?.modelId ?? ''
  const isDiscovered = savedModel ? discoveredIds.includes(savedModel) : false

  return {
    engineId,
    modelId: isDiscovered ? savedModel : discoveredIds[0] ?? '',
    customModelId: savedModel && !isDiscovered ? savedModel : '',
    contextLength: route?.contextLength ?? 65536,
    reasoningEffort: route?.reasoningEffort ?? '',
    extraArgs: route?.extraArgs ?? '',
    extraEnvText: formatExtraEnv(route?.extraEnv)
  }
}

function patchHarnessDraft(
  draftKey: string,
  base: HarnessDraft,
  patch: Partial<HarnessDraft>
): void {
  update(harnessDraftsAtom, (prev) => ({
    ...prev,
    [draftKey]: { ...base, ...patch }
  }))
}

function clearHarnessDraftKey(draftKey: string): void {
  update(harnessDraftsAtom, (prev) => {
    if (!(draftKey in prev)) return prev
    const next = { ...prev }
    delete next[draftKey]
    return next
  })
}

function getEngineDraft(engine: EngineConfig): { draft: EngineDraft; isDirty: boolean } {
  const existing = read(engineDraftsAtom)[engine.id]
  if (existing) {
    const isDirty =
      existing.baseUrl !== engine.baseUrl ||
      existing.apiSupport !== engine.apiSupport ||
      existing.enabled !== engine.enabled ||
      existing.name !== engine.name
    return { draft: existing, isDirty }
  }
  return {
    draft: {
      name: engine.name,
      kind: engine.kind,
      baseUrl: engine.baseUrl,
      apiSupport: engine.apiSupport,
      enabled: engine.enabled
    },
    isDirty: false
  }
}

function patchEngineDraft(engine: EngineConfig, patch: Partial<EngineDraft>): void {
  const { draft } = getEngineDraft(engine)
  update(engineDraftsAtom, (prev) => ({
    ...prev,
    [engine.id]: { ...draft, ...patch }
  }))
}

function showError(err: unknown): void {
  const message = err instanceof Error ? err.message : String(err)
  set(bannerAtom, { tone: 'danger', text: message })
}

async function toggleFavorite(kind: 'harness' | 'engine' | 'model', id: string): Promise<void> {
  set(busyKeyAtom, `fav:${kind}:${id}`)
  try {
    const nextSnap = await plugin.request('favorites.toggle', { kind, id })
    set(snapshotAtom, nextSnap)
  } catch (err) {
    showError(err)
  } finally {
    set(busyKeyAtom, null)
  }
}

async function toggleHidden(kind: 'harness' | 'engine' | 'model', id: string): Promise<void> {
  set(busyKeyAtom, `hide:${kind}:${id}`)
  try {
    const nextSnap = await plugin.request('hidden.toggle', { kind, id })
    set(snapshotAtom, nextSnap)
  } catch (err) {
    showError(err)
  } finally {
    set(busyKeyAtom, null)
  }
}

async function refreshEngines(): Promise<void> {
  set(probingAtom, true)
  try {
    const snap = await plugin.request('engines.probe')
    set(snapshotAtom, snap)
    const online = snap.engines.filter((e) => e.online).length
    const models = snap.engines.reduce((sum, e) => sum + e.models.length, 0)
    set(bannerAtom, {
      tone: online > 0 ? 'success' : 'neutral',
      text: `Probed local engines: ${online} online, ${models} model(s) discovered.`
    })
  } catch (err) {
    showError(err)
  } finally {
    set(probingAtom, false)
    set(loadingAtom, false)
  }
}

async function discoverEngineModels(engineId: string, draftKeyToSync?: string): Promise<void> {
  set(busyKeyAtom, `discover:${engineId}`)
  try {
    const { status, snapshot } = await plugin.request('engines.discover', { engineId })
    set(snapshotAtom, snapshot)
    if (draftKeyToSync && status.models.length > 0) {
      const current = read(harnessDraftsAtom)[draftKeyToSync]
      if (current && current.engineId === engineId && !current.modelId && !current.customModelId) {
        const sorted = sortModels(snapshot, engineId, status.models)
        patchHarnessDraft(draftKeyToSync, current, { modelId: sorted[0].id })
      }
    }
    const name = status.engine.name
    if (status.online) {
      set(bannerAtom, {
        tone: status.authRequired ? 'warning' : 'success',
        text: status.authRequired
          ? `${name} is online but needs an API key (${status.models.length} fallback model found).`
          : `Discovered ${status.models.length} model(s) on ${name}.`
      })
    } else {
      set(bannerAtom, {
        tone: 'neutral',
        text:
          status.models.length > 0
            ? `${name} server is offline; found ${status.models.length} model(s) on disk.`
            : status.error || `${name} is offline at ${status.engine.baseUrl}.`
      })
    }
  } catch (err) {
    showError(err)
  } finally {
    set(busyKeyAtom, null)
  }
}

async function applyHarnessRoute(
  snap: PluginSnapshot,
  harness: HarnessDefinition,
  draft: HarnessDraft,
  scope: RouteScope
): Promise<void> {
  const chosenModel = draft.customModelId.trim() || draft.modelId.trim()
  if (!chosenModel) {
    set(bannerAtom, {
      tone: 'warning',
      text: `Pick a discovered model or enter a model ID for ${harness.name}.`
    })
    return
  }

  const wsId = snap.focusedWorkspace?.workspaceId
  const repoId = snap.focusedWorkspace?.repoId
  const effectiveScope = resolveScope(scope, snap)

  set(busyKeyAtom, `route:${harness.id}`)
  const parsedExtraEnv = parseExtraEnv(draft.extraEnvText)
  const trimmedExtraArgs = draft.extraArgs.trim()
  try {
    const nextSnap = await plugin.request('routes.set', {
      harnessId: harness.id,
      scope: effectiveScope,
      ...(effectiveScope === 'workspace' && wsId ? { workspaceId: wsId } : {}),
      ...(effectiveScope === 'repo' && repoId ? { repoId } : {}),
      route: {
        mode: 'local' as const,
        engineId: draft.engineId,
        modelId: chosenModel,
        contextLength: draft.contextLength,
        ...(draft.reasoningEffort ? { reasoningEffort: draft.reasoningEffort } : {}),
        ...(trimmedExtraArgs ? { extraArgs: trimmedExtraArgs } : {}),
        ...(parsedExtraEnv ? { extraEnv: parsedExtraEnv } : {})
      }
    })
    set(snapshotAtom, nextSnap)
    clearHarnessDraftKey(draftScopeKey(snap, harness.id, effectiveScope))
    const engineName =
      nextSnap.engines.find((e) => e.engine.id === draft.engineId)?.engine.name ?? draft.engineId
    const scopeLabel =
      effectiveScope === 'workspace'
        ? 'worktree'
        : effectiveScope === 'repo'
          ? `repo: ${snap.focusedWorkspace?.repoName ?? repoId}`
          : 'global'
    set(bannerAtom, {
      tone: 'success',
      text: `${harness.name} routed to ${engineName} · ${chosenModel} (${scopeLabel}).`
    })
  } catch (err) {
    showError(err)
  } finally {
    set(busyKeyAtom, null)
  }
}

async function clearHarnessRoute(
  snap: PluginSnapshot,
  harness: HarnessDefinition,
  scope: RouteScope
): Promise<void> {
  const wsId = snap.focusedWorkspace?.workspaceId
  const repoId = snap.focusedWorkspace?.repoId
  const effectiveScope = resolveScope(scope, snap)
  set(busyKeyAtom, `clear:${harness.id}`)
  try {
    const nextSnap = await plugin.request('routes.set', {
      harnessId: harness.id,
      scope: effectiveScope,
      ...(effectiveScope === 'workspace' && wsId ? { workspaceId: wsId } : {}),
      ...(effectiveScope === 'repo' && repoId ? { repoId } : {}),
      route: null
    })
    set(snapshotAtom, nextSnap)
    clearHarnessDraftKey(draftScopeKey(snap, harness.id, effectiveScope))
    set(bannerAtom, {
      tone: 'neutral',
      text:
        effectiveScope === 'workspace'
          ? `Cleared worktree override for ${harness.name}.`
          : effectiveScope === 'repo'
            ? `Cleared repo pin for ${harness.name}.`
            : `${harness.name} switched back to Cloud / Default.`
    })
  } catch (err) {
    showError(err)
  } finally {
    set(busyKeyAtom, null)
  }
}

async function syncHarnessFile(
  harness: HarnessDefinition,
  scopeIds?: { workspaceId?: string; repoId?: string }
): Promise<void> {
  set(busyKeyAtom, `sync:${harness.id}`)
  try {
    const { result, snapshot } = await plugin.request('config.sync', {
      harnessId: harness.id,
      ...(scopeIds?.workspaceId ? { workspaceId: scopeIds.workspaceId } : {}),
      ...(scopeIds?.repoId ? { repoId: scopeIds.repoId } : {})
    })
    set(snapshotAtom, snapshot)
    set(bannerAtom, { tone: 'success', text: result.message })
  } catch (err) {
    showError(err)
  } finally {
    set(busyKeyAtom, null)
  }
}

async function updateFallbackPolicy(patch: Partial<FallbackPolicy>): Promise<void> {
  set(busyKeyAtom, 'fallback')
  try {
    const nextSnap = await plugin.request('fallback.set', patch)
    set(snapshotAtom, nextSnap)
    const fp = getFallbackPolicy(nextSnap)
    const label =
      fp.mode === 'cloud'
        ? 'Fall back to Cloud / Default'
        : fp.mode === 'backup-engine'
          ? `Fall back to backup engine (${fp.backupEngineId || 'select one'})`
          : 'Strict (always inject local route)'
    set(bannerAtom, { tone: 'success', text: `Offline fallback: ${label}.` })
  } catch (err) {
    showError(err)
  } finally {
    set(busyKeyAtom, null)
  }
}

async function publishBotCatalog(harnessIds?: string[]): Promise<void> {
  set(busyKeyAtom, harnessIds && harnessIds.length === 1 ? `catalog:${harnessIds[0]}` : 'catalog:all')
  try {
    const res = await plugin.request(
      'bots.publishCatalog',
      harnessIds && harnessIds.length > 0 ? { harnessIds } : {}
    )
    set(snapshotAtom, res.snapshot)
    set(bannerAtom, {
      tone: res.errors.length > 0 ? 'warning' : res.harnesses.length > 0 ? 'success' : 'neutral',
      text:
        res.harnesses.length > 0
          ? `Published ${res.modelCount} local model(s) to ${res.harnesses.length} Bot/Chat harness registry file(s) without changing cloud defaults.`
          : res.errors[0] || 'No local models discovered to publish.'
    })
  } catch (err) {
    showError(err)
  } finally {
    set(busyKeyAtom, null)
  }
}

async function installMissingHarness(
  snap: PluginSnapshot,
  harness: HarnessDefinition,
  scope: 'repo' | 'workspace',
  version?: string
): Promise<void> {
  const wsId = snap.focusedWorkspace?.workspaceId
  const repoId = snap.focusedWorkspace?.repoId
  const trimmedVersion = version?.trim() || undefined

  set(confirmInstallAtom, null)
  set(busyKeyAtom, `install:${harness.id}`)
  set(bannerAtom, {
    tone: 'neutral',
    text: `Installing pinned ${harness.name}${trimmedVersion ? `@${trimmedVersion}` : ''} (${scope === 'workspace' ? 'worktree' : 'repo'})…`
  })
  try {
    const res = await plugin.request('harnesses.install', {
      harnessId: harness.id,
      scope,
      ...(scope === 'workspace' && wsId ? { workspaceId: wsId } : {}),
      ...(scope === 'repo' && repoId ? { repoId } : {}),
      ...(trimmedVersion ? { version: trimmedVersion } : {}),
      confirmed: true
    })
    set(snapshotAtom, res.snapshot)
    set(bannerAtom, { tone: 'success', text: res.message })
  } catch (err) {
    showError(err)
  } finally {
    set(busyKeyAtom, null)
  }
}

async function uninstallHarness(
  snap: PluginSnapshot,
  harness: HarnessDefinition,
  scope: 'repo' | 'workspace'
): Promise<void> {
  const wsId = snap.focusedWorkspace?.workspaceId
  const repoId = snap.focusedWorkspace?.repoId

  set(confirmUninstallAtom, null)
  set(busyKeyAtom, `uninstall:${harness.id}`)
  set(bannerAtom, {
    tone: 'neutral',
    text: `Uninstalling ${harness.name} (${scope === 'workspace' ? 'worktree' : 'repo'})…`
  })
  try {
    const res = await plugin.request('harnesses.uninstall', {
      harnessId: harness.id,
      scope,
      ...(scope === 'workspace' && wsId ? { workspaceId: wsId } : {}),
      ...(scope === 'repo' && repoId ? { repoId } : {})
    })
    set(snapshotAtom, res.snapshot)
    set(bannerAtom, { tone: 'neutral', text: res.message })
  } catch (err) {
    showError(err)
  } finally {
    set(busyKeyAtom, null)
  }
}

async function saveEngineSecretKey(engine: EngineConfig, apiKey: string | null): Promise<void> {
  set(busyKeyAtom, `secret:${engine.id}`)
  try {
    const nextSnap = await plugin.request('engines.setSecret', {
      engineId: engine.id,
      apiKey: apiKey && apiKey.trim() ? apiKey.trim() : null
    })
    set(snapshotAtom, nextSnap)
    update(engineSecretInputsAtom, (prev) => {
      const next = { ...prev }
      delete next[engine.id]
      return next
    })
    set(bannerAtom, {
      tone: apiKey ? 'success' : 'neutral',
      text: apiKey
        ? `Stored encrypted API key for ${engine.name} in OS keyring and re-probed.`
        : `Cleared stored API key for ${engine.name}.`
    })
  } catch (err) {
    showError(err)
  } finally {
    set(busyKeyAtom, null)
  }
}

async function loadOrUnloadModel(
  engineId: string,
  modelId: string,
  action: 'load' | 'unload'
): Promise<void> {
  set(busyKeyAtom, `model-${action}:${engineId}:${modelId}`)
  try {
    const res =
      action === 'load'
        ? await plugin.request('engines.loadModel', { engineId, modelId })
        : await plugin.request('engines.unloadModel', { engineId, modelId })
    set(snapshotAtom, res.snapshot)
    set(bannerAtom, { tone: res.ok ? 'success' : 'warning', text: res.message })
  } catch (err) {
    showError(err)
  } finally {
    set(busyKeyAtom, null)
  }
}

async function runEngineSmokeTest(engine: EngineConfig, modelId?: string): Promise<void> {
  set(busyKeyAtom, `smoke:${engine.id}`)
  try {
    const result = await plugin.request('engines.smokeTest', {
      engineId: engine.id,
      ...(modelId ? { modelId } : {})
    })
    update(smokeTestsAtom, (prev) => ({ ...prev, [engine.id]: result }))
    set(bannerAtom, {
      tone: result.ok ? 'success' : 'danger',
      text: `${engine.name} smoke-test: ${result.message}`
    })
  } catch (err) {
    showError(err)
  } finally {
    set(busyKeyAtom, null)
  }
}

async function saveCurrentAsPreset(): Promise<void> {
  const name = read(presetNameDraftAtom).trim()
  if (!name) {
    set(bannerAtom, { tone: 'warning', text: 'Enter a name for the preset first.' })
    return
  }
  const includeFallback = read(presetIncludeFallbackAtom)
  set(busyKeyAtom, 'preset:save')
  try {
    const nextSnap = await plugin.request('presets.save', { name, includeFallback })
    set(snapshotAtom, nextSnap)
    set(presetNameDraftAtom, '')
    set(bannerAtom, { tone: 'success', text: `Saved preset "${name}".` })
  } catch (err) {
    showError(err)
  } finally {
    set(busyKeyAtom, null)
  }
}

async function applySavedPreset(preset: SwitchboardPreset): Promise<void> {
  set(busyKeyAtom, `preset:apply:${preset.id}`)
  try {
    const res = await plugin.request('presets.apply', { id: preset.id })
    set(snapshotAtom, res.snapshot)
    set(harnessDraftsAtom, {})
    set(bannerAtom, {
      tone: 'success',
      text: `Applied preset "${res.presetName}" (${res.routeCount} local route(s)).`
    })
  } catch (err) {
    showError(err)
  } finally {
    set(busyKeyAtom, null)
  }
}

async function renameSavedPreset(id: string, name: string): Promise<void> {
  const trimmed = name.trim()
  if (!trimmed) {
    set(bannerAtom, { tone: 'warning', text: 'Preset name cannot be empty.' })
    return
  }
  set(busyKeyAtom, `preset:rename:${id}`)
  try {
    const nextSnap = await plugin.request('presets.rename', { id, name: trimmed })
    set(snapshotAtom, nextSnap)
    set(renamingPresetIdAtom, null)
    set(renamePresetValueAtom, '')
    set(bannerAtom, { tone: 'success', text: `Renamed preset to "${trimmed}".` })
  } catch (err) {
    showError(err)
  } finally {
    set(busyKeyAtom, null)
  }
}

async function deleteSavedPreset(preset: SwitchboardPreset): Promise<void> {
  set(busyKeyAtom, `preset:delete:${preset.id}`)
  try {
    const nextSnap = await plugin.request('presets.delete', { id: preset.id })
    set(snapshotAtom, nextSnap)
    if (read(renamingPresetIdAtom) === preset.id) {
      set(renamingPresetIdAtom, null)
    }
    set(bannerAtom, { tone: 'neutral', text: `Deleted preset "${preset.name}".` })
  } catch (err) {
    showError(err)
  } finally {
    set(busyKeyAtom, null)
  }
}

async function configureBridge(enabled: boolean, engineId?: string): Promise<void> {
  set(busyKeyAtom, 'bridge:configure')
  try {
    const res = await plugin.request('bridge.configure', {
      enabled,
      ...(engineId ? { engineId } : {})
    })
    set(snapshotAtom, res.snapshot)
    set(bannerAtom, {
      tone: res.bridge.running ? 'success' : 'neutral',
      text: res.bridge.running
        ? `Anthropic ↔ OpenAI bridge listening at ${res.bridge.url} -> ${res.bridge.targetEngineName ?? res.bridge.targetEngineId}.`
        : 'Stopped localhost Anthropic ↔ OpenAI bridge.'
    })
  } catch (err) {
    showError(err)
  } finally {
    set(busyKeyAtom, null)
  }
}

async function restoreHarnessFile(harnessId: string): Promise<void> {
  set(busyKeyAtom, `restore:${harnessId}`)
  try {
    const { result, snapshot } = await plugin.request('config.restore', { harnessId })
    set(snapshotAtom, snapshot)
    set(bannerAtom, { tone: 'neutral', text: result.message })
  } catch (err) {
    showError(err)
  } finally {
    set(busyKeyAtom, null)
  }
}

async function saveEngineConfig(engine: EngineConfig, draft: EngineDraft): Promise<void> {
  set(busyKeyAtom, `engine:${engine.id}`)
  try {
    const nextSnap = await plugin.request('engines.upsert', {
      id: engine.id,
      name: draft.name,
      kind: draft.kind,
      baseUrl: draft.baseUrl,
      apiSupport: draft.apiSupport,
      enabled: draft.enabled
    })
    set(snapshotAtom, nextSnap)
    update(engineDraftsAtom, (prev) => {
      const next = { ...prev }
      delete next[engine.id]
      return next
    })
    set(bannerAtom, { tone: 'success', text: `Saved and probed ${draft.name || engine.name}.` })
  } catch (err) {
    showError(err)
  } finally {
    set(busyKeyAtom, null)
  }
}

async function addCustomEngine(): Promise<void> {
  const draft = read(newEngineDraftAtom)
  if (!draft.name.trim() || !draft.baseUrl.trim()) {
    set(bannerAtom, { tone: 'warning', text: 'Enter both an engine name and base URL.' })
    return
  }
  set(busyKeyAtom, 'engine:new')
  try {
    const nextSnap = await plugin.request('engines.upsert', {
      name: draft.name.trim(),
      kind: draft.kind,
      baseUrl: draft.baseUrl.trim(),
      apiSupport: draft.apiSupport,
      ...(draft.apiKey.trim() ? { apiKey: draft.apiKey.trim() } : {}),
      enabled: true
    })
    set(snapshotAtom, nextSnap)
    set(newEngineDraftAtom, {
      name: '',
      kind: 'custom',
      baseUrl: 'http://127.0.0.1:10100',
      apiSupport: 'both',
      apiKey: '',
      enabled: true
    })
    set(bannerAtom, { tone: 'success', text: `Added endpoint ${draft.name.trim()}.` })
  } catch (err) {
    showError(err)
  } finally {
    set(busyKeyAtom, null)
  }
}

async function removeOrResetEngine(engine: EngineConfig): Promise<void> {
  set(busyKeyAtom, `engine-rm:${engine.id}`)
  try {
    const nextSnap = await plugin.request('engines.remove', { id: engine.id })
    set(snapshotAtom, nextSnap)
    update(engineDraftsAtom, (prev) => {
      const next = { ...prev }
      delete next[engine.id]
      return next
    })
    set(bannerAtom, {
      tone: 'neutral',
      text: engine.builtIn ? `Reset ${engine.name} to default URL.` : `Removed ${engine.name}.`
    })
  } catch (err) {
    showError(err)
  } finally {
    set(busyKeyAtom, null)
  }
}

async function syncAllFiles(): Promise<void> {
  set(busyKeyAtom, 'syncAll')
  try {
    const res = await plugin.request('config.syncAll')
    set(snapshotAtom, res.snapshot)
    set(bannerAtom, {
      tone: res.errors.length > 0 ? 'danger' : res.count > 0 ? 'success' : 'neutral',
      text:
        res.errors.length > 0
          ? `Synced ${res.count}, errors: ${res.errors.join('; ')}`
          : res.count > 0
            ? `Synced ${res.count} harness config file(s) with backups.`
            : 'No active global local routes to sync.'
    })
  } catch (err) {
    showError(err)
  } finally {
    set(busyKeyAtom, null)
  }
}

async function restoreAllFiles(): Promise<void> {
  set(busyKeyAtom, 'restoreAll')
  try {
    const res = await plugin.request('config.restoreAll')
    set(snapshotAtom, res.snapshot)
    set(bannerAtom, {
      tone: res.errors.length > 0 ? 'danger' : 'neutral',
      text:
        res.count > 0
          ? `Restored ${res.count} harness config file(s).`
          : 'No backed-up config files to restore.'
    })
  } catch (err) {
    showError(err)
  } finally {
    set(busyKeyAtom, null)
  }
}

async function resetAllRoutes(snap: PluginSnapshot, scope: RouteScope): Promise<void> {
  const wsId = snap.focusedWorkspace?.workspaceId
  const repoId = snap.focusedWorkspace?.repoId
  const effectiveScope = resolveScope(scope, snap)
  set(busyKeyAtom, 'resetAll')
  try {
    const nextSnap = await plugin.request('routes.resetAll', {
      scope: effectiveScope,
      ...(effectiveScope === 'workspace' && wsId ? { workspaceId: wsId } : {}),
      ...(effectiveScope === 'repo' && repoId ? { repoId } : {})
    })
    set(snapshotAtom, nextSnap)
    const scopeId =
      effectiveScope === 'workspace'
        ? wsId ?? ''
        : effectiveScope === 'repo'
          ? repoId ?? ''
          : 'global'
    const prefix = `${effectiveScope}:${scopeId}:`
    update(harnessDraftsAtom, (prev) => {
      const next: Record<string, HarnessDraft> = {}
      for (const [k, v] of Object.entries(prev)) {
        if (!k.startsWith(prefix)) next[k] = v
      }
      return next
    })
    set(bannerAtom, {
      tone: 'neutral',
      text:
        effectiveScope === 'workspace'
          ? 'Cleared all worktree overrides.'
          : effectiveScope === 'repo'
            ? `Cleared all repo pins for ${snap.focusedWorkspace?.repoName ?? repoId}.`
            : 'All global harness routes reset to Cloud / Default.'
    })
  } catch (err) {
    showError(err)
  } finally {
    set(busyKeyAtom, null)
  }
}

export function setup(ctx: PanelContext): void {
  ctx.subscriptions.push(
    plugin.on('state.changed', (nextSnap) => {
      set(snapshotAtom, nextSnap)
      set(loadingAtom, false)
    })
  )

  ctx.subscriptions.push(
    on('workspace.changed', () => {
      void plugin
        .request('state.get', { probe: false })
        .then((snap) => set(snapshotAtom, snap))
        .catch(() => {})
    })
  )

  void plugin
    .request('state.get', { probe: false })
    .then((snap) => {
      set(snapshotAtom, snap)
      set(loadingAtom, false)
      if (!snap.lastProbedAt) {
        set(probingAtom, true)
        return plugin
          .request('engines.probe')
          .then((fresh) => set(snapshotAtom, fresh))
          .finally(() => set(probingAtom, false))
      }
      return undefined
    })
    .catch((err) => {
      set(loadingAtom, false)
      showError(err)
    })
}

function formatScopedCommandPreview(
  harness: HarnessDefinition,
  install: HarnessInstallStatus | null,
  versionPin: string
): string {
  const trimmed = versionPin.trim()
  const spec = harness.install
  if (spec.strategy === 'npm' && spec.packageName) {
    const pkgSpec = trimmed ? `${spec.packageName}@${trimmed}` : spec.packageName
    return `npm install --prefix ~/.orca-switchboard/tools/<scope>/${harness.id} ${pkgSpec}`
  }
  if (spec.strategy === 'python' && spec.packageName) {
    const pkgSpec = trimmed ? `${spec.packageName}==${trimmed}` : spec.packageName
    const usesPipFallback = install?.scopedCommand?.startsWith('python3 -m venv')
    return usesPipFallback
      ? `python3 -m venv && pip install ${pkgSpec}`
      : `uv venv && uv pip install ${pkgSpec}`
  }
  return install?.scopedCommand ?? install?.globalCommand ?? ''
}

function HarnessItem({
  snap,
  harness,
  scope
}: {
  snap: PluginSnapshot
  harness: HarnessDefinition
  scope: RouteScope
}) {
  const busyKey = read(busyKeyAtom)
  const expanded = read(expandedHarnessAtom) === harness.id
  const fav = isHarnessFav(snap, harness.id)
  const hidden = isHarnessHidden(snap, harness.id)
  const { route, source: routeSource, inherited } = getEffectiveRoute(snap, harness.id, scope)
  const draftKey = draftScopeKey(snap, harness.id, scope)
  const draft = getOrCreateDraft(snap, harness, route, scope)
  const activeEngine = snap.engines.find((e) => e.engine.id === draft.engineId)
  const configFile = snap.configFiles.find((f) => f.harnessId === harness.id)
  const install = getHarnessInstall(snap, harness.id)

  // Only include active/non-hidden engines (plus whichever engine is currently selected) in the menu.
  const menuEngines = sortEngines(
    snap,
    snap.engines.filter(
      (e) =>
        e.engine.id === draft.engineId ||
        (e.engine.enabled &&
          !isEngineHidden(snap, e.engine.id) &&
          (e.online || isEngineFav(snap, e.engine.id) || e.models.length > 0))
    )
  )
  const engineOptions = (
    menuEngines.length > 0 ? menuEngines : sortEngines(snap, snap.engines).slice(0, 1)
  ).map((e) => {
    const starPrefix = isEngineFav(snap, e.engine.id) ? '★ ' : ''
    const stateText = e.online
      ? e.authRequired
        ? 'online · API key needed'
        : `online · ${e.models.length}`
      : e.models.length > 0
        ? `offline · ${e.models.length} on disk`
        : 'offline'
    return {
      value: e.engine.id,
      label: `${starPrefix}${e.engine.name} (${stateText})`
    }
  })

  // Exclude hidden models from the dropdown menu (unless currently selected on this route).
  const discoveredModels = sortModels(
    snap,
    draft.engineId,
    (activeEngine?.models ?? []).filter(
      (m) => m.id === draft.modelId || !isModelHidden(snap, draft.engineId, m.id)
    )
  )
  const modelOptions =
    discoveredModels.length > 0
      ? [
          ...discoveredModels.map((m) => ({
            value: m.id,
            label: `${isModelFav(snap, draft.engineId, m.id) ? '★ ' : ''}${m.label}`
          })),
          { value: '__custom__', label: 'Custom model ID…' }
        ]
      : [{ value: '__custom__', label: 'No models discovered — enter custom ID' }]

  const selectModelValue =
    draft.customModelId || !discoveredModels.some((m) => m.id === draft.modelId)
      ? '__custom__'
      : draft.modelId

  const activeModelId = draft.customModelId.trim() || draft.modelId.trim()
  const activeModelFav = activeModelId ? isModelFav(snap, draft.engineId, activeModelId) : false

  const routeEngineName = route
    ? snap.engines.find((e) => e.engine.id === route.engineId)?.engine.name ?? route.engineId
    : null

  const sourceSuffix =
    inherited && routeSource === 'repo'
      ? ' (repo)'
      : inherited && routeSource === 'global'
        ? ' (global)'
        : ''

  const resolvedScope = resolveScope(scope, snap)
  const scopedInstallTarget: 'repo' | 'workspace' | null =
    harness.install.supportsScopedInstall && (resolvedScope === 'repo' || resolvedScope === 'workspace')
      ? resolvedScope
      : null

  const versionPinValue =
    read(installVersionDraftsAtom)[harness.id] ?? install?.pinnedVersion ?? harness.install.pinnedVersion ?? ''

  const installButtonLabel =
    scopedInstallTarget === 'workspace' ? 'Install for Worktree' : 'Install for Repo'

  const installCommandPreview = scopedInstallTarget
    ? formatScopedCommandPreview(harness, install, versionPinValue)
    : install?.globalCommand ?? ''

  const hasExactScopedInstall =
    scopedInstallTarget === 'workspace'
      ? Boolean(install?.workspaceInstalled)
      : scopedInstallTarget === 'repo'
        ? Boolean(install?.repoInstalled)
        : false

  const confirmKey = `${harness.id}:${scopedInstallTarget ?? 'global'}`
  const awaitingInstallConfirm = Boolean(scopedInstallTarget) && read(confirmInstallAtom) === confirmKey
  const awaitingUninstallConfirm =
    Boolean(scopedInstallTarget) && read(confirmUninstallAtom) === confirmKey
  const uninstallButtonLabel =
    scopedInstallTarget === 'workspace' ? 'Uninstall from Worktree' : 'Uninstall from Repo'

  const advancedCount =
    (draft.reasoningEffort ? 1 : 0) +
    (draft.extraArgs.trim() ? 1 : 0) +
    (parseExtraEnv(draft.extraEnvText) ? 1 : 0)

  const summary =
    route && route.mode === 'local'
      ? `${routeEngineName} · ${route.modelId}${sourceSuffix}${install && !install.installed ? ' · CLI missing' : ''}`
      : install && !install.installed
        ? 'Missing CLI · expand for install options'
        : configFile?.catalogModelCount
          ? `Cloud / Default · ${configFile.catalogModelCount} Bot models synced`
          : configFile?.exists
            ? 'Cloud / Default · config detected'
            : 'Cloud / Default'

  const isBusy = busyKey !== null && busyKey.endsWith(`:${harness.id}`)

  return (
    <Box
      key={harness.id}
      background={route?.mode === 'local' ? 'card' : 'none'}
      border={route?.mode === 'local' ? 'accent' : true}
      radius="md"
      paddingX="xs"
      paddingY="xs"
    >
      <Stack gap="sm">
        <Box paddingX="xs" paddingY="xs">
          <BrandRow
            imageSrc={harnessBrandIcon(harness.id)}
            fallbackIcon={harnessIcon(harness.id)}
            title={fav ? `★ ${harness.name}` : harness.name}
            description={summary}
            listLabel={`${harness.name} header`}
            actions={
              <Row gap="xs" align="center">
                <IconButton
                  icon="star"
                  label={fav ? `Unfavourite ${harness.name}` : `Favourite ${harness.name}`}
                  tooltip={fav ? 'Remove from favourites' : 'Pin harness to top'}
                  size="xs"
                  variant={fav ? 'outline' : 'ghost'}
                  tone={fav ? 'accent' : 'neutral'}
                  disabled={busyKey === `fav:harness:${harness.id}`}
                  onPress={() => toggleFavorite('harness', harness.id)}
                />
                <IconButton
                  icon={expanded ? 'collapse' : 'expand'}
                  label={expanded ? `Collapse ${harness.name}` : `Configure ${harness.name}`}
                  tooltip={expanded ? 'Collapse' : 'Configure routing'}
                  size="xs"
                  variant="ghost"
                  onPress={() => set(expandedHarnessAtom, expanded ? null : harness.id)}
                />
              </Row>
            }
          />
        </Box>

        {expanded ? (
          <Box paddingX="xs" paddingY="xs">
            <Stack gap="md">
              {/* Status summary group */}
              <Row justify="between" align="center" wrap gap="xs">
                <Row gap="xs" align="center" wrap>
                  <Badge
                    tone={
                      route?.mode === 'local'
                        ? !inherited && scope === 'workspace'
                          ? 'warning'
                          : 'accent'
                        : 'neutral'
                    }
                  >
                    {route?.mode === 'local'
                      ? inherited
                        ? routeSource === 'repo'
                          ? 'Local · Inherited (Repo)'
                          : 'Local · Inherited (Global)'
                        : scope === 'workspace'
                          ? 'Local · Worktree'
                          : scope === 'repo'
                            ? 'Local · Repo'
                            : 'Local · Active'
                      : 'Cloud / Default'}
                  </Badge>
                  {configFile?.lastSyncedModel ? <Badge tone="success">File synced</Badge> : null}
                  {configFile?.catalogModelCount ? (
                    <Badge tone="success">
                      Bots catalog ({configFile.catalogModelCount})
                    </Badge>
                  ) : null}
                </Row>
                <Text size="xs" muted>
                  <Code>{harness.configPathLabel}</Code>
                </Text>
              </Row>

              {/* Routing surface & CLI install clarity */}
              <Row gap="xs" wrap align="center">
                {install ? (
                  <Badge
                    tone={
                      !install.installed
                        ? 'warning'
                        : install.resolvedScope === 'workspace'
                          ? 'warning'
                          : install.resolvedScope === 'repo'
                            ? 'accent'
                            : 'success'
                    }
                  >
                    {!install.installed
                      ? 'Missing CLI'
                      : install.resolvedScope === 'workspace'
                        ? 'CLI · Worktree'
                        : install.resolvedScope === 'repo'
                          ? 'CLI · Repo'
                          : 'CLI · Global'}
                  </Badge>
                ) : null}
                <Badge tone="neutral">Terminals · hook</Badge>
                {harness.supportsBotCatalog ? (
                  <Badge tone={configFile?.catalogModelCount ? 'success' : 'neutral'}>
                    Bots &amp; Chat · multi-model catalog
                  </Badge>
                ) : harness.supportsBots ? (
                  <Badge tone={configFile?.lastSyncedModel ? 'success' : 'neutral'}>
                    Bots &amp; Chat · config sync
                  </Badge>
                ) : (
                  <Badge tone="neutral">Terminal CLI only</Badge>
                )}
              </Row>

              {/* Inline install card when CLI binary is missing */}
              {install && !install.installed ? (
                <Box background="none" border="warning" radius="md" padding="sm">
                  <Stack gap="xs">
                    <Text size="xs" weight="medium">
                      {harness.name} CLI is not installed yet
                      {scopedInstallTarget
                        ? ` — isolated pinned install available for this ${scopedInstallTarget === 'workspace' ? 'worktree' : 'repo'}`
                        : ''}
                    </Text>
                    {scopedInstallTarget ? (
                      <>
                        <Input
                          label="Pinned Version"
                          placeholder={install.pinnedVersion ?? 'e.g. 1.0.0'}
                          value={versionPinValue}
                          onChange={(val) =>
                            update(installVersionDraftsAtom, (prev) => ({
                              ...prev,
                              [harness.id]: val
                            }))
                          }
                        />
                        {installCommandPreview ? (
                          <Text size="xs" muted>
                            <Code>{installCommandPreview}</Code>
                          </Text>
                        ) : null}
                        <Row gap="xs" wrap>
                          {awaitingInstallConfirm ? (
                            <>
                              <Button
                                variant="solid"
                                tone="warning"
                                size="sm"
                                icon="download"
                                disabled={busyKey !== null || !versionPinValue.trim()}
                                onPress={() =>
                                  installMissingHarness(
                                    snap,
                                    harness,
                                    scopedInstallTarget,
                                    versionPinValue
                                  )
                                }
                              >
                                {busyKey === `install:${harness.id}`
                                  ? 'Installing…'
                                  : 'Confirm Pinned Install'}
                              </Button>
                              <Button
                                variant="ghost"
                                size="sm"
                                disabled={busyKey !== null}
                                onPress={() => set(confirmInstallAtom, null)}
                              >
                                Cancel
                              </Button>
                            </>
                          ) : (
                            <Button
                              variant="solid"
                              tone="warning"
                              size="sm"
                              icon="download"
                              disabled={busyKey !== null}
                              onPress={() => set(confirmInstallAtom, confirmKey)}
                            >
                              {busyKey === `install:${harness.id}`
                                ? 'Installing…'
                                : installButtonLabel}
                            </Button>
                          )}
                        </Row>
                      </>
                    ) : (
                      <>
                        {installCommandPreview ? (
                          <Text size="xs" muted>
                            <Code>{installCommandPreview}</Code>
                          </Text>
                        ) : null}
                        <Text size="xs" muted>
                          {harness.install.supportsScopedInstall
                            ? 'Run this command in your terminal to install globally, or switch Routing Scope to This repo / This worktree for an isolated pinned install.'
                            : 'Official upstream installer — run this command in your own terminal.'}
                        </Text>
                      </>
                    )}
                  </Stack>
                </Box>
              ) : null}

              {/* Configuration fields group */}
              <Stack gap="sm">
                <Box direction="row" align="end" gap="xs">
                  <Box grow minWidth={0}>
                    <Select
                      label="Inference Engine"
                      value={draft.engineId}
                      options={
                        engineOptions.length > 0
                          ? engineOptions
                          : [{ value: 'omlx', label: 'oMLX (enable in Engines tab)' }]
                      }
                      onChange={(nextEngineId) => {
                        const nextEng = snap.engines.find((e) => e.engine.id === nextEngineId)
                        const sortedNext = sortModels(snap, nextEngineId, nextEng?.models ?? [])
                        const first = sortedNext[0]
                        patchHarnessDraft(draftKey, draft, {
                          engineId: nextEngineId,
                          modelId: first?.id ?? '',
                          customModelId: '',
                          ...(first?.contextLength
                            ? { contextLength: closestContextPreset(first.contextLength) }
                            : {})
                        })
                      }}
                    />
                  </Box>
                  <Box shrink={false}>
                    <IconButton
                      icon="search"
                      label={`Discover models for ${activeEngine?.engine.name ?? draft.engineId}`}
                      tooltip={`Discover models from ${activeEngine?.engine.name ?? draft.engineId}`}
                      size="sm"
                      variant="outline"
                      disabled={busyKey === `discover:${draft.engineId}`}
                      onPress={() => discoverEngineModels(draft.engineId, draftKey)}
                    />
                  </Box>
                </Box>

                <Box direction="row" align="end" gap="xs">
                  <Box grow minWidth={0}>
                    <Select
                      label="Model"
                      value={selectModelValue}
                      options={modelOptions}
                      onChange={(val) => {
                        if (val === '__custom__') {
                          patchHarnessDraft(draftKey, draft, { modelId: '' })
                        } else {
                          const matched = discoveredModels.find((m) => m.id === val)
                          patchHarnessDraft(draftKey, draft, {
                            modelId: val,
                            customModelId: '',
                            ...(matched?.contextLength
                              ? { contextLength: closestContextPreset(matched.contextLength) }
                              : {})
                          })
                        }
                      }}
                    />
                  </Box>
                  {activeModelId ? (
                    <Box shrink={false}>
                      <IconButton
                        icon="star"
                        label={
                          activeModelFav
                            ? `Unfavourite model ${activeModelId}`
                            : `Favourite model ${activeModelId}`
                        }
                        tooltip={activeModelFav ? 'Unfavourite model' : 'Pin model to top'}
                        size="sm"
                        variant={activeModelFav ? 'outline' : 'ghost'}
                        tone={activeModelFav ? 'accent' : 'neutral'}
                        disabled={
                          busyKey === `fav:model:${modelFavoriteKey(draft.engineId, activeModelId)}`
                        }
                        onPress={() =>
                          toggleFavorite('model', modelFavoriteKey(draft.engineId, activeModelId))
                        }
                      />
                    </Box>
                  ) : null}
                </Box>

                {selectModelValue === '__custom__' ? (
                  <Input
                    label="Custom Model ID"
                    placeholder="e.g. qwen3-coder:30b or mlx-community/Qwen3-Coder"
                    value={draft.customModelId}
                    onChange={(val) => patchHarnessDraft(draftKey, draft, { customModelId: val })}
                  />
                ) : null}

                <Select
                  label="Context Window"
                  value={String(draft.contextLength)}
                  options={CONTEXT_PRESETS.map((n) => ({
                    value: String(n),
                    label: formatContextLabel(n)
                  }))}
                  onChange={(val) =>
                    patchHarnessDraft(draftKey, draft, { contextLength: Number(val) || 65536 })
                  }
                />

                <Box background="muted" border radius="sm" paddingX="sm" paddingY="xs">
                  <Collapsible
                    title={
                      advancedCount > 0
                        ? `Advanced launch options (${advancedCount})`
                        : 'Advanced launch options'
                    }
                    description="Reasoning effort, extra CLI flags & env vars"
                  >
                    <Stack gap="sm">
                      <Select
                        label="Reasoning Effort"
                        value={draft.reasoningEffort || 'default'}
                        options={[
                          { value: 'default', label: 'Default (harness default)' },
                          { value: 'low', label: 'Low' },
                          { value: 'medium', label: 'Medium' },
                          { value: 'high', label: 'High' },
                          { value: 'max', label: 'Max' }
                        ]}
                        onChange={(val) =>
                          patchHarnessDraft(draftKey, draft, {
                            reasoningEffort: (val === 'default' ? '' : val) as '' | ReasoningEffort
                          })
                        }
                      />
                      <Input
                        label="Extra CLI Args"
                        placeholder="e.g. --max-turns 20 --verbose"
                        value={draft.extraArgs}
                        onChange={(val) =>
                          patchHarnessDraft(draftKey, draft, { extraArgs: val })
                        }
                      />
                      <Textarea
                        label="Extra Env Vars (KEY=VALUE per line)"
                        rows={2}
                        placeholder="CUSTOM_FLAG=1"
                        value={draft.extraEnvText}
                        onChange={(val) =>
                          patchHarnessDraft(draftKey, draft, { extraEnvText: val })
                        }
                      />
                    </Stack>
                  </Collapsible>
                </Box>
              </Stack>

              {/* Action group — one primary solid fill, neutral peers */}
              <Stack gap="xs">
                <Row gap="xs" wrap>
                  <Button
                    variant="solid"
                    tone="accent"
                    size="sm"
                    icon="check"
                    disabled={isBusy}
                    onPress={() => applyHarnessRoute(snap, harness, draft, scope)}
                  >
                    {scope === 'workspace'
                      ? 'Apply to Worktree'
                      : scope === 'repo'
                        ? 'Pin to Repo'
                        : 'Use Local'}
                  </Button>
                  {route?.mode === 'local' && !inherited ? (
                    <Button
                      variant="outline"
                      size="sm"
                      icon="cloud"
                      disabled={isBusy}
                      onPress={() => clearHarnessRoute(snap, harness, scope)}
                    >
                      {scope === 'workspace'
                        ? 'Clear Override'
                        : scope === 'repo'
                          ? 'Clear Repo Pin'
                          : 'Use Cloud'}
                    </Button>
                  ) : null}
                  {route?.mode === 'local' ? (
                    <Button
                      variant="outline"
                      size="sm"
                      icon="file-text"
                      tooltip={`Write to ${harness.configPathLabel} (backs up existing file)`}
                      disabled={isBusy}
                      onPress={() =>
                        syncHarnessFile(harness, {
                          ...(scope === 'workspace' && snap.focusedWorkspace?.workspaceId
                            ? { workspaceId: snap.focusedWorkspace.workspaceId }
                            : {}),
                          ...(scope === 'repo' && snap.focusedWorkspace?.repoId
                            ? { repoId: snap.focusedWorkspace.repoId }
                            : {})
                        })
                      }
                    >
                      Sync File
                    </Button>
                  ) : null}
                  {install?.installed && scopedInstallTarget && !hasExactScopedInstall ? (
                    awaitingInstallConfirm ? (
                      <>
                        <Button
                          variant="solid"
                          tone="warning"
                          size="sm"
                          icon="download"
                          disabled={busyKey !== null || !versionPinValue.trim()}
                          onPress={() =>
                            installMissingHarness(
                              snap,
                              harness,
                              scopedInstallTarget,
                              versionPinValue
                            )
                          }
                        >
                          {busyKey === `install:${harness.id}`
                            ? 'Installing…'
                            : `Confirm ${versionPinValue.trim() ? `@${versionPinValue.trim()}` : 'Install'}`}
                        </Button>
                        <Button
                          variant="ghost"
                          size="sm"
                          disabled={busyKey !== null}
                          onPress={() => set(confirmInstallAtom, null)}
                        >
                          Cancel
                        </Button>
                      </>
                    ) : (
                      <Button
                        variant="outline"
                        size="sm"
                        icon="download"
                        tooltip={`Install isolated pinned ${harness.name} CLI for this ${scopedInstallTarget === 'repo' ? 'repo' : 'worktree'}`}
                        disabled={busyKey !== null}
                        onPress={() => set(confirmInstallAtom, confirmKey)}
                      >
                        {busyKey === `install:${harness.id}` ? 'Installing…' : installButtonLabel}
                      </Button>
                    )
                  ) : null}
                  {scopedInstallTarget && hasExactScopedInstall ? (
                    awaitingUninstallConfirm ? (
                      <>
                        <Button
                          variant="solid"
                          tone="danger"
                          size="sm"
                          icon="delete"
                          disabled={busyKey !== null}
                          onPress={() => uninstallHarness(snap, harness, scopedInstallTarget)}
                        >
                          {busyKey === `uninstall:${harness.id}`
                            ? 'Uninstalling…'
                            : 'Confirm Uninstall'}
                        </Button>
                        <Button
                          variant="ghost"
                          size="sm"
                          disabled={busyKey !== null}
                          onPress={() => set(confirmUninstallAtom, null)}
                        >
                          Cancel
                        </Button>
                      </>
                    ) : (
                      <Button
                        variant="ghost"
                        tone="danger"
                        size="sm"
                        icon="delete"
                        tooltip={`Uninstall ${scopedInstallTarget === 'repo' ? 'repo' : 'worktree'}-scoped ${harness.name} CLI from ~/.orca-switchboard/tools/`}
                        disabled={busyKey !== null}
                        onPress={() => set(confirmUninstallAtom, confirmKey)}
                      >
                        {busyKey === `uninstall:${harness.id}`
                          ? 'Uninstalling…'
                          : uninstallButtonLabel}
                      </Button>
                    )
                  ) : null}
                  <Button
                    variant="ghost"
                    size="sm"
                    icon={hidden ? 'add' : 'remove'}
                    tooltip={
                      hidden
                        ? 'Show harness in main list'
                        : 'Hide unused harness into collapsed section'
                    }
                    disabled={busyKey === `hide:harness:${harness.id}`}
                    onPress={() => toggleHidden('harness', harness.id)}
                  >
                    {hidden ? 'Show' : 'Hide'}
                  </Button>
                </Row>

                <Text muted size="xs">
                  {harness.notes}
                </Text>
              </Stack>
            </Stack>
          </Box>
        ) : null}
      </Stack>
    </Box>
  )
}

function HarnessesTab({ snap }: { snap: PluginSnapshot }) {
  const scope = read(scopeAtom)
  const filter = read(harnessFilterAtom).trim().toLowerCase()
  const busyKey = read(busyKeyAtom)
  const fallback = getFallbackPolicy(snap)
  const backupModelDraft = read(backupModelInputAtom) ?? fallback.backupModelId

  const ws = snap.focusedWorkspace
  const effectiveScope = resolveScope(scope, snap)

  const rankHarness = (h: HarnessDefinition): number => {
    if (isHarnessFav(snap, h.id)) return 0
    if (getEffectiveRoute(snap, h.id, effectiveScope).route?.mode === 'local') return 1
    if (getHarnessInstall(snap, h.id)?.installed) return 2
    const cfg = snap.configFiles.find((f) => f.harnessId === h.id)
    if (cfg?.exists || cfg?.catalogModelCount) return 3
    return 4
  }

  const allSorted = [...snap.harnesses].sort((a, b) => rankHarness(a) - rankHarness(b))

  const searchMatches = filter
    ? allSorted.filter(
        (h) =>
          h.name.toLowerCase().includes(filter) ||
          h.id.toLowerCase().includes(filter) ||
          h.aliases.some((a) => a.includes(filter))
      )
    : []

  let primaryHarnesses = allSorted.filter((h) =>
    isHarnessVisibleInPrimary(snap, h.id, effectiveScope)
  )
  if (primaryHarnesses.length === 0) {
    primaryHarnesses = allSorted.filter(
      (h) => FALLBACK_STARTER_HARNESSES.has(h.id) && !isHarnessHidden(snap, h.id)
    )
  }
  const primaryIds = new Set(primaryHarnesses.map((h) => h.id))
  const otherHarnesses = allSorted.filter((h) => !primaryIds.has(h.id))

  const activeScopeMap =
    effectiveScope === 'workspace' && ws
      ? snap.workspaceRoutes[ws.workspaceId] ?? {}
      : effectiveScope === 'repo' && ws?.repoId
        ? (snap.repoRoutes ?? {})[ws.repoId] ?? {}
        : snap.globalRoutes

  const activeCount = Object.values(activeScopeMap).filter((r) => r.mode === 'local').length

  const scopeOptions: Array<{ value: RouteScope; label: string }> = [
    { value: 'global', label: 'Global (all Orca workspaces)' }
  ]
  if (ws?.repoId) {
    scopeOptions.push({
      value: 'repo',
      label: `This repo (${ws.repoName ?? ws.repoId})`
    })
  }
  if (ws) {
    scopeOptions.push({
      value: 'workspace',
      label: `This worktree (${ws.displayName})`
    })
  }

  const backupEngineOptions = [
    { value: '__none__', label: 'Select a backup engine…' },
    ...snap.engines
      .filter((e) => e.engine.enabled)
      .map((e) => ({
        value: e.engine.id,
        label: `${e.engine.name} (${e.online ? 'online' : 'offline'})`
      }))
  ]

  const fallbackSummary =
    fallback.mode === 'cloud'
      ? 'Cloud'
      : fallback.mode === 'backup-engine'
        ? `Backup: ${
            snap.engines.find((e) => e.engine.id === fallback.backupEngineId)?.engine.name ??
            (fallback.backupEngineId || 'unset')
          }`
        : 'Strict'

  return (
    <Stack gap="md">
      {/* Scope & search toolbar in a distinct card surface */}
      <Box background="card" border radius="md" padding="sm">
        <Stack gap="sm">
          {ws ? (
            <Select
              label="Routing Scope"
              value={effectiveScope}
              options={scopeOptions}
              onChange={(val) =>
                set(
                  scopeAtom,
                  val === 'workspace' ? 'workspace' : val === 'repo' ? 'repo' : 'global'
                )
              }
            />
          ) : null}
          <Input
            label="Filter harnesses"
            labelHidden
            type="search"
            placeholder="Filter all harnesses (claude, codex, freehand, omp…)"
            value={read(harnessFilterAtom)}
            onChange={(val) => set(harnessFilterAtom, val)}
          />
          {activeCount > 0 ? (
            <Row justify="between" align="center" wrap gap="xs">
              <Text size="xs" muted>
                {activeCount} harness{activeCount === 1 ? '' : 'es'} routed locally in this scope
              </Text>
              <Button
                variant="ghost"
                tone="danger"
                size="xs"
                disabled={busyKey !== null}
                onPress={() => resetAllRoutes(snap, effectiveScope)}
              >
                {effectiveScope === 'repo'
                  ? 'Clear repo pins'
                  : effectiveScope === 'workspace'
                    ? 'Clear overrides'
                    : 'Reset all to Cloud'}
              </Button>
            </Row>
          ) : null}
        </Stack>
      </Box>

      {/* Health-aware offline fallback policy */}
      <Box background="card" border radius="md" paddingX="sm" paddingY="xs">
        <Collapsible
          title={`Offline Fallback · ${fallbackSummary}`}
          description="Pre-flight check in agent.launch.before when a local engine is down"
        >
          <Stack gap="sm">
            <Select
              label="When primary local engine is offline"
              value={fallback.mode}
              options={[
                { value: 'strict', label: 'Strict — always inject configured local route' },
                { value: 'cloud', label: 'Fall back to Cloud / Default' },
                { value: 'backup-engine', label: 'Fall back to Backup Engine (then Cloud)' }
              ]}
              onChange={(val) =>
                updateFallbackPolicy({ mode: val as OfflineFallbackMode })
              }
            />
            {fallback.mode === 'backup-engine' ? (
              <Stack gap="xs">
                <Select
                  label="Backup Engine"
                  value={fallback.backupEngineId || '__none__'}
                  options={backupEngineOptions}
                  onChange={(val) =>
                    updateFallbackPolicy({ backupEngineId: val === '__none__' ? '' : val })
                  }
                />
                <Box direction="row" align="end" gap="xs">
                  <Box grow minWidth={0}>
                    <Input
                      label="Backup Model ID (optional)"
                      placeholder="Auto-pick first live model or keep route model"
                      value={backupModelDraft}
                      onChange={(val) => set(backupModelInputAtom, val)}
                    />
                  </Box>
                  <Box shrink={false}>
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={busyKey === 'fallback' || backupModelDraft === fallback.backupModelId}
                      onPress={() => {
                        void updateFallbackPolicy({ backupModelId: backupModelDraft.trim() }).then(
                          () => set(backupModelInputAtom, null)
                        )
                      }}
                    >
                      Save
                    </Button>
                  </Box>
                </Box>
              </Stack>
            ) : null}
          </Stack>
        </Collapsible>
      </Box>

      {/* Saved Switchboard Presets (with Command Palette slots 1–3) */}
      <Box background="card" border radius="md" paddingX="sm" paddingY="xs">
        <Collapsible
          title={`Saved Presets (${(snap.presets ?? []).length})`}
          description="Save & apply multi-harness route profiles (slots #1–#3 in Command Palette)"
        >
          <Stack gap="sm">
            <Stack gap="xs">
              <Box direction="row" align="end" gap="xs">
                <Box grow minWidth={0}>
                  <Input
                    label="New Preset Name"
                    placeholder="e.g. Fast Local, Deep Review, Travel"
                    value={read(presetNameDraftAtom)}
                    onChange={(val) => set(presetNameDraftAtom, val)}
                    onSubmit={() => saveCurrentAsPreset()}
                  />
                </Box>
                <Box shrink={false}>
                  <Button
                    variant="solid"
                    tone="accent"
                    size="sm"
                    icon="add"
                    disabled={busyKey !== null || !read(presetNameDraftAtom).trim()}
                    onPress={() => saveCurrentAsPreset()}
                  >
                    Save
                  </Button>
                </Box>
              </Box>
              <Switch
                label="Include offline fallback policy"
                checked={read(presetIncludeFallbackAtom)}
                onChange={(checked) => set(presetIncludeFallbackAtom, checked)}
              />
            </Stack>

            {(snap.presets ?? []).length === 0 ? (
              <Text size="xs" muted>
                No presets saved yet. Configure your global harness routes above and save them as a
                one-click profile.
              </Text>
            ) : (
              <Stack gap="xs">
                {(snap.presets ?? []).map((preset, idx) => {
                  const routeCount = Object.values(preset.routes).filter(
                    (r) => r.mode === 'local'
                  ).length
                  const isRenaming = read(renamingPresetIdAtom) === preset.id
                  const slotLabel = idx < 3 ? `#${idx + 1}` : null
                  return (
                    <Box
                      key={preset.id}
                      background="muted"
                      border
                      radius="sm"
                      padding="xs"
                    >
                      <Stack gap="xs">
                        {isRenaming ? (
                          <Row gap="xs" align="end">
                            <Box grow minWidth={0}>
                              <Input
                                label="Rename Preset"
                                value={read(renamePresetValueAtom)}
                                onChange={(val) => set(renamePresetValueAtom, val)}
                                onSubmit={() =>
                                  renameSavedPreset(preset.id, read(renamePresetValueAtom))
                                }
                              />
                            </Box>
                            <Button
                              variant="solid"
                              tone="accent"
                              size="xs"
                              disabled={busyKey !== null}
                              onPress={() =>
                                renameSavedPreset(preset.id, read(renamePresetValueAtom))
                              }
                            >
                              Save
                            </Button>
                            <Button
                              variant="ghost"
                              size="xs"
                              onPress={() => set(renamingPresetIdAtom, null)}
                            >
                              Cancel
                            </Button>
                          </Row>
                        ) : (
                          <Row justify="between" align="center" gap="xs" wrap>
                            <Row gap="xs" align="center" wrap>
                              {slotLabel ? <Badge tone="accent">{slotLabel}</Badge> : null}
                              <Text size="sm" weight="medium">
                                {preset.name}
                              </Text>
                              <Text size="xs" muted>
                                {routeCount} route{routeCount === 1 ? '' : 's'}
                                {preset.fallbackPolicy ? ' · fallback' : ''}
                              </Text>
                            </Row>
                            <Row gap="xs" align="center">
                              <Button
                                variant="outline"
                                tone="accent"
                                size="xs"
                                icon="play"
                                disabled={busyKey !== null}
                                onPress={() => applySavedPreset(preset)}
                              >
                                Apply
                              </Button>
                              <IconButton
                                icon="edit"
                                label={`Rename preset ${preset.name}`}
                                size="xs"
                                variant="ghost"
                                disabled={busyKey !== null}
                                onPress={() => {
                                  set(renamingPresetIdAtom, preset.id)
                                  set(renamePresetValueAtom, preset.name)
                                }}
                              />
                              <IconButton
                                icon="delete"
                                label={`Delete preset ${preset.name}`}
                                size="xs"
                                variant="ghost"
                                tone="danger"
                                disabled={busyKey !== null}
                                onPress={() => deleteSavedPreset(preset)}
                              />
                            </Row>
                          </Row>
                        )}
                      </Stack>
                    </Box>
                  )
                })}
              </Stack>
            )}
          </Stack>
        </Collapsible>
      </Box>

      {/* Main harness list */}
      {filter ? (
        <Stack gap="xs">
          {searchMatches.length === 0 ? (
            <EmptyState
              icon="search"
              title="No matching harnesses"
              description="Clear the filter to see your active and other Orca harnesses."
            />
          ) : (
            searchMatches.map((harness) => (
              <HarnessItem
                key={harness.id}
                snap={snap}
                harness={harness}
                scope={effectiveScope}
              />
            ))
          )}
        </Stack>
      ) : (
        <Stack gap="md">
          <Stack gap="xs">
            {primaryHarnesses.map((harness) => (
              <HarnessItem
                key={harness.id}
                snap={snap}
                harness={harness}
                scope={effectiveScope}
              />
            ))}
          </Stack>

          {otherHarnesses.length > 0 ? (
            <Box background="card" border radius="md" paddingX="sm" paddingY="xs">
              <Collapsible
                title={`Missing & unused harnesses (${otherHarnesses.length})`}
                description="Expand any missing harness to install it for the active scope"
              >
                <Stack gap="xs">
                  {otherHarnesses.map((harness) => (
                    <HarnessItem
                      key={harness.id}
                      snap={snap}
                      harness={harness}
                      scope={effectiveScope}
                    />
                  ))}
                </Stack>
              </Collapsible>
            </Box>
          ) : null}
        </Stack>
      )}
    </Stack>
  )
}

function EngineItem({ snap, status }: { snap: PluginSnapshot; status: EngineStatus }) {
  const { engine } = status
  const fav = isEngineFav(snap, engine.id)
  const { draft, isDirty } = getEngineDraft(engine)
  const busyKey = read(busyKeyAtom)
  const expanded = read(expandedEnginesAtom)[engine.id] ?? status.online
  const showAllModels = Boolean(read(expandedModelsByEngineAtom)[engine.id])
  const settingsOpen =
    read(expandedEngineSettingsAtom)[engine.id] ?? Boolean(status.authRequired)

  const isBusy =
    busyKey === `engine:${engine.id}` ||
    busyKey === `engine-rm:${engine.id}` ||
    busyKey === `discover:${engine.id}` ||
    busyKey === `secret:${engine.id}` ||
    busyKey === `smoke:${engine.id}`
  const smokeResult = read(smokeTestsAtom)[engine.id] ?? null
  const secretInput = read(engineSecretInputsAtom)[engine.id] ?? ''
  const vramLabel = formatVramBytes(status.vramUsedBytes)

  const statusTone: Tone = !engine.enabled
    ? 'neutral'
    : status.online
      ? status.authRequired
        ? 'warning'
        : 'success'
      : 'neutral'

  const statusBadgeText = !engine.enabled
    ? 'Disabled'
    : status.online
      ? status.authRequired
        ? 'Auth required'
        : status.latencyMs !== null
          ? `Online · ${status.latencyMs}ms`
          : 'Online'
      : 'Offline'

  const description = !engine.enabled
    ? `Disabled · ${engine.baseUrl}`
    : status.online
      ? status.authRequired
        ? `Auth required${status.modelCountHint ? ` · ${status.modelCountHint} models` : ''} · ${engine.baseUrl}`
        : `${status.models.length} model${status.models.length === 1 ? '' : 's'} · ${engine.baseUrl}`
      : status.models.length > 0
        ? `Offline · ${status.models.length} on disk`
        : `Offline · ${engine.baseUrl}`

  const sortedAllModels = sortModels(snap, engine.id, status.models)
  const activeModels = sortedAllModels.filter((m) => !isModelHidden(snap, engine.id, m.id))
  const hiddenModels = sortedAllModels.filter((m) => isModelHidden(snap, engine.id, m.id))
  const visibleModels = showAllModels
    ? activeModels
    : activeModels.slice(0, INITIAL_MODEL_PREVIEW)
  const engineHidden = isEngineHidden(snap, engine.id)

  return (
    <Box
      key={engine.id}
      background={status.online ? 'card' : 'none'}
      border={status.online ? (status.authRequired ? 'warning' : 'success') : true}
      radius="md"
      paddingX="xs"
      paddingY="xs"
    >
      <Stack gap="sm">
        <Box paddingX="xs" paddingY="xs">
          <BrandRow
            imageSrc={engineBrandIcon(engine.kind)}
            fallbackIcon={engineIcon(engine.kind)}
            title={fav ? `★ ${engine.name}` : engine.name}
            description={description}
            listLabel={`${engine.name} engine`}
            actions={
              <Row gap="xs" align="center">
                <IconButton
                  icon="star"
                  label={fav ? `Unfavourite ${engine.name}` : `Favourite ${engine.name}`}
                  tooltip={fav ? 'Remove from favourites' : 'Pin engine to top'}
                  size="xs"
                  variant={fav ? 'outline' : 'ghost'}
                  tone={fav ? 'accent' : 'neutral'}
                  disabled={busyKey === `fav:engine:${engine.id}`}
                  onPress={() => toggleFavorite('engine', engine.id)}
                />
                <IconButton
                  icon={expanded ? 'collapse' : 'expand'}
                  label={expanded ? `Collapse ${engine.name}` : `Inspect ${engine.name}`}
                  tooltip={expanded ? 'Collapse' : 'Inspect models & settings'}
                  size="xs"
                  variant="ghost"
                  onPress={() =>
                    update(expandedEnginesAtom, (prev) => ({ ...prev, [engine.id]: !expanded }))
                  }
                />
              </Row>
            }
          />
        </Box>

        {expanded ? (
          <Box paddingX="xs" paddingY="xs">
            <Stack gap="md">
              {/* Status, VRAM & discovery/smoke-test triggers */}
              <Row justify="between" align="center" wrap gap="xs">
                <Row gap="xs" align="center" wrap>
                  <Badge tone={statusTone}>{statusBadgeText}</Badge>
                  <Badge tone="neutral">
                    {engine.apiSupport === 'both'
                      ? 'OpenAI + Anthropic'
                      : engine.apiSupport === 'anthropic'
                        ? 'Anthropic API'
                        : 'OpenAI API'}
                  </Badge>
                  {vramLabel ? <Badge tone="accent">{vramLabel}</Badge> : null}
                  {engine.hasSecretKey || status.authSource === 'secret' ? (
                    <Badge tone="success">Encrypted key</Badge>
                  ) : status.authSource === 'local-config' ? (
                    <Badge tone="neutral">Auto-auth</Badge>
                  ) : null}
                </Row>
                <Row gap="xs" align="center">
                  {status.online ? (
                    <Button
                      variant="outline"
                      size="xs"
                      icon="activity"
                      tooltip="Send a 1-token smoke-test to verify auth, latency, and API compatibility"
                      disabled={isBusy}
                      onPress={() => runEngineSmokeTest(engine, activeModels[0]?.id)}
                    >
                      {busyKey === `smoke:${engine.id}` ? 'Testing…' : 'Test'}
                    </Button>
                  ) : null}
                  <Button
                    variant="outline"
                    size="xs"
                    icon="search"
                    disabled={isBusy}
                    onPress={() => discoverEngineModels(engine.id)}
                  >
                    Discover
                  </Button>
                </Row>
              </Row>

              {/* Inline smoke-test result */}
              {smokeResult ? (
                <Callout tone={smokeResult.ok ? 'success' : 'danger'}>
                  <Box direction="row" justify="between" align="center" gap="xs">
                    <Box grow minWidth={0}>
                      <Stack gap="xs">
                        <Text size="xs" weight="medium">
                          {smokeResult.message}
                        </Text>
                        <Row gap="xs" wrap>
                          {smokeResult.latencyMs !== null ? (
                            <Badge tone="neutral">{smokeResult.latencyMs}ms</Badge>
                          ) : null}
                          {typeof smokeResult.openaiOk === 'boolean' ? (
                            <Badge tone={smokeResult.openaiOk ? 'success' : 'danger'}>
                              OpenAI {smokeResult.openaiOk ? 'OK' : smokeResult.openaiStatus ?? 'err'}
                            </Badge>
                          ) : null}
                          {typeof smokeResult.anthropicOk === 'boolean' ? (
                            <Badge tone={smokeResult.anthropicOk ? 'success' : 'danger'}>
                              Anthropic{' '}
                              {smokeResult.anthropicOk ? 'OK' : smokeResult.anthropicStatus ?? 'err'}
                            </Badge>
                          ) : null}
                        </Row>
                      </Stack>
                    </Box>
                    <Box shrink={false}>
                      <IconButton
                        icon="close"
                        label={`Dismiss smoke-test result for ${engine.name}`}
                        size="xs"
                        variant="ghost"
                        onPress={() =>
                          update(smokeTestsAtom, (prev) => {
                            const next = { ...prev }
                            delete next[engine.id]
                            return next
                          })
                        }
                      />
                    </Box>
                  </Box>
                </Callout>
              ) : null}

              {/* Auth warning when server returned 401/403 */}
              {status.online && status.authRequired ? (
                <Callout tone="warning" icon="warning">
                  <Text size="xs">
                    {engine.name} is running at <Code>{engine.baseUrl}</Code>
                    {status.modelCountHint ? ` (${status.modelCountHint} models available)` : ''},
                    but <Code>/v1/models</Code> requires an API key. Enter it below and save.
                  </Text>
                </Callout>
              ) : null}

              {/* Interactive discovered models list with icons, stars & hide-from-menu controls */}
              {activeModels.length > 0 || hiddenModels.length > 0 ? (
                <Stack gap="sm">
                  {activeModels.length > 0 ? (
                    <Stack gap="xs">
                      <Row justify="between" align="center" wrap gap="xs">
                        <Text size="xs" muted>
                          {status.online
                            ? status.authRequired
                              ? `Fallback models (${activeModels.length})`
                              : `Discovered models (${activeModels.length})`
                            : `Local models on disk (${activeModels.length})`}
                        </Text>
                        {activeModels.length > INITIAL_MODEL_PREVIEW ? (
                          <Button
                            variant="ghost"
                            size="xs"
                            onPress={() =>
                              update(expandedModelsByEngineAtom, (prev) => ({
                                ...prev,
                                [engine.id]: !prev[engine.id]
                              }))
                            }
                          >
                            {showAllModels ? 'Show fewer' : `Show all ${activeModels.length}`}
                          </Button>
                        ) : null}
                      </Row>
                      <Stack gap="xs">
                        {visibleModels.map((m) => {
                          const mKey = modelFavoriteKey(engine.id, m.id)
                          const mFav = isModelFav(snap, engine.id, m.id)
                          const metaParts: string[] = []
                          if (m.contextLength) metaParts.push(formatContextLabel(m.contextLength))
                          const mVram = formatVramBytes(m.vramBytes)
                          if (m.source === 'disk') metaParts.push('on disk')
                          const lifecycleBusy =
                            busyKey === `model-load:${engine.id}:${m.id}` ||
                            busyKey === `model-unload:${engine.id}:${m.id}`
                          return (
                            <Box
                              key={m.id}
                              background={mFav ? 'muted' : 'none'}
                              radius="sm"
                              paddingX="xs"
                              paddingY="xs"
                            >
                              <BrandRow
                                imageSrc={modelBrandIcon(m.id)}
                                fallbackIcon={modelIcon(m.id)}
                                title={mFav ? `★ ${m.id}` : m.id}
                                description={metaParts.length > 0 ? metaParts.join(' · ') : undefined}
                                listLabel={`${m.id} model`}
                                actions={
                                  <Row gap="xs" align="center">
                                    {m.loaded ? <Badge tone="success">Loaded</Badge> : null}
                                    {mVram ? <Badge tone="accent">{mVram}</Badge> : null}
                                    {status.online && status.supportsLifecycle ? (
                                      <IconButton
                                        icon={m.loaded ? 'stop' : 'play'}
                                        label={
                                          m.loaded
                                            ? `Unload ${m.id} from memory`
                                            : `Load ${m.id} into memory`
                                        }
                                        tooltip={
                                          m.loaded
                                            ? 'Unload model from memory'
                                            : 'Preload model into memory'
                                        }
                                        size="xs"
                                        variant={m.loaded ? 'outline' : 'ghost'}
                                        tone={m.loaded ? 'warning' : 'success'}
                                        disabled={lifecycleBusy}
                                        onPress={() =>
                                          loadOrUnloadModel(
                                            engine.id,
                                            m.id,
                                            m.loaded ? 'unload' : 'load'
                                          )
                                        }
                                      />
                                    ) : null}
                                    <IconButton
                                      icon="star"
                                      label={mFav ? `Unfavourite ${m.id}` : `Favourite ${m.id}`}
                                      tooltip={mFav ? 'Unfavourite model' : 'Pin model to top'}
                                      size="xs"
                                      variant={mFav ? 'outline' : 'ghost'}
                                      tone={mFav ? 'accent' : 'neutral'}
                                      disabled={busyKey === `fav:model:${mKey}`}
                                      onPress={() => toggleFavorite('model', mKey)}
                                    />
                                    <IconButton
                                      icon="remove"
                                      label={`Hide ${m.id} from menus`}
                                      tooltip="Hide model from dropdown menus"
                                      size="xs"
                                      variant="ghost"
                                      tone="neutral"
                                      disabled={busyKey === `hide:model:${mKey}`}
                                      onPress={() => toggleHidden('model', mKey)}
                                    />
                                  </Row>
                                }
                              />
                            </Box>
                          )
                        })}
                      </Stack>
                    </Stack>
                  ) : (
                    <Text size="xs" muted>
                      All discovered models are currently hidden from menus.
                    </Text>
                  )}

                  {hiddenModels.length > 0 ? (
                    <Box background="muted" border radius="sm" paddingX="sm" paddingY="xs">
                      <Collapsible
                        title={`Hidden models (${hiddenModels.length})`}
                        description="Excluded from Model dropdown menus"
                      >
                        <Stack gap="xs">
                          {hiddenModels.map((m) => {
                            const mKey = modelFavoriteKey(engine.id, m.id)
                            return (
                              <Box key={m.id} paddingX="xs" paddingY="xs">
                                <BrandRow
                                  imageSrc={modelBrandIcon(m.id)}
                                  fallbackIcon={modelIcon(m.id)}
                                  title={m.id}
                                  description={
                                    m.contextLength ? formatContextLabel(m.contextLength) : undefined
                                  }
                                  listLabel={`${m.id} hidden model`}
                                  actions={
                                    <IconButton
                                      icon="add"
                                      label={`Show ${m.id} in menus`}
                                      tooltip="Restore model to dropdown menus"
                                      size="xs"
                                      variant="outline"
                                      disabled={busyKey === `hide:model:${mKey}`}
                                      onPress={() => toggleHidden('model', mKey)}
                                    />
                                  }
                                />
                              </Box>
                            )
                          })}
                        </Stack>
                      </Collapsible>
                    </Box>
                  ) : null}
                </Stack>
              ) : status.online ? (
                <Text size="xs" muted>
                  Server is reachable, but no models are currently loaded or listed.
                </Text>
              ) : (
                <Text size="xs" muted>
                  {status.error && status.error.includes('is running')
                    ? status.error
                    : `Not responding at ${engine.baseUrl}. Start the server or adjust the endpoint below.`}
                </Text>
              )}

              {/* Progressive disclosure for endpoint settings */}
              <Box background="muted" border radius="sm" paddingX="sm" paddingY="xs">
                <Collapsible
                  title="Connection Settings"
                  description={isDirty ? 'Unsaved changes' : engine.baseUrl}
                  open={settingsOpen}
                  onChange={(open) =>
                    update(expandedEngineSettingsAtom, (prev) => ({ ...prev, [engine.id]: open }))
                  }
                >
                  <Stack gap="sm">
                    <Switch
                      label="Probe this engine"
                      checked={draft.enabled}
                      onChange={(checked) => patchEngineDraft(engine, { enabled: checked })}
                    />

                    <Input
                      label="Base URL"
                      value={draft.baseUrl}
                      placeholder="http://127.0.0.1:8000"
                      onChange={(val) => patchEngineDraft(engine, { baseUrl: val })}
                    />

                    <Select
                      label="API Support"
                      value={draft.apiSupport}
                      options={[
                        { value: 'both', label: 'OpenAI + Anthropic (/v1 & /v1/messages)' },
                        { value: 'openai', label: 'OpenAI-compatible (/v1)' },
                        { value: 'anthropic', label: 'Anthropic-compatible (/v1/messages)' }
                      ]}
                      onChange={(val) =>
                        patchEngineDraft(engine, { apiSupport: val as EngineApiSupport })
                      }
                    />

                    <Stack gap="xs">
                      <Input
                        label="API Key (OS Keyring, encrypted)"
                        type="password"
                        value={secretInput}
                        placeholder={
                          engine.hasSecretKey
                            ? 'Encrypted key stored — enter new key to replace'
                            : status.authSource === 'local-config'
                              ? 'Auto-loaded from local config (override here)'
                              : 'Enter API key to store encrypted'
                        }
                        onChange={(val) =>
                          update(engineSecretInputsAtom, (prev) => ({ ...prev, [engine.id]: val }))
                        }
                      />
                      <Row gap="xs" wrap>
                        <Button
                          variant="outline"
                          tone="accent"
                          size="xs"
                          disabled={isBusy || !secretInput.trim()}
                          onPress={() => saveEngineSecretKey(engine, secretInput)}
                        >
                          {busyKey === `secret:${engine.id}` ? 'Saving Key…' : 'Save Key'}
                        </Button>
                        {engine.hasSecretKey ? (
                          <Button
                            variant="ghost"
                            tone="danger"
                            size="xs"
                            disabled={isBusy}
                            onPress={() => saveEngineSecretKey(engine, null)}
                          >
                            Clear Key
                          </Button>
                        ) : null}
                      </Row>
                    </Stack>

                    <Row gap="xs" wrap>
                      <Button
                        variant={isDirty ? 'solid' : 'outline'}
                        tone={isDirty ? 'accent' : 'neutral'}
                        size="sm"
                        disabled={isBusy}
                        onPress={() => saveEngineConfig(engine, draft)}
                      >
                        Save & Probe
                      </Button>
                      <Button
                        variant="ghost"
                        tone={engine.builtIn ? 'neutral' : 'danger'}
                        size="sm"
                        disabled={isBusy}
                        onPress={() => removeOrResetEngine(engine)}
                      >
                        {engine.builtIn ? 'Reset Default' : 'Remove'}
                      </Button>
                      <Button
                        variant="ghost"
                        size="sm"
                        icon={engineHidden ? 'add' : 'remove'}
                        disabled={busyKey === `hide:engine:${engine.id}`}
                        onPress={() => toggleHidden('engine', engine.id)}
                      >
                        {engineHidden ? 'Show in Menus' : 'Hide'}
                      </Button>
                    </Row>
                  </Stack>
                </Collapsible>
              </Box>
            </Stack>
          </Box>
        ) : null}
      </Stack>
    </Box>
  )
}

function EnginesTab({ snap }: { snap: PluginSnapshot }) {
  const newDraft = read(newEngineDraftAtom)
  const busyKey = read(busyKeyAtom)
  const orderedEngines = sortEngines(snap, snap.engines)
  const activeEngines = orderedEngines.filter((s) => isEngineActive(snap, s))
  const inactiveEngines = orderedEngines.filter((s) => !isEngineActive(snap, s))
  const bridge: BridgeStatus = snap.bridge ?? EMPTY_BRIDGE_STATUS
  const openAiCompatibleAll = orderedEngines.filter(
    (e) => e.engine.apiSupport === 'openai' || e.engine.apiSupport === 'both'
  )
  const openAiCompatibleEnabled = openAiCompatibleAll.filter((e) => e.engine.enabled)
  const bridgeCandidates =
    openAiCompatibleEnabled.length > 0 ? openAiCompatibleEnabled : openAiCompatibleAll
  const bridgeEngineOptions = bridgeCandidates.map((e) => ({
    value: e.engine.id,
    label: `${e.engine.name} (${e.online ? 'online' : 'offline'}${e.engine.apiSupport === 'openai' ? ' · OpenAI-only' : ''})`
  }))
  const openAiPreferred =
    bridgeCandidates.find((e) => e.engine.apiSupport === 'openai') ?? bridgeCandidates[0]
  const rawSelectedBridgeEngineId =
    read(bridgeTargetDraftAtom) ?? bridge.targetEngineId ?? openAiPreferred?.engine.id ?? ''
  const selectedBridgeEngineId = bridgeEngineOptions.some(
    (opt) => opt.value === rawSelectedBridgeEngineId
  )
    ? rawSelectedBridgeEngineId
    : bridgeEngineOptions[0]?.value ?? ''

  return (
    <Stack gap="md">
      {activeEngines.length > 0 ? (
        <Stack gap="xs">
          {activeEngines.map((status) => (
            <EngineItem key={status.engine.id} snap={snap} status={status} />
          ))}
        </Stack>
      ) : (
        <EmptyState
          icon="plug"
          title="No local engines online"
          description="Start oMLX, Ollama, LM Studio, or llama.cpp, or expand Offline engines below."
        />
      )}

      {inactiveEngines.length > 0 ? (
        <Box background="card" border radius="md" paddingX="sm" paddingY="xs">
          <Collapsible
            title={`Offline & hidden engines (${inactiveEngines.length})`}
            description="Excluded from Engine menus while offline or hidden"
          >
            <Stack gap="xs">
              {inactiveEngines.map((status) => (
                <EngineItem key={status.engine.id} snap={snap} status={status} />
              ))}
            </Stack>
          </Collapsible>
        </Box>
      ) : null}

      {/* Opt-in localhost Anthropic <-> OpenAI compatibility bridge for Claude Code */}
      <Box
        background="card"
        border={bridge.running ? 'success' : true}
        radius="md"
        paddingX="sm"
        paddingY="xs"
      >
        <Collapsible
          title={`Anthropic ↔ OpenAI Bridge · ${bridge.running ? 'Running' : 'Off'}`}
          description="Opt-in 127.0.0.1 proxy for Claude Code on OpenAI-only engines"
        >
          <Stack gap="sm">
            <Text size="xs" muted>
              Translates Anthropic <Code>/v1/messages</Code> (including streaming SSE and tool calls)
              to OpenAI <Code>/v1/chat/completions</Code> on loopback <Code>127.0.0.1</Code>.
              Disabled by default; stops cleanly when the plugin unloads.
            </Text>
            <Select
              label="Target OpenAI Engine"
              value={selectedBridgeEngineId || '__none__'}
              disabled={bridgeEngineOptions.length === 0}
              options={
                bridgeEngineOptions.length > 0
                  ? bridgeEngineOptions
                  : [{ value: '__none__', label: 'No OpenAI-compatible engines configured' }]
              }
              onChange={(val) => {
                if (val !== '__none__') set(bridgeTargetDraftAtom, val)
              }}
            />
            {bridge.running && bridge.url ? (
              <KeyValue
                label="Bridge runtime status"
                items={[
                  { label: 'Listen URL', value: bridge.url, code: true, tone: 'success' },
                  {
                    label: 'Upstream',
                    value: bridge.targetEngineName ?? bridge.targetEngineId ?? '—'
                  },
                  {
                    label: 'Requests',
                    value:
                      bridge.lastLatencyMs !== null
                        ? `${bridge.requestCount} (last ${bridge.lastLatencyMs}ms)`
                        : String(bridge.requestCount)
                  }
                ]}
              />
            ) : null}
            {bridge.lastError ? (
              <Text size="xs" tone="warning">
                Last error: {bridge.lastError}
              </Text>
            ) : null}
            <Row gap="xs" wrap>
              {bridge.running ? (
                <>
                  <Button
                    variant="outline"
                    size="sm"
                    icon="refresh"
                    disabled={
                      busyKey !== null || bridgeEngineOptions.length === 0 || !selectedBridgeEngineId
                    }
                    onPress={() => configureBridge(true, selectedBridgeEngineId)}
                  >
                    Update Target
                  </Button>
                  <Button
                    variant="solid"
                    tone="danger"
                    size="sm"
                    icon="stop"
                    disabled={busyKey !== null}
                    onPress={() => configureBridge(false)}
                  >
                    Stop Bridge
                  </Button>
                </>
              ) : (
                <Button
                  variant="solid"
                  tone="accent"
                  size="sm"
                  icon="play"
                  disabled={
                    busyKey !== null || bridgeEngineOptions.length === 0 || !selectedBridgeEngineId
                  }
                  onPress={() => configureBridge(true, selectedBridgeEngineId)}
                >
                  Enable Bridge
                </Button>
              )}
            </Row>
          </Stack>
        </Collapsible>
      </Box>

      <Box background="card" border radius="md" paddingX="sm" paddingY="xs">
        <Collapsible
          title="Add Custom Endpoint"
          description="vLLM, MLX, Magnitude, llama-swap, or LAN host"
        >
          <Stack gap="sm">
            <Input
              label="Engine Name"
              placeholder="e.g. Magnitude or Mac Studio vLLM"
              value={newDraft.name}
              onChange={(val) => update(newEngineDraftAtom, (d) => ({ ...d, name: val }))}
            />
            <Input
              label="Base URL"
              placeholder="http://127.0.0.1:10100"
              value={newDraft.baseUrl}
              onChange={(val) => update(newEngineDraftAtom, (d) => ({ ...d, baseUrl: val }))}
            />
            <Select
              label="API Support"
              value={newDraft.apiSupport}
              options={[
                { value: 'both', label: 'OpenAI + Anthropic' },
                { value: 'openai', label: 'OpenAI-compatible (/v1)' },
                { value: 'anthropic', label: 'Anthropic-compatible (/v1/messages)' }
              ]}
              onChange={(val) =>
                update(newEngineDraftAtom, (d) => ({ ...d, apiSupport: val as EngineApiSupport }))
              }
            />
            <Input
              label="API Key (optional)"
              type="password"
              placeholder="Optional token"
              value={newDraft.apiKey}
              onChange={(val) => update(newEngineDraftAtom, (d) => ({ ...d, apiKey: val }))}
            />
            <Button
              variant="solid"
              tone="accent"
              size="sm"
              icon="add"
              disabled={busyKey === 'engine:new'}
              onPress={() => addCustomEngine()}
            >
              Add & Probe Endpoint
            </Button>
          </Stack>
        </Collapsible>
      </Box>
    </Stack>
  )
}

function ConfigFileRow({
  snap,
  file
}: {
  snap: PluginSnapshot
  file: ConfigFileStatus
}) {
  const busyKey = read(busyKeyAtom)
  const harness = snap.harnesses.find((h) => h.id === file.harnessId)
  const route = snap.globalRoutes[file.harnessId]
  const fav = isHarnessFav(snap, file.harnessId)
  const isBusy =
    busyKey === `sync:${file.harnessId}` ||
    busyKey === `restore:${file.harnessId}` ||
    busyKey === `catalog:${file.harnessId}` ||
    busyKey === 'catalog:all'
  const hasLocalRoute = route?.mode === 'local'
  const hasCatalog = Boolean(file.catalogModelCount && file.catalogModelCount > 0)

  return (
    <Box
      key={file.harnessId}
      background={hasLocalRoute || file.lastSyncedModel || hasCatalog ? 'card' : 'none'}
      border={file.lastSyncedModel || hasCatalog ? 'success' : true}
      radius="md"
      padding="sm"
    >
      <Stack gap="xs">
        <BrandRow
          imageSrc={harnessBrandIcon(file.harnessId)}
          fallbackIcon={harnessIcon(file.harnessId)}
          title={fav ? `★ ${file.harnessName}` : file.harnessName}
          description={harness?.configPathLabel ?? file.path}
          listLabel={`${file.harnessName} config`}
          actions={
            <Row gap="xs" wrap>
              <Badge tone="neutral">{file.exists ? 'Exists' : 'Not created'}</Badge>
              {file.hasBackup ? <Badge tone="success">Backup</Badge> : null}
              {hasCatalog ? <Badge tone="accent">Bots catalog</Badge> : null}
            </Row>
          }
        />

        {file.lastSyncedModel || hasCatalog ? (
          <KeyValue
            label={`${file.harnessName} sync state`}
            items={[
              ...(file.lastSyncedModel
                ? [
                    {
                      label: 'Route',
                      value: `${file.lastSyncedEngine ?? 'Local'} · ${file.lastSyncedModel}`,
                      tone: 'success' as const
                    }
                  ]
                : []),
              ...(hasCatalog
                ? [
                    {
                      label: 'Bots catalog',
                      value: `${file.catalogModelCount} local model(s) registered`,
                      tone: 'accent' as const
                    }
                  ]
                : [])
            ]}
          />
        ) : null}

        <Row gap="xs" wrap>
          {hasLocalRoute && harness ? (
            <Button
              variant="outline"
              size="xs"
              icon="file-text"
              disabled={isBusy}
              onPress={() => syncHarnessFile(harness)}
            >
              Sync Local Route
            </Button>
          ) : null}
          {harness?.supportsBotCatalog ? (
            <Button
              variant="outline"
              size="xs"
              icon="bot"
              disabled={isBusy}
              onPress={() => publishBotCatalog([harness.id])}
            >
              Publish Bots Catalog
            </Button>
          ) : null}
          {!hasLocalRoute && !harness?.supportsBotCatalog ? (
            <Text size="xs" muted>
              Set a local route in Harnesses tab to sync.
            </Text>
          ) : null}
          {file.hasBackup || file.lastSyncedModel || hasCatalog ? (
            <Button
              variant="ghost"
              size="xs"
              icon="refresh"
              disabled={isBusy}
              onPress={() => restoreHarnessFile(file.harnessId)}
            >
              Restore
            </Button>
          ) : null}
        </Row>
      </Stack>
    </Box>
  )
}

function ConfigsTab({ snap }: { snap: PluginSnapshot }) {
  const busyKey = read(busyKeyAtom)

  // Order by importance: favourites -> active local routes -> backups -> existing -> rest.
  const orderedFiles = [...snap.configFiles].sort((a, b) => {
    const score = (f: ConfigFileStatus) =>
      isHarnessFav(snap, f.harnessId)
        ? 0
        : snap.globalRoutes[f.harnessId]?.mode === 'local'
          ? 1
          : f.hasBackup
            ? 2
            : f.exists
              ? 3
              : 4
    return score(a) - score(b)
  })

  const activeFiles = orderedFiles.filter(
    (f) =>
      !isHarnessHidden(snap, f.harnessId) &&
      (f.exists ||
        f.hasBackup ||
        Boolean(f.lastSyncedModel) ||
        Boolean(f.catalogModelCount) ||
        isHarnessFav(snap, f.harnessId) ||
        snap.globalRoutes[f.harnessId]?.mode === 'local')
  )
  const activeIds = new Set(activeFiles.map((f) => f.harnessId))
  const unusedFiles = orderedFiles.filter((f) => !activeIds.has(f.harnessId))

  const syncableCount = Object.values(snap.globalRoutes).filter(
    (r) => r.mode === 'local' && Boolean(r.modelId)
  ).length
  const restorableCount = snap.configFiles.filter(
    (f) => f.hasBackup || Boolean(f.lastSyncedModel) || Boolean(f.catalogModelCount)
  ).length
  const discoveredModelCount = snap.engines
    .filter((e) => e.engine.enabled && !isEngineHidden(snap, e.engine.id))
    .reduce(
      (sum, e) =>
        sum + e.models.filter((m) => !isModelHidden(snap, e.engine.id, m.id)).length,
      0
    )

  return (
    <Stack gap="md">
      {/* Orca Bots & Native Chat multi-model catalog card */}
      <Box background="card" border="accent" radius="md" padding="sm">
        <Stack gap="sm">
          <BrandRow
            imageSrc={null}
            fallbackIcon="bot"
            title="Orca Bots & Native Chat Catalog"
            description="Export all local models without changing cloud defaults"
            listLabel="Orca Bots catalog"
            actions={<Badge tone="success">Non-destructive</Badge>}
          />
          <Text size="xs" muted>
            Orca Bots and Native Chat read harness provider files instead of terminal launch hooks.
            Publish all discovered local models into Pi, OMP, OpenCode / OpenCode 2, Codex, and
            Hermes so every model shows up in Bot &amp; Chat pickers alongside cloud models.
          </Text>
          <Row gap="xs" wrap>
            <Button
              variant="solid"
              tone="accent"
              size="sm"
              icon="bot"
              disabled={busyKey !== null || discoveredModelCount === 0}
              onPress={() => publishBotCatalog()}
            >
              {discoveredModelCount > 0
                ? `Publish ${discoveredModelCount} Model${discoveredModelCount === 1 ? '' : 's'} to Bots & Chat`
                : 'Publish to Bots & Chat'}
            </Button>
          </Row>
        </Stack>
      </Box>

      <Stack gap="sm">
        <Callout tone="neutral" icon="info">
          <Text size="xs">
            Orca&apos;s launch hook routes terminal agents without touching hidden files. Sync
            individual route files when you want external terminals, Claude Bots, or IDE extensions
            (like Cline) to share the same default local model. Originals are backed up to{' '}
            <Code>.switchboard.bak</Code>.
          </Text>
        </Callout>

        <Row gap="xs" wrap>
          <Button
            variant="outline"
            tone="accent"
            size="sm"
            icon="file-text"
            disabled={busyKey !== null || syncableCount === 0}
            onPress={() => syncAllFiles()}
          >
            {syncableCount > 0 ? `Sync All Active (${syncableCount})` : 'Sync All Active'}
          </Button>
          <Button
            variant="outline"
            size="sm"
            icon="refresh"
            disabled={busyKey !== null || restorableCount === 0}
            onPress={() => restoreAllFiles()}
          >
            Restore All
          </Button>
        </Row>
      </Stack>

      {activeFiles.length > 0 ? (
        <Stack gap="xs">
          {activeFiles.map((file) => (
            <ConfigFileRow key={file.harnessId} snap={snap} file={file} />
          ))}
        </Stack>
      ) : null}

      {unusedFiles.length > 0 ? (
        <Box background="card" border radius="md" paddingX="sm" paddingY="xs">
          <Collapsible
            title={`Unused config files (${unusedFiles.length})`}
            description="Harnesses without a config file on disk or hidden"
          >
            <Stack gap="xs">
              {unusedFiles.map((file) => (
                <ConfigFileRow key={file.harnessId} snap={snap} file={file} />
              ))}
            </Stack>
          </Collapsible>
        </Box>
      ) : null}
    </Stack>
  )
}

function FeatureCard({
  icon,
  title,
  badge,
  badgeTone = 'neutral',
  body
}: {
  icon: IconName
  title: string
  badge?: string
  badgeTone?: Tone
  body: string
}) {
  return (
    <Box background="card" border radius="md" padding="sm">
      <Stack gap="xs">
        <BrandRow
          imageSrc={null}
          fallbackIcon={icon}
          title={title}
          listLabel={title}
          actions={badge ? <Badge tone={badgeTone}>{badge}</Badge> : undefined}
        />
        <Text size="xs" muted>
          {body}
        </Text>
      </Stack>
    </Box>
  )
}

function OverviewPage({ snap }: { snap: PluginSnapshot | null }) {
  const harnessCount = snap?.harnesses.length ?? 18
  const engineCount = snap?.engines.length ?? 6

  return (
    <Stack gap="md">
      <Image
        src="assets/cover.jpg"
        alt="Harness Switchboard — Local inference routing for every coding agent in Orca"
        size="full"
        fit="contain"
        rounded
      />

      <Box background="card" border="accent" radius="md" padding="sm">
        <Stack gap="sm">
          <Row justify="between" align="center" wrap gap="xs">
            <Heading level={3}>Harness Switchboard</Heading>
            <Badge tone="accent">v0.3.1</Badge>
          </Row>
          <Text size="xs" muted>
            Route any local inference engine into 18 coding agent harnesses, Orca Bots, and Native
            Chat right from Orca&apos;s sidebar — with encrypted API keys, engine lifecycle
            controls, saved presets, and an opt-in localhost Anthropic↔OpenAI bridge.
          </Text>
          <Row gap="xs" wrap>
            <Badge tone="neutral">{harnessCount} harnesses</Badge>
            <Badge tone="neutral">{engineCount}+ engines</Badge>
            <Badge tone="success">OS Keyring</Badge>
            <Badge tone="neutral">Presets</Badge>
            <Badge tone="neutral">Bridge</Badge>
          </Row>
        </Stack>
      </Box>

      <Stack gap="xs">
        <Heading level={3}>Key Features</Heading>

        <FeatureCard
          icon="bot"
          title="Orca Bots & Native Chat Local Catalog"
          badge="Non-destructive"
          badgeTone="success"
          body="Publish all discovered local models into Pi, OMP, OpenCode / OpenCode 2, Codex, and Hermes provider registries without touching your default cloud model — making every local model selectable directly inside Orca Bot & Native Chat pickers."
        />

        <FeatureCard
          icon="zap"
          title="3-Tier Launch Routing + Presets & Knobs"
          badge="Zero-touch hook"
          badgeTone="accent"
          body="Pin a local route globally, to a Git repository, or to a single worktree. Save named route presets (bound to Command Palette slots #1–#3) and pass per-route reasoning effort, extra CLI args, and extra env vars."
        />

        <FeatureCard
          icon="activity"
          title="Engine Lifecycle, VRAM & Smoke-Tests"
          badge="Live control"
          badgeTone="success"
          body="See live VRAM usage, load or unload models on Ollama, LM Studio, and oMLX directly from the sidebar, and run a 1-token completion smoke-test to verify auth, latency, and OpenAI/Anthropic compatibility."
        />

        <FeatureCard
          icon="plug"
          title="Opt-In Localhost Anthropic ↔ OpenAI Bridge"
          badge="127.0.0.1 only"
          badgeTone="neutral"
          body="Enable a zero-dependency loopback bridge (off by default) to run Claude Code against OpenAI-only servers like MLX-LM or vLLM — supporting SSE streaming, tool_use/tool_result round-trips, and failover."
        />

        <FeatureCard
          icon="settings"
          title="Encrypted OS Keyring Secrets"
          badge="secrets:own"
          badgeTone="success"
          body="API keys for LAN and remote endpoints are stored exclusively in Orca's OS keyring via orca.secrets — never persisted in plain plugin storage and never echoed back to the UI."
        />

        <FeatureCard
          icon="download"
          title="Pinned Scoped Harness Installer"
          badge="Explicit confirm"
          badgeTone="neutral"
          body="Detects missing CLIs across all 18 harnesses. For Global or script-only harnesses, shows copyable official commands for your terminal. For Repo and Worktree scopes, offers explicitly confirmed version-pinned installs isolated under ~/.orca-switchboard/tools/ with clean uninstall."
        />

        <FeatureCard
          icon="file-text"
          title="Opt-In Safe Hidden Config File Sync"
          badge=".switchboard.bak"
          badgeTone="success"
          body="Hidden agent config files are never modified implicitly during launch unless you opt into autoSyncConfigFiles. Sync on demand to share local models with external terminals or IDE extensions — originals are backed up first."
        />
      </Stack>

      <Box background="card" border radius="md" padding="sm">
        <Stack gap="xs">
          <Heading level={3}>Built-in Local Engines</Heading>
          <KeyValue
            label="Supported local engines"
            items={[
              { label: 'oMLX', value: '127.0.0.1:8000 (OpenAI + Anthropic, auto-auth)', code: true },
              { label: 'Ollama', value: '127.0.0.1:11434 (/api/tags + /api/ps)', code: true },
              { label: 'LM Studio', value: '127.0.0.1:1234 (/api/v0/models)', code: true },
              { label: 'llama.cpp', value: '127.0.0.1:8080 (llama-server)', code: true },
              { label: 'vLLM / vLLM-MLX', value: '127.0.0.1:8000 (fingerprinted)', code: true },
              { label: 'MLX-LM', value: '127.0.0.1:8081 (mlx_lm.server)', code: true },
              { label: 'Custom', value: 'Magnitude, llama-swap, LiteLLM, LAN hosts' }
            ]}
          />
        </Stack>
      </Box>

      <Box background="card" border radius="md" padding="sm">
        <Stack gap="xs">
          <Heading level={3}>Command Palette &amp; Settings</Heading>
          <KeyValue
            label="Commands and settings"
            items={[
              { label: 'Refresh', value: 'Harness Switchboard: Refresh Inference Engines' },
              { label: 'Bots Catalog', value: 'Harness Switchboard: Publish Local Models to Orca Bots & Native Chat' },
              { label: 'Sync All', value: 'Harness Switchboard: Sync Active Harnesses to Config Files' },
              { label: 'Presets', value: 'Harness Switchboard: Apply Saved Preset 1 / 2 / 3' },
              { label: 'Reset All', value: 'Harness Switchboard: Switch All Harnesses to Cloud / Default' },
              { label: 'Settings', value: 'Probe timeout · Default context · Auto-sync · Offline fallback' }
            ]}
          />
        </Stack>
      </Box>

      <Button
        variant="solid"
        tone="accent"
        size="sm"
        icon="plug"
        onPress={() => set(showOverviewAtom, false)}
      >
        Open Switchboard
      </Button>
    </Stack>
  )
}

export default function Panel() {
  const snap = read(snapshotAtom)
  const loading = read(loadingAtom)
  const probing = read(probingAtom)
  const banner = read(bannerAtom)
  const activeTab = read(activeTabAtom)
  const showOverview = read(showOverviewAtom)

  const onlineEngines = snap ? snap.engines.filter((e) => e.online).length : 0
  const activeRouteIds = new Set<string>()
  if (snap) {
    for (const [id, r] of Object.entries(snap.globalRoutes)) {
      if (r.mode === 'local') activeRouteIds.add(id)
    }
    const rId = snap.focusedWorkspace?.repoId
    if (rId) {
      for (const [id, r] of Object.entries((snap.repoRoutes ?? {})[rId] ?? {})) {
        if (r.mode === 'local') activeRouteIds.add(id)
      }
    }
    const wId = snap.focusedWorkspace?.workspaceId
    if (wId) {
      for (const [id, r] of Object.entries(snap.workspaceRoutes[wId] ?? {})) {
        if (r.mode === 'local') activeRouteIds.add(id)
      }
    }
  }
  const activeLocalRoutes = activeRouteIds.size

  return (
    <Stack gap="md">
      {/* Header — leading title, trailing status & refresh with wrap safety */}
      <Box direction="row" justify="between" align="center" wrap gap="xs">
        <Box grow minWidth={0}>
          <Stack gap="none">
            <Heading level={2}>Harness Switchboard</Heading>
            {snap?.lastProbedAt ? (
              <Text muted size="xs">
                Probed <RelativeTime at={snap.lastProbedAt} format="short" />
              </Text>
            ) : (
              <Text muted size="xs">
                Local inference router
              </Text>
            )}
          </Stack>
        </Box>
        <Box shrink={false}>
          <Row gap="xs" align="center">
            <Badge tone={onlineEngines > 0 ? 'success' : 'neutral'}>{onlineEngines} up</Badge>
            {activeLocalRoutes > 0 ? (
              <Badge tone="accent">{activeLocalRoutes} active</Badge>
            ) : null}
            <IconButton
              icon={showOverview ? 'close' : 'info'}
              label={showOverview ? 'Close features overview' : 'View all features and guide'}
              tooltip={showOverview ? 'Back to Switchboard' : 'Features & guide'}
              size="sm"
              variant={showOverview ? 'solid' : 'ghost'}
              tone={showOverview ? 'accent' : 'neutral'}
              onPress={() => update(showOverviewAtom, (v) => !v)}
            />
            <IconButton
              icon="refresh"
              label="Refresh local inference engines"
              tooltip="Probe all local engines"
              size="sm"
              variant="outline"
              disabled={probing}
              onPress={() => refreshEngines()}
            />
          </Row>
        </Box>
      </Box>

      {/* Transient feedback banner */}
      {banner && !showOverview ? (
        <Callout tone={banner.tone}>
          <Box direction="row" justify="between" align="center" gap="xs">
            <Box grow minWidth={0}>
              <Text size="xs">{banner.text}</Text>
            </Box>
            <Box shrink={false}>
              <IconButton
                icon="close"
                label="Dismiss message"
                size="xs"
                variant="ghost"
                onPress={() => set(bannerAtom, null)}
              />
            </Box>
          </Box>
        </Callout>
      ) : null}

      {/* Main view or Features Overview page */}
      {showOverview ? (
        <OverviewPage snap={snap} />
      ) : loading || !snap ? (
        <Stack gap="sm">
          <Skeleton shape="text" lines={2} label="Loading local inference engines" />
          <Skeleton shape="block" label="Loading harness routes" />
          <Skeleton shape="block" label="Loading engine statuses" />
        </Stack>
      ) : (
        <Tabs
          label="Harness Switchboard sections"
          value={activeTab}
          onChange={(val) => set(activeTabAtom, val)}
        >
          <Tab value="harnesses" label="Harnesses" icon="bot">
            <HarnessesTab snap={snap} />
          </Tab>
          <Tab value="engines" label="Engines" icon="plug">
            <EnginesTab snap={snap} />
          </Tab>
          <Tab value="configs" label="Configs" icon="file-text">
            <ConfigsTab snap={snap} />
          </Tab>
        </Tabs>
      )}
    </Stack>
  )
}

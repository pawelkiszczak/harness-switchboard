// Scenarios rendered by `orca plugin check` and `orca plugin shot --scenario <name>`.
import { defineCheck } from 'orca/testing'
import { BUILT_IN_HARNESSES, DEFAULT_ENGINES, type PluginSnapshot } from './types'

const RECENT_TS = Date.now() - 45_000

const sampleSnapshot: PluginSnapshot = {
  engines: DEFAULT_ENGINES.map((engine) => ({
    engine,
    online: engine.id === 'omlx' || engine.id === 'ollama',
    ...(engine.id === 'omlx' ? { authSource: 'local-config' as const } : {}),
    latencyMs: engine.id === 'omlx' ? 9 : engine.id === 'ollama' ? 14 : null,
    models:
      engine.id === 'omlx'
        ? [
            {
              id: 'Qwen3.6-35B-A3B-oQ8e-mtp',
              label: 'Qwen3.6-35B-A3B-oQ8e-mtp',
              contextLength: 131072,
              loaded: true,
              source: 'live'
            },
            {
              id: 'gemma-4-26B-A4B-it-MLX-8bit',
              label: 'gemma-4-26B-A4B-it-MLX-8bit',
              contextLength: 262144,
              source: 'live'
            },
            {
              id: 'Inkling-2-Mini-pi-adapted-MLX-4-8bit',
              label: 'Inkling-2-Mini-pi-adapted-MLX-4-8bit',
              contextLength: 1048576,
              source: 'live'
            },
            {
              id: 'ibm-granite--granite-docling-v2-2b-mlx',
              label: 'ibm-granite--granite-docling-v2-2b-mlx',
              contextLength: 131072,
              source: 'live'
            },
            {
              id: 'Nemotron-3.5-Transcribe-30B-A4B-EA-8bit',
              label: 'Nemotron-3.5-Transcribe-30B-A4B-EA-8bit',
              contextLength: 262144,
              source: 'live'
            }
          ]
        : engine.id === 'ollama'
          ? [
              {
                id: 'qwen3-coder:30b',
                label: 'qwen3-coder:30b (loaded)',
                contextLength: 65536,
                loaded: true,
                source: 'live'
              }
            ]
          : [],
    checkedAt: RECENT_TS
  })),
  harnesses: BUILT_IN_HARNESSES.map((h) => ({ ...h })),
  globalRoutes: {
    claude: {
      mode: 'local',
      engineId: 'omlx',
      modelId: 'Qwen3.6-35B-A3B-oQ8e-mtp',
      contextLength: 131072
    },
    codex: {
      mode: 'local',
      engineId: 'ollama',
      modelId: 'qwen3-coder:30b',
      contextLength: 65536
    }
  },
  workspaceRoutes: {},
  configFiles: BUILT_IN_HARNESSES.map((h) => ({
    harnessId: h.id,
    harnessName: h.name,
    path: h.configPathLabel,
    exists: ['claude', 'codex', 'opencode', 'pi', 'qwen'].includes(h.id),
    hasBackup: h.id === 'claude',
    lastSyncedAt: h.id === 'claude' ? RECENT_TS : null,
    lastSyncedModel: h.id === 'claude' ? 'Qwen3.6-35B-A3B-oQ8e-mtp' : null,
    lastSyncedEngine: h.id === 'claude' ? 'oMLX' : null,
    format: h.configFormat
  })),
  favorites: {
    harnesses: ['claude', 'codex'],
    engines: ['omlx'],
    models: ['omlx::Qwen3.6-35B-A3B-oQ8e-mtp']
  },
  hidden: {
    harnesses: [],
    engines: [],
    models: ['omlx::Nemotron-3.5-Transcribe-30B-A4B-EA-8bit']
  },
  focusedWorkspace: {
    workspaceId: 'repo-1::/tmp/demo',
    displayName: 'feat/local-routing',
    branch: 'feat/local-routing'
  },
  lastProbedAt: RECENT_TS
}

const authRequiredSnapshot: PluginSnapshot = {
  ...sampleSnapshot,
  engines: DEFAULT_ENGINES.map((engine) => ({
    engine,
    online: engine.id === 'omlx',
    ...(engine.id === 'omlx' ? { authRequired: true, modelCountHint: 13 } : {}),
    latencyMs: engine.id === 'omlx' ? 7 : null,
    models:
      engine.id === 'omlx'
        ? [{ id: 'Qwen3.6-35B-A3B-oQ8e-mtp', label: 'Qwen3.6-35B-A3B-oQ8e-mtp', source: 'live' }]
        : [],
    checkedAt: RECENT_TS
  })),
  globalRoutes: {}
}

const offlineSnapshot: PluginSnapshot = {
  ...sampleSnapshot,
  engines: DEFAULT_ENGINES.map((engine) => ({
    engine,
    online: false,
    latencyMs: null,
    models: [],
    checkedAt: RECENT_TS
  })),
  globalRoutes: {}
}

export default defineCheck({
  active: {
    requests: {
      'state.get': () => sampleSnapshot,
      'engines.probe': () => sampleSnapshot
    }
  },
  engines: {
    persisted: { plugin: { activeTab: 'engines' } },
    requests: {
      'state.get': () => sampleSnapshot,
      'engines.probe': () => sampleSnapshot
    }
  },
  enginesAuthRequired: {
    persisted: { plugin: { activeTab: 'engines' } },
    requests: {
      'state.get': () => authRequiredSnapshot,
      'engines.probe': () => authRequiredSnapshot
    }
  },
  configs: {
    persisted: { plugin: { activeTab: 'configs' } },
    requests: {
      'state.get': () => sampleSnapshot,
      'engines.probe': () => sampleSnapshot
    }
  },
  offline: {
    requests: {
      'state.get': () => offlineSnapshot,
      'engines.probe': () => offlineSnapshot
    }
  }
})

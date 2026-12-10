// Scenarios rendered by `orca plugin check` and `orca plugin shot --scenario <name>`.
import { defineCheck } from 'orca/testing'
import {
  BUILT_IN_HARNESSES,
  DEFAULT_ENGINES,
  DEFAULT_FALLBACK_POLICY,
  EMPTY_BRIDGE_STATUS,
  type EngineConfig,
  type HarnessInstallStatus,
  type PluginSnapshot
} from './types'

function sanitizeEngineConfig(engine: EngineConfig): EngineConfig {
  return {
    id: engine.id,
    name: engine.name,
    kind: engine.kind,
    baseUrl: engine.baseUrl,
    apiSupport: engine.apiSupport,
    enabled: engine.enabled,
    ...(engine.builtIn ? { builtIn: true } : {})
  }
}

const sampleInstalls: Record<string, HarnessInstallStatus> = Object.fromEntries(
  BUILT_IN_HARNESSES.map((h) => {
    const isGlobal = ['claude', 'codex', 'opencode', 'opencode2', 'pi'].includes(h.id)
    const isRepo = h.id === 'freehand'
    const pin = h.install.pinnedVersion ?? null
    return [
      h.id,
      {
        harnessId: h.id,
        installed: isGlobal || isRepo,
        resolvedScope: isRepo ? 'repo' : isGlobal ? 'global' : null,
        binaryPath: isRepo
          ? '~/.orca-switchboard/tools/repos/repo-1/freehand/.venv/bin/freehand'
          : isGlobal
            ? `/usr/local/bin/${h.install.bins[0]}`
            : null,
        globalInstalled: isGlobal,
        repoInstalled: isRepo,
        workspaceInstalled: false,
        supportsScopedInstall: h.install.supportsScopedInstall,
        pinnedVersion: pin,
        globalCommand:
          h.install.strategy === 'npm'
            ? `npm install -g ${h.install.packageName}${pin ? `@${pin}` : ''}`
            : h.install.strategy === 'python'
              ? `uv tool install ${h.install.packageName}${pin ? `==${pin}` : ''}`
              : `curl -fsSL ${h.install.scriptUrl} | bash`,
        scopedCommand: h.install.supportsScopedInstall
          ? h.install.strategy === 'npm'
            ? `npm install --prefix ~/.orca-switchboard/tools/<scope>/${h.id} ${h.install.packageName}${pin ? `@${pin}` : ''}`
            : `uv venv && uv pip install ${h.install.packageName}${pin ? `==${pin}` : ''}`
          : null
      }
    ]
  })
)

const RECENT_TS = Date.now() - 45_000

const sampleSnapshot: PluginSnapshot = {
  engines: DEFAULT_ENGINES.map((engine) => ({
    engine: sanitizeEngineConfig(engine),
    online: engine.id === 'omlx' || engine.id === 'ollama',
    ...(engine.id === 'omlx' ? { authSource: 'local-config' as const } : {}),
    ...(engine.id === 'ollama' ? { vramUsedBytes: 19_800_000_000 } : {}),
    ...(['ollama', 'lmstudio', 'omlx'].includes(engine.kind) ? { supportsLifecycle: true } : {}),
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
                vramBytes: 19_800_000_000,
                source: 'live'
              }
            ]
          : [],
    checkedAt: RECENT_TS
  })),
  harnesses: BUILT_IN_HARNESSES.map((h) => ({ ...h })),
  harnessInstalls: sampleInstalls,
  globalRoutes: {
    claude: {
      mode: 'local',
      engineId: 'omlx',
      modelId: 'Qwen3.6-35B-A3B-oQ8e-mtp',
      contextLength: 131072,
      reasoningEffort: 'high'
    },
    codex: {
      mode: 'local',
      engineId: 'ollama',
      modelId: 'qwen3-coder:30b',
      contextLength: 65536
    }
  },
  repoRoutes: {
    'repo-1': {
      opencode2: {
        mode: 'local',
        engineId: 'omlx',
        modelId: 'Qwen3.6-35B-A3B-oQ8e-mtp',
        contextLength: 131072
      }
    }
  },
  workspaceRoutes: {},
  presets: [
    {
      id: 'preset-fast-local',
      name: 'Fast Local',
      routes: {
        claude: {
          mode: 'local',
          engineId: 'omlx',
          modelId: 'Qwen3.6-35B-A3B-oQ8e-mtp',
          contextLength: 131072
        }
      },
      createdAt: RECENT_TS,
      updatedAt: RECENT_TS
    }
  ],
  bridge: EMPTY_BRIDGE_STATUS,
  configFiles: BUILT_IN_HARNESSES.map((h) => ({
    harnessId: h.id,
    harnessName: h.name,
    path: h.configPathLabel,
    exists: ['claude', 'codex', 'opencode', 'opencode2', 'pi', 'qwen'].includes(h.id),
    hasBackup: h.id === 'claude' || h.id === 'pi',
    lastSyncedAt: h.id === 'claude' ? RECENT_TS : null,
    lastSyncedModel: h.id === 'claude' ? 'Qwen3.6-35B-A3B-oQ8e-mtp' : null,
    lastSyncedEngine: h.id === 'claude' ? 'oMLX' : null,
    ...(h.id === 'pi' ? { catalogSyncedAt: RECENT_TS, catalogModelCount: 6 } : {}),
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
  fallbackPolicy: {
    ...DEFAULT_FALLBACK_POLICY,
    mode: 'cloud'
  },
  focusedWorkspace: {
    workspaceId: 'repo-1::/tmp/demo',
    displayName: 'feat/local-routing',
    branch: 'feat/local-routing',
    repoId: 'repo-1',
    repoName: 'harness-switchboard'
  },
  lastProbedAt: RECENT_TS
}

const authRequiredSnapshot: PluginSnapshot = {
  ...sampleSnapshot,
  engines: DEFAULT_ENGINES.map((engine) => ({
    engine: sanitizeEngineConfig(engine),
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
    engine: sanitizeEngineConfig(engine),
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

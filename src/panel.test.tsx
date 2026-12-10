// Panel tests: verifies the native Orca right-sidebar UI renders, switches tabs,
// applies local model routes per harness, and syncs config files without errors.
import { afterEach, assert, mockHost, mount, test, type TestPanel } from 'orca/testing'
import * as panel from './panel'
import {
  BUILT_IN_HARNESSES,
  DEFAULT_ENGINES,
  DEFAULT_FALLBACK_POLICY,
  EMPTY_BRIDGE_STATUS,
  type HarnessInstallStatus,
  type PluginSnapshot,
  type SwitchboardPreset
} from './types'

let view: TestPanel | undefined
afterEach(() => view?.unmount())

function makeSnapshot(overrides?: Partial<PluginSnapshot>): PluginSnapshot {
  return {
    engines: DEFAULT_ENGINES.map((engine) => ({
      engine: {
        id: engine.id,
        name: engine.name,
        kind: engine.kind,
        baseUrl: engine.baseUrl,
        apiSupport: engine.apiSupport,
        enabled: engine.enabled,
        ...(engine.builtIn ? { builtIn: true } : {})
      },
      online: engine.id === 'omlx' || engine.id === 'ollama',
      ...(['ollama', 'lmstudio', 'omlx'].includes(engine.kind) ? { supportsLifecycle: true } : {}),
      ...(engine.id === 'ollama' ? { vramUsedBytes: 18_000_000_000 } : {}),
      latencyMs: engine.id === 'omlx' ? 8 : engine.id === 'ollama' ? 12 : null,
      models:
        engine.id === 'omlx'
          ? [{ id: 'mlx-community/Qwen3-Coder-30B', label: 'mlx-community/Qwen3-Coder-30B' }]
          : engine.id === 'ollama'
            ? [{ id: 'qwen3-coder:30b', label: 'qwen3-coder:30b', loaded: true, vramBytes: 18_000_000_000 }]
            : [],
      checkedAt: 1700000000000
    })),
    harnesses: BUILT_IN_HARNESSES.map((h) => ({ ...h })),
    harnessInstalls: Object.fromEntries(
      BUILT_IN_HARNESSES.map((h): [string, HarnessInstallStatus] => {
        const pin = h.install.pinnedVersion ?? null
        return [
          h.id,
          {
            harnessId: h.id,
            installed: h.id === 'claude',
            resolvedScope: h.id === 'claude' ? 'global' : null,
            binaryPath: h.id === 'claude' ? '/usr/local/bin/claude' : null,
            globalInstalled: h.id === 'claude',
            repoInstalled: false,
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
    ),
    globalRoutes: {},
    repoRoutes: {},
    workspaceRoutes: {},
    presets: [],
    bridge: EMPTY_BRIDGE_STATUS,
    configFiles: BUILT_IN_HARNESSES.map((h) => ({
      harnessId: h.id,
      harnessName: h.name,
      path: h.configPathLabel,
      exists: h.id === 'claude',
      hasBackup: false,
      lastSyncedAt: null,
      lastSyncedModel: null,
      lastSyncedEngine: null,
      format: h.configFormat
    })),
    favorites: { harnesses: [], engines: [], models: [] },
    hidden: { harnesses: [], engines: [], models: [] },
    fallbackPolicy: { ...DEFAULT_FALLBACK_POLICY },
    focusedWorkspace: {
      workspaceId: 'ws-1',
      displayName: 'main-app',
      branch: 'main',
      repoId: 'repo-1',
      repoName: 'main-app'
    },
    lastProbedAt: 1700000000000,
    ...overrides
  }
}

test('renders harnesses, routes Claude Code to oMLX, and syncs hidden config file', async () => {
  let state = makeSnapshot()
  let syncedHarness: string | null = null

  const host = mockHost({
    requests: {
      'state.get': () => state,
      'engines.probe': () => state,
      'routes.set': ({ harnessId, route }) => {
        const nextRoutes = { ...state.globalRoutes }
        if (route) nextRoutes[harnessId] = route
        else delete nextRoutes[harnessId]
        state = { ...state, globalRoutes: nextRoutes }
        return state
      },
      'config.sync': ({ harnessId }) => {
        syncedHarness = harnessId
        state = {
          ...state,
          configFiles: state.configFiles.map((f) =>
            f.harnessId === harnessId
              ? {
                  ...f,
                  exists: true,
                  hasBackup: true,
                  lastSyncedAt: 1700000000001,
                  lastSyncedEngine: 'oMLX',
                  lastSyncedModel: 'mlx-community/Qwen3-Coder-30B'
                }
              : f
          )
        }
        return {
          result: {
            ok: true,
            harnessId,
            path: '~/.claude/settings.json',
            action: 'synced',
            message: 'Synced Claude Code to oMLX.',
            configFile: state.configFiles[0]
          },
          snapshot: state
        }
      }
    }
  })

  view = await mount(panel, { host })

  // Shows online engines badge
  assert.ok(view.find({ text: '2 up' }))

  // Apply local route for Claude Code (expanded by default)
  await view.press({ text: 'Use Local' })
  assert.equal(state.globalRoutes.claude?.engineId, 'omlx')
  assert.equal(state.globalRoutes.claude?.modelId, 'mlx-community/Qwen3-Coder-30B')
  assert.ok(view.find({ text: '1 active' }))

  // Sync to hidden config file
  await view.press({ text: 'Sync File' })
  assert.equal(syncedHarness, 'claude')
  assert.ok(view.find({ text: /Synced Claude Code/ }))

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
})

test('publishes local catalog to Orca Bots & Native Chat from Configs tab', async () => {
  let state = makeSnapshot()
  let publishCalled = false

  const host = mockHost({
    requests: {
      'state.get': () => state,
      'engines.probe': () => state,
      'bots.publishCatalog': () => {
        publishCalled = true
        state = {
          ...state,
          configFiles: state.configFiles.map((f) =>
            ['pi', 'omp', 'opencode', 'opencode2', 'codex', 'hermes'].includes(f.harnessId)
              ? {
                  ...f,
                  exists: true,
                  hasBackup: true,
                  catalogSyncedAt: 1700000000005,
                  catalogModelCount: 2
                }
              : f
          )
        }
        return {
          harnesses: ['pi', 'omp', 'opencode', 'opencode2', 'codex', 'hermes'],
          modelCount: 2,
          errors: [],
          snapshot: state
        }
      }
    }
  })

  view = await mount(panel, { host, persisted: { plugin: { activeTab: 'configs' } } })

  await view.press({ text: /Publish 2 Models to Bots & Chat/ })
  assert.equal(publishCalled, true)
  assert.ok(view.find({ text: /Published 2 local model/ }))

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
})

test('installs a missing harness for Repo scope with explicit two-step pinned confirmation (no global install button)', async () => {
  let state = makeSnapshot({
    harnessInstalls: Object.fromEntries(
      BUILT_IN_HARNESSES.map((h): [string, HarnessInstallStatus] => {
        const pin = h.install.pinnedVersion ?? null
        return [
          h.id,
          {
            harnessId: h.id,
            installed: false,
            resolvedScope: null,
            binaryPath: null,
            globalInstalled: false,
            repoInstalled: false,
            workspaceInstalled: false,
            supportsScopedInstall: h.install.supportsScopedInstall,
            pinnedVersion: pin,
            globalCommand: `npm install -g ${h.install.packageName ?? h.id}${pin ? `@${pin}` : ''}`,
            scopedCommand: h.install.supportsScopedInstall
              ? `npm install --prefix ~/.orca-switchboard/tools/<scope>/${h.id} ${h.install.packageName ?? h.id}${pin ? `@${pin}` : ''}`
              : null
          }
        ]
      })
    )
  })
  let installedReq: {
    harnessId: string
    scope: string
    repoId?: string
    version?: string
    confirmed?: boolean
  } | null = null

  const host = mockHost({
    requests: {
      'state.get': () => state,
      'engines.probe': () => state,
      'harnesses.install': ({ harnessId, scope, repoId, version, confirmed }) => {
        installedReq = { harnessId, scope, repoId, version, confirmed }
        const updatedStatus: HarnessInstallStatus = {
          ...state.harnessInstalls[harnessId],
          installed: true,
          resolvedScope: scope,
          binaryPath: `/tmp/tools/${harnessId}/bin/${harnessId}`,
          repoInstalled: scope === 'repo',
          workspaceInstalled: scope === 'workspace'
        }
        state = {
          ...state,
          harnessInstalls: { ...state.harnessInstalls, [harnessId]: updatedStatus }
        }
        return {
          ok: true,
          harnessId,
          scope,
          command: `npm install --prefix ... @anthropic-ai/claude-code@${version}`,
          message: `Installed Claude Code (${version}) for ${scope}.`,
          status: updatedStatus,
          snapshot: state
        }
      }
    }
  })

  // In Global scope, no in-plugin install button is rendered — only copyable command text
  view = await mount(panel, { host, persisted: { plugin: { activeTab: 'harnesses', scope: 'global' } } })
  assert.equal(view.find({ text: 'Install Globally' }), null)
  assert.ok(view.find({ text: /Run this command in your terminal/ }))
  await view.unmount()

  // In Repo scope, two-step explicit confirmation sends confirmed: true and pinned version
  view = await mount(panel, { host, persisted: { plugin: { activeTab: 'harnesses', scope: 'repo' } } })
  await view.press({ text: 'Install for Repo' })
  assert.equal(installedReq, null)

  await view.press({ text: 'Confirm Pinned Install' })
  assert.deepEqual(installedReq, {
    harnessId: 'claude',
    scope: 'repo',
    repoId: 'repo-1',
    version: '2.1.337',
    confirmed: true
  })
  assert.ok(view.find({ text: /Installed Claude Code/ }))

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
})

test('uninstalls a repo-scoped harness with inline two-step confirmation (no global uninstall)', async () => {
  let state = makeSnapshot()
  state = {
    ...state,
    harnessInstalls: {
      ...state.harnessInstalls,
      claude: {
        ...state.harnessInstalls.claude,
        installed: true,
        resolvedScope: 'repo',
        repoInstalled: true,
        globalInstalled: false
      }
    }
  }
  let uninstallReq: { harnessId: string; scope: string; repoId?: string } | null = null

  const host = mockHost({
    requests: {
      'state.get': () => state,
      'engines.probe': () => state,
      'harnesses.uninstall': ({ harnessId, scope, repoId }) => {
        uninstallReq = { harnessId, scope, repoId }
        const updatedStatus: HarnessInstallStatus = {
          ...state.harnessInstalls[harnessId],
          installed: false,
          resolvedScope: null,
          binaryPath: null,
          repoInstalled: false
        }
        state = {
          ...state,
          harnessInstalls: { ...state.harnessInstalls, [harnessId]: updatedStatus }
        }
        return {
          ok: true,
          harnessId,
          scope,
          command: 'rm -rf ~/.orca-switchboard/tools/repos/repo-1/claude',
          message: 'Removed Claude Code from repo scope.',
          status: updatedStatus,
          snapshot: state
        }
      }
    }
  })

  view = await mount(panel, { host, persisted: { plugin: { activeTab: 'harnesses', scope: 'repo' } } })

  // First click arms inline confirmation without calling worker yet
  await view.press({ text: 'Uninstall from Repo' })
  assert.equal(uninstallReq, null)

  // Second click confirms and uninstalls
  await view.press({ text: 'Confirm Uninstall' })
  assert.deepEqual(uninstallReq, { harnessId: 'claude', scope: 'repo', repoId: 'repo-1' })
  assert.ok(view.find({ text: /Removed Claude Code from repo scope/ }))

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
})

test('runs engine smoke-test, saves encrypted API key, and enables localhost bridge from Engines tab', async () => {
  let state = makeSnapshot()
  let smokedEngine: string | null = null
  let bridgeEnabled = false

  const host = mockHost({
    requests: {
      'state.get': () => state,
      'engines.probe': () => state,
      'engines.smokeTest': ({ engineId }) => {
        smokedEngine = engineId
        return {
          ok: true,
          engineId,
          modelId: 'mlx-community/Qwen3-Coder-30B',
          latencyMs: 22,
          openaiOk: true,
          openaiStatus: 200,
          anthropicOk: true,
          anthropicStatus: 200,
          message: 'Smoke-test OK (22ms)',
          checkedAt: 1700000000010
        }
      },
      'bridge.configure': ({ enabled, engineId }) => {
        bridgeEnabled = enabled
        const bridge = {
          enabled,
          running: enabled,
          url: enabled ? 'http://127.0.0.1:43210' : null,
          targetEngineId: enabled ? engineId ?? 'mlxlm' : null,
          targetEngineName: enabled ? 'MLX-LM' : null,
          requestCount: 0,
          lastLatencyMs: null,
          lastError: null
        }
        state = { ...state, bridge }
        return { bridge, snapshot: state }
      }
    }
  })

  view = await mount(panel, { host, persisted: { plugin: { activeTab: 'engines' } } })

  // Run smoke-test on the first online engine (oMLX)
  const testButtons = view.findAll({ role: 'button', text: 'Test' })
  assert.ok(testButtons.length >= 1)
  await view.press(testButtons[0])
  assert.equal(smokedEngine, 'omlx')
  assert.ok(view.find({ text: /Smoke-test OK/ }))

  // Expand the opt-in Anthropic <-> OpenAI Bridge collapsible and enable it
  await view.toggle({ text: /Anthropic ↔ OpenAI Bridge/ })
  await view.press({ text: 'Enable Bridge' })
  assert.equal(bridgeEnabled, true)
  assert.ok(view.find({ text: /127\.0\.0\.1:43210/ }))

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
})

test('stores and clears encrypted engine API key from Engines tab', async () => {
  let state = makeSnapshot({
    engines: makeSnapshot().engines.map((e) =>
      e.engine.id === 'omlx'
        ? { ...e, authRequired: true, error: 'API key required' }
        : e
    )
  })
  const secretCalls: Array<{ engineId: string; apiKey: string | null }> = []

  const host = mockHost({
    requests: {
      'state.get': () => state,
      'engines.probe': () => state,
      'engines.setSecret': ({ engineId, apiKey }) => {
        secretCalls.push({ engineId, apiKey })
        state = {
          ...state,
          engines: state.engines.map((e) => {
            if (e.engine.id !== engineId) return e
            const { authSource: _prevAuth, ...rest } = e
            return {
              ...rest,
              authRequired: !apiKey,
              ...(apiKey ? { authSource: 'secret' as const } : {}),
              engine: {
                ...e.engine,
                hasSecretKey: Boolean(apiKey)
              }
            }
          })
        }
        return state
      }
    }
  })

  view = await mount(panel, { host, persisted: { plugin: { activeTab: 'engines' } } })

  // authRequired defaults Connection Settings open; enter key and Save Key
  const keyInput = { label: 'API Key (OS Keyring, encrypted)' }
  await view.type(keyInput, 'omlx-keyring-secret')
  await view.press({ text: 'Save Key' })

  assert.deepEqual(secretCalls[0], { engineId: 'omlx', apiKey: 'omlx-keyring-secret' })
  assert.ok(view.find({ text: 'Encrypted key' }))

  // Re-open Connection Settings (auto-closes once authRequired clears) to verify cleared input and Clear Key
  await view.toggle({ text: /Connection Settings/ })
  assert.equal(view.valueOf(keyInput), '')

  // Clear Key removes secret and badge
  await view.press({ text: 'Clear Key' })
  assert.deepEqual(view.errors, [])
  assert.deepEqual(secretCalls[1], { engineId: 'omlx', apiKey: null })
  assert.ok(view.find({ text: /Cleared stored API key/ }))
  assert.equal(view.find({ text: 'Encrypted key' }), null)

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
})

test('renders distinct Loaded badge and triggers Load/Unload model lifecycle controls', async () => {
  let state = makeSnapshot({
    engines: makeSnapshot().engines.map((e) =>
      e.engine.id === 'ollama'
        ? {
            ...e,
            online: true,
            supportsLifecycle: true,
            models: [
              { id: 'qwen3-coder:30b', label: 'qwen3-coder:30b (loaded)', loaded: true, vramBytes: 18_000_000_000 },
              { id: 'gemma3:27b', label: 'gemma3:27b', loaded: false }
            ]
          }
        : e
    )
  })
  const lifecycleCalls: Array<{ action: 'load' | 'unload'; engineId: string; modelId: string }> = []

  const host = mockHost({
    requests: {
      'state.get': () => state,
      'engines.probe': () => state,
      'engines.loadModel': ({ engineId, modelId }) => {
        lifecycleCalls.push({ action: 'load', engineId, modelId })
        state = {
          ...state,
          engines: state.engines.map((e) =>
            e.engine.id === engineId
              ? {
                  ...e,
                  models: e.models.map((m) =>
                    m.id === modelId ? { ...m, loaded: true, vramBytes: 16_000_000_000 } : m
                  )
                }
              : e
          )
        }
        return { ok: true, message: `Loaded ${modelId}`, snapshot: state }
      },
      'engines.unloadModel': ({ engineId, modelId }) => {
        lifecycleCalls.push({ action: 'unload', engineId, modelId })
        state = {
          ...state,
          engines: state.engines.map((e) =>
            e.engine.id === engineId
              ? {
                  ...e,
                  models: e.models.map((m) => {
                    if (m.id !== modelId) return m
                    const { vramBytes: _prevVram, ...rest } = m
                    return { ...rest, loaded: false }
                  })
                }
              : e
          )
        }
        return { ok: true, message: `Unloaded ${modelId}`, snapshot: state }
      }
    }
  })

  view = await mount(panel, { host, persisted: { plugin: { activeTab: 'engines' } } })

  // Distinct success Loaded badge on loaded model
  const loadedBadges = view.findAll({ type: 'Badge', text: 'Loaded' })
  assert.equal(loadedBadges.length, 1)
  assert.equal(loadedBadges[0]?.props.tone, 'success')

  // Unload loaded model
  await view.press({ label: 'Unload qwen3-coder:30b from memory' })
  await view.settled()
  assert.deepEqual(view.errors, [])
  assert.deepEqual(lifecycleCalls[0], {
    action: 'unload',
    engineId: 'ollama',
    modelId: 'qwen3-coder:30b'
  })
  assert.ok(view.find({ text: /Unloaded qwen3-coder:30b/ }))
  assert.equal(view.findAll({ type: 'Badge', text: 'Loaded' }).length, 0)

  // Load unloaded model
  await view.press({ label: 'Load gemma3:27b into memory' })
  await view.settled()
  assert.deepEqual(lifecycleCalls[1], {
    action: 'load',
    engineId: 'ollama',
    modelId: 'gemma3:27b'
  })
  assert.equal(view.findAll({ type: 'Badge', text: 'Loaded' }).length, 1)

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
})

test('creates, renames, applies, and deletes Saved Presets from Harnesses tab', async () => {
  let state = makeSnapshot({
    globalRoutes: {
      claude: {
        mode: 'local',
        engineId: 'omlx',
        modelId: 'mlx-community/Qwen3-Coder-30B',
        contextLength: 65536
      }
    }
  })
  const calls: string[] = []

  const host = mockHost({
    requests: {
      'state.get': () => state,
      'engines.probe': () => state,
      'presets.save': ({ name, includeFallback }) => {
        calls.push(`save:${name}:${Boolean(includeFallback)}`)
        const preset: SwitchboardPreset = {
          id: 'preset-1',
          name,
          routes: { ...state.globalRoutes },
          createdAt: 1700000000100,
          updatedAt: 1700000000100
        }
        state = { ...state, presets: [preset] }
        return state
      },
      'presets.rename': ({ id, name }) => {
        calls.push(`rename:${id}:${name}`)
        state = {
          ...state,
          presets: state.presets.map((p) => (p.id === id ? { ...p, name } : p))
        }
        return state
      },
      'presets.apply': ({ id }) => {
        calls.push(`apply:${id}`)
        const found = state.presets.find((p) => p.id === id)!
        state = { ...state, globalRoutes: { ...found.routes } }
        return { presetName: found.name, routeCount: 1, snapshot: state }
      },
      'presets.delete': ({ id }) => {
        calls.push(`delete:${id}`)
        state = { ...state, presets: state.presets.filter((p) => p.id !== id) }
        return state
      }
    }
  })

  view = await mount(panel, { host, persisted: { plugin: { activeTab: 'harnesses' } } })

  // Expand Saved Presets and create one
  await view.toggle({ text: /Saved Presets/ })
  await view.type({ label: 'New Preset Name' }, 'Fast Local')
  await view.press({ role: 'button', text: 'Save' })
  assert.ok(view.find({ text: 'Fast Local' }))
  assert.ok(view.find({ text: '#1' }))

  // Rename preset (second Save button belongs to Rename Preset inline form)
  await view.press({ label: 'Rename preset Fast Local' })
  await view.type({ label: 'Rename Preset' }, 'Deep Review', { replace: true })
  const saveButtons = view.findAll({ role: 'button', text: 'Save' })
  assert.equal(saveButtons.length, 2)
  await view.press(saveButtons[1])
  assert.ok(view.find({ text: 'Deep Review' }))

  // Apply preset
  await view.press({ role: 'button', text: 'Apply' })
  assert.ok(view.find({ text: /Applied preset "Deep Review"/ }))

  // Delete preset
  await view.press({ label: 'Delete preset Deep Review' })
  assert.equal(view.find({ text: 'Deep Review' }), null)
  assert.ok(view.find({ text: /Saved Presets \(0\)/ }))

  assert.deepEqual(calls, [
    'save:Fast Local:false',
    'rename:preset-1:Deep Review',
    'apply:preset-1',
    'delete:preset-1'
  ])
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
})

test('isolates and resets harness draft state when switching Routing Scope', async () => {
  let state = makeSnapshot({
    globalRoutes: {
      claude: {
        mode: 'local',
        engineId: 'omlx',
        modelId: 'mlx-community/Qwen3-Coder-30B',
        contextLength: 65536
      }
    },
    repoRoutes: {
      'repo-1': {
        claude: {
          mode: 'local',
          engineId: 'ollama',
          modelId: 'qwen3-coder:30b',
          contextLength: 131072
        }
      }
    }
  })

  const host = mockHost({
    requests: {
      'state.get': () => state,
      'engines.probe': () => state,
      'routes.set': ({ harnessId, scope, repoId, route }) => {
        if (scope === 'repo' && repoId) {
          const nextRepo = { ...(state.repoRoutes[repoId] ?? {}) }
          if (route) nextRepo[harnessId] = route
          else delete nextRepo[harnessId]
          state = { ...state, repoRoutes: { ...state.repoRoutes, [repoId]: nextRepo } }
        }
        return state
      }
    }
  })

  view = await mount(panel, { host, persisted: { plugin: { activeTab: 'harnesses', scope: 'global' } } })

  // Global scope starts with oMLX / 65536; edit Global draft context to 262144 without saving
  assert.equal(view.valueOf({ label: 'Inference Engine' }), 'omlx')
  assert.equal(view.valueOf({ label: 'Context Window' }), '65536')
  await view.select({ label: 'Context Window' }, '262144')
  assert.equal(view.valueOf({ label: 'Context Window' }), '262144')

  // Switch to Repo scope -> must show Repo's route (ollama / 131072), not Global's stale draft
  await view.select({ label: 'Routing Scope' }, 'repo')
  assert.equal(view.valueOf({ label: 'Inference Engine' }), 'ollama')
  assert.equal(view.valueOf({ label: 'Context Window' }), '131072')

  // Clear Repo Pin resets repo route & draft back to inherited Global route (omlx / 65536)
  await view.press({ text: 'Clear Repo Pin' })
  assert.equal(view.valueOf({ label: 'Inference Engine' }), 'omlx')
  assert.equal(view.valueOf({ label: 'Context Window' }), '65536')

  // Switching back to Global preserves Global's isolated draft (262144)
  await view.select({ label: 'Routing Scope' }, 'global')
  assert.equal(view.valueOf({ label: 'Context Window' }), '262144')

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
})

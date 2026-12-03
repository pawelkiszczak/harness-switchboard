// Panel tests: verifies the native Orca right-sidebar UI renders, switches tabs,
// applies local model routes per harness, and syncs config files without errors.
import { afterEach, assert, mockHost, mount, test, type TestPanel } from 'orca/testing'
import * as panel from './panel'
import { BUILT_IN_HARNESSES, DEFAULT_ENGINES, type PluginSnapshot } from './types'

let view: TestPanel | undefined
afterEach(() => view?.unmount())

function makeSnapshot(overrides?: Partial<PluginSnapshot>): PluginSnapshot {
  return {
    engines: DEFAULT_ENGINES.map((engine) => ({
      engine,
      online: engine.id === 'omlx' || engine.id === 'ollama',
      latencyMs: engine.id === 'omlx' ? 8 : engine.id === 'ollama' ? 12 : null,
      models:
        engine.id === 'omlx'
          ? [{ id: 'mlx-community/Qwen3-Coder-30B', label: 'mlx-community/Qwen3-Coder-30B' }]
          : engine.id === 'ollama'
            ? [{ id: 'qwen3-coder:30b', label: 'qwen3-coder:30b' }]
            : [],
      checkedAt: 1700000000000
    })),
    harnesses: BUILT_IN_HARNESSES.map((h) => ({ ...h })),
    globalRoutes: {},
    workspaceRoutes: {},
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
    focusedWorkspace: {
      workspaceId: 'ws-1',
      displayName: 'main-app',
      branch: 'main'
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

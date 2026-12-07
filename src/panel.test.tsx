// Panel tests: verifies the native Orca right-sidebar UI renders, switches tabs,
// applies local model routes per harness, and syncs config files without errors.
import { afterEach, assert, mockHost, mount, test, type TestPanel } from 'orca/testing'
import * as panel from './panel'
import {
  BUILT_IN_HARNESSES,
  DEFAULT_ENGINES,
  DEFAULT_FALLBACK_POLICY,
  type HarnessInstallStatus,
  type PluginSnapshot
} from './types'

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
    harnessInstalls: Object.fromEntries(
      BUILT_IN_HARNESSES.map((h): [string, HarnessInstallStatus] => [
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
          globalCommand:
            h.install.strategy === 'npm'
              ? `npm install -g ${h.install.packageName}`
              : h.install.strategy === 'python'
                ? `uv tool install ${h.install.packageName}`
                : `curl -fsSL ${h.install.scriptUrl} | bash`,
          scopedCommand: h.install.supportsScopedInstall
            ? h.install.strategy === 'npm'
              ? `npm install --prefix ~/.orca-switchboard/tools/<scope>/${h.id} ${h.install.packageName}`
              : `uv venv && uv pip install ${h.install.packageName}`
            : null
        }
      ])
    ),
    globalRoutes: {},
    repoRoutes: {},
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

test('installs a missing harness using the active routing scope from the Harnesses tab', async () => {
  let state = makeSnapshot({
    harnessInstalls: Object.fromEntries(
      BUILT_IN_HARNESSES.map((h): [string, HarnessInstallStatus] => [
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
          globalCommand: `npm install -g ${h.install.packageName ?? h.id}`,
          scopedCommand: h.install.supportsScopedInstall
            ? `npm install --prefix ~/.orca-switchboard/tools/<scope>/${h.id} ${h.install.packageName ?? h.id}`
            : null
        }
      ])
    )
  })
  let installedReq: { harnessId: string; scope: string; repoId?: string } | null = null

  const host = mockHost({
    requests: {
      'state.get': () => state,
      'engines.probe': () => state,
      'harnesses.install': ({ harnessId, scope, repoId }) => {
        installedReq = { harnessId, scope, repoId }
        const updatedStatus: HarnessInstallStatus = {
          ...state.harnessInstalls[harnessId],
          installed: true,
          resolvedScope: scope,
          binaryPath: `/tmp/tools/${harnessId}/bin/${harnessId}`,
          repoInstalled: scope === 'repo',
          globalInstalled: scope === 'global'
        }
        state = {
          ...state,
          harnessInstalls: { ...state.harnessInstalls, [harnessId]: updatedStatus }
        }
        return {
          ok: true,
          harnessId,
          scope,
          command: 'npm install ...',
          message: `Installed Claude Code for ${scope}.`,
          status: updatedStatus,
          snapshot: state
        }
      }
    }
  })

  view = await mount(panel, { host, persisted: { plugin: { activeTab: 'harnesses', scope: 'repo' } } })

  // Claude Code is expanded by default and missing its CLI; scope is 'repo' -> button reads 'Install for Repo'
  await view.press({ text: 'Install for Repo' })
  assert.deepEqual(installedReq, { harnessId: 'claude', scope: 'repo', repoId: 'repo-1' })
  assert.ok(view.find({ text: /Installed Claude Code for repo/ }))

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
})

test('uninstalls a globally installed harness with inline two-step confirmation', async () => {
  let state = makeSnapshot()
  let uninstallReq: { harnessId: string; scope: string } | null = null

  const host = mockHost({
    requests: {
      'state.get': () => state,
      'engines.probe': () => state,
      'harnesses.uninstall': ({ harnessId, scope }) => {
        uninstallReq = { harnessId, scope }
        const updatedStatus: HarnessInstallStatus = {
          ...state.harnessInstalls[harnessId],
          installed: false,
          resolvedScope: null,
          binaryPath: null,
          globalInstalled: false
        }
        state = {
          ...state,
          harnessInstalls: { ...state.harnessInstalls, [harnessId]: updatedStatus }
        }
        return {
          ok: true,
          harnessId,
          scope,
          command: 'npm uninstall -g @anthropic-ai/claude-code',
          message: 'Uninstalled Claude Code globally via npm.',
          status: updatedStatus,
          snapshot: state
        }
      }
    }
  })

  view = await mount(panel, { host, persisted: { plugin: { activeTab: 'harnesses', scope: 'global' } } })

  // First click arms inline confirmation without calling worker yet
  await view.press({ text: 'Uninstall' })
  assert.equal(uninstallReq, null)

  // Second click confirms and uninstalls
  await view.press({ text: 'Confirm Uninstall' })
  assert.deepEqual(uninstallReq, { harnessId: 'claude', scope: 'global' })
  assert.ok(view.find({ text: /Uninstalled Claude Code globally/ }))

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
})

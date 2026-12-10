// Worker tests: engine probing, agent.launch.before routing (global + per-workspace),
// and safe hidden config-file sync + backup/restore in a temporary home directory.
import * as fs from 'node:fs/promises'
import * as http from 'node:http'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, assert, mockHost, mountWorker, test } from 'orca/testing'
import { AnthropicOpenAiBridge, convertAnthropicRequestToOpenAi } from './anthropic-bridge'
import { restoreHarnessConfigFile } from './config-files'
import type { FetchLike } from './engines'
import * as main from './worker'
import { getActiveBridgeAuthTokenForTest, setWorkerDepsForTest } from './worker'

let tempHome: string | undefined

async function makeTempHome(): Promise<string> {
  const dir = path.join(os.tmpdir(), `orca-switchboard-test-${Date.now()}-${Math.random().toString(36).slice(2)}`)
  await fs.mkdir(dir, { recursive: true })
  tempHome = dir
  return dir
}

const mockFetch: FetchLike = async (url) => {
  if (url.startsWith('http://127.0.0.1:8000/v1/models')) {
    return {
      ok: true,
      status: 200,
      json: async () => ({
        data: [{ id: 'mlx-community/Qwen3-Coder-30B', owned_by: 'omlx' }]
      })
    }
  }
  if (url.startsWith('http://127.0.0.1:11434/api/tags')) {
    return {
      ok: true,
      status: 200,
      json: async () => ({
        models: [{ name: 'qwen3-coder:30b' }]
      })
    }
  }
  throw new Error('ECONNREFUSED')
}

afterEach(async () => {
  setWorkerDepsForTest(null)
  if (tempHome) {
    // Clean up only the files we created inside os.tmpdir().
    await fs.unlink(path.join(tempHome, '.claude', 'settings.json')).catch(() => {})
    await fs.unlink(path.join(tempHome, '.claude', 'settings.json.switchboard.bak')).catch(() => {})
    await fs.unlink(path.join(tempHome, '.codex', 'config.toml')).catch(() => {})
    await fs.unlink(path.join(tempHome, '.codex', 'config.toml.switchboard.bak')).catch(() => {})
    await fs.unlink(path.join(tempHome, '.omp', 'agent', 'models.json')).catch(() => {})
    await fs.unlink(path.join(tempHome, '.pi', 'agent', 'models.json')).catch(() => {})
    await fs.unlink(path.join(tempHome, '.pi', 'agent', 'models.json.switchboard.bak')).catch(() => {})
    await fs.unlink(path.join(tempHome, '.config', 'opencode', 'opencode.json')).catch(() => {})
    await fs.unlink(path.join(tempHome, '.config', 'opencode', 'opencode.json.switchboard.bak')).catch(() => {})
    await fs.unlink(path.join(tempHome, '.hermes', 'config.json')).catch(() => {})
    await fs.unlink(path.join(tempHome, '.hermes', 'config.json.switchboard.bak')).catch(() => {})
    await fs.unlink(path.join(tempHome, '.freehand', 'config.json')).catch(() => {})
    await fs.unlink(path.join(tempHome, '.freehand', 'config.json.switchboard.bak')).catch(() => {})
    await fs.rm(path.join(tempHome, '.orca-switchboard'), { recursive: true, force: true }).catch(() => {})
    await fs.rm(tempHome, { recursive: true, force: true }).catch(() => {})
    tempHome = undefined
  }
})

test('probes oMLX and Ollama and routes agent.launch.before with global & workspace overrides', async () => {
  const home = await makeTempHome()
  const overlayDir = path.join(home, 'overlays')
  setWorkerDepsForTest({ fetchImpl: mockFetch, homeDir: home, overlayDir })

  const host = mockHost({
    results: {
      'workspace.readContext': {
        workspaceId: 'ws-1',
        branch: 'main',
        displayName: 'app',
        terminals: []
      },
      'statusBar.update': { ok: true }
    }
  })

  const worker = await mountWorker(main, { host })

  const probed = await worker.request('engines.probe')
  const omlx = probed.engines.find((e) => e.engine.id === 'omlx')
  const ollama = probed.engines.find((e) => e.engine.id === 'ollama')
  assert.equal(omlx?.online, true)
  assert.equal(omlx?.models[0]?.id, 'mlx-community/Qwen3-Coder-30B')
  assert.equal(ollama?.online, true)
  assert.equal(ollama?.models[0]?.id, 'qwen3-coder:30b')

  // Set global Claude route -> oMLX
  await worker.request('routes.set', {
    harnessId: 'claude',
    scope: 'global',
    route: {
      mode: 'local',
      engineId: 'omlx',
      modelId: 'mlx-community/Qwen3-Coder-30B',
      contextLength: 65536
    }
  })

  // Set workspace-specific Claude override -> Ollama
  await worker.request('routes.set', {
    harnessId: 'claude',
    scope: 'workspace',
    workspaceId: 'ws-special',
    route: {
      mode: 'local',
      engineId: 'ollama',
      modelId: 'qwen3-coder:30b',
      contextLength: 32768
    }
  })

  // Global launch gets oMLX
  const globalLaunch = await worker.hooks.fire('agent.launch.before', {
    agent: 'claude',
    workspaceId: 'ws-other',
    workspaceKind: 'worktree',
    command: 'claude',
    env: {}
  })
  assert.equal(globalLaunch.kind, 'continue')
  if (globalLaunch.kind === 'continue') {
    assert.equal(globalLaunch.event.env.ANTHROPIC_BASE_URL, 'http://127.0.0.1:8000')
    assert.equal(globalLaunch.event.env.ANTHROPIC_MODEL, 'mlx-community/Qwen3-Coder-30B')
    assert.ok(globalLaunch.event.command.includes('--model mlx-community/Qwen3-Coder-30B'))
  }

  // Workspace launch gets Ollama override
  const wsLaunch = await worker.hooks.fire('agent.launch.before', {
    agent: 'claude',
    workspaceId: 'ws-special',
    workspaceKind: 'worktree',
    command: 'claude',
    env: {}
  })
  assert.equal(wsLaunch.kind, 'continue')
  if (wsLaunch.kind === 'continue') {
    assert.equal(wsLaunch.event.env.ANTHROPIC_BASE_URL, 'http://127.0.0.1:11434')
    assert.equal(wsLaunch.event.env.ANTHROPIC_MODEL, 'qwen3-coder:30b')
  }

  // OpenCode launch generates isolated OPENCODE_CONFIG overlay
  await worker.request('routes.set', {
    harnessId: 'opencode',
    scope: 'global',
    route: {
      mode: 'local',
      engineId: 'omlx',
      modelId: 'mlx-community/Qwen3-Coder-30B',
      contextLength: 65536
    }
  })
  const ocLaunch = await worker.hooks.fire('agent.launch.before', {
    agent: 'opencode',
    workspaceId: 'ws-1',
    workspaceKind: 'worktree',
    command: 'opencode',
    env: {}
  })
  assert.equal(ocLaunch.kind, 'continue')
  if (ocLaunch.kind === 'continue') {
    assert.ok(ocLaunch.event.env.OPENCODE_CONFIG?.endsWith('opencode-omlx.json'))
    const overlayText = await fs.readFile(ocLaunch.event.env.OPENCODE_CONFIG!, 'utf8')
    assert.ok(overlayText.includes('http://127.0.0.1:8000/v1'))
  }

  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('syncs and restores hidden config files with backup preservation', async () => {
  const home = await makeTempHome()
  setWorkerDepsForTest({ fetchImpl: mockFetch, homeDir: home })

  // Seed an existing ~/.claude/settings.json with user keys
  const claudeDir = path.join(home, '.claude')
  const claudePath = path.join(claudeDir, 'settings.json')
  await fs.mkdir(claudeDir, { recursive: true })
  const originalContent = `${JSON.stringify({ theme: 'dark', permissions: { allow: ['Bash'] } }, null, 2)}\n`
  await fs.writeFile(claudePath, originalContent, 'utf8')

  const host = mockHost({
    results: {
      'workspace.readContext': null,
      'statusBar.update': { ok: true }
    }
  })
  const worker = await mountWorker(main, { host })

  await worker.request('routes.set', {
    harnessId: 'claude',
    scope: 'global',
    route: {
      mode: 'local',
      engineId: 'omlx',
      modelId: 'mlx-community/Qwen3-Coder-30B',
      contextLength: 65536
    }
  })

  const synced = await worker.request('config.sync', { harnessId: 'claude' })
  assert.equal(synced.result.ok, true)
  assert.equal(synced.result.configFile.hasBackup, true)

  const updatedJson = JSON.parse(await fs.readFile(claudePath, 'utf8')) as Record<string, unknown>
  assert.equal(updatedJson.theme, 'dark')
  assert.equal(updatedJson.model, 'mlx-community/Qwen3-Coder-30B')
  assert.equal(
    (updatedJson.env as Record<string, string>).ANTHROPIC_BASE_URL,
    'http://127.0.0.1:8000'
  )

  // Restore original file from backup
  const restored = await worker.request('config.restore', { harnessId: 'claude' })
  assert.equal(restored.result.action, 'restored')
  assert.equal(await fs.readFile(claudePath, 'utf8'), originalContent)

  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('adds custom inference endpoint and syncs OMP models.json', async () => {
  const home = await makeTempHome()
  setWorkerDepsForTest({ fetchImpl: mockFetch, homeDir: home })

  const host = mockHost({
    results: {
      'workspace.readContext': null,
      'statusBar.update': { ok: true }
    }
  })
  const worker = await mountWorker(main, { host })

  const afterAdd = await worker.request('engines.upsert', {
    name: 'Mac Studio vLLM',
    kind: 'vllm',
    baseUrl: 'http://192.168.1.50:8000/v1',
    apiSupport: 'both',
    apiKey: 'secret-token'
  })
  const custom = afterAdd.engines.find((e) => e.engine.id === 'mac-studio-vllm')
  assert.ok(custom)
  assert.equal(custom?.engine.baseUrl, 'http://192.168.1.50:8000')

  await worker.request('routes.set', {
    harnessId: 'omp',
    scope: 'global',
    route: {
      mode: 'local',
      engineId: 'mac-studio-vllm',
      modelId: 'Qwen/Qwen3-Coder-30B',
      contextLength: 131072
    }
  })

  const synced = await worker.request('config.sync', { harnessId: 'omp' })
  assert.equal(synced.result.ok, true)
  const ompJson = JSON.parse(
    await fs.readFile(path.join(home, '.omp', 'agent', 'models.json'), 'utf8')
  ) as { providers: Record<string, { baseUrl: string }> }
  assert.equal(
    ompJson.providers['local-mac-studio-vllm'].baseUrl,
    'http://192.168.1.50:8000/v1'
  )

  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('distinguishes vLLM / vLLM-MLX from oMLX on shared port 8000', async () => {
  const home = await makeTempHome()
  const vllmOn8000: FetchLike = async (url) => {
    if (url === 'http://127.0.0.1:8000/v1/models') {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          data: [{ id: 'Qwen/Qwen3-Coder-30B-A3B', owned_by: 'vllm' }]
        })
      }
    }
    if (url === 'http://127.0.0.1:8000/version') {
      return {
        ok: true,
        status: 200,
        json: async () => ({ version: '0.8.2' })
      }
    }
    if (url.startsWith('http://127.0.0.1:8000/')) {
      return { ok: false, status: 404, json: async () => ({}) }
    }
    throw new Error('ECONNREFUSED')
  }

  setWorkerDepsForTest({ fetchImpl: vllmOn8000, homeDir: home })
  const host = mockHost({
    results: {
      'workspace.readContext': null,
      'statusBar.update': { ok: true }
    }
  })
  const worker = await mountWorker(main, { host })

  const probed = await worker.request('engines.probe')
  const vllm = probed.engines.find((e) => e.engine.id === 'vllm')
  const omlx = probed.engines.find((e) => e.engine.id === 'omlx')

  assert.equal(vllm?.online, true)
  assert.equal(vllm?.models[0]?.id, 'Qwen/Qwen3-Coder-30B-A3B')
  assert.equal(omlx?.online, false)
  assert.ok(omlx?.error?.includes('vLLM'))

  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('detects auth-protected oMLX via /health engine_pool and excludes vLLM on port 8000', async () => {
  const home = await makeTempHome()
  const authOmlx: FetchLike = async (url) => {
    if (url === 'http://127.0.0.1:8000/v1/models') {
      return {
        ok: false,
        status: 401,
        json: async () => ({ error: { message: 'API key required' } })
      }
    }
    if (url === 'http://127.0.0.1:8000/health') {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          status: 'healthy',
          default_model: 'Qwen3.6-35B-A3B-oQ8e-mtp',
          engine_pool: { model_count: 13, loaded_count: 1 }
        })
      }
    }
    if (url.startsWith('http://127.0.0.1:8000/')) {
      return { ok: false, status: 404, json: async () => ({}) }
    }
    throw new Error('ECONNREFUSED')
  }

  setWorkerDepsForTest({ fetchImpl: authOmlx, homeDir: home })
  const host = mockHost({
    results: {
      'workspace.readContext': null,
      'statusBar.update': { ok: true }
    }
  })
  const worker = await mountWorker(main, { host })

  const probed = await worker.request('engines.probe')
  const omlx = probed.engines.find((e) => e.engine.id === 'omlx')
  const vllm = probed.engines.find((e) => e.engine.id === 'vllm')

  assert.equal(omlx?.online, true)
  assert.equal(omlx?.authRequired, true)
  assert.equal(omlx?.modelCountHint, 13)
  assert.equal(omlx?.models[0]?.id, 'Qwen3.6-35B-A3B-oQ8e-mtp')
  assert.equal(vllm?.online, false)
  assert.ok(vllm?.error?.includes('oMLX'))

  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('auto-discovers oMLX API key from ~/.omlx/settings.json for engines.discover and agent launch', async () => {
  const home = await makeTempHome()
  const omlxDir = path.join(home, '.omlx')
  await fs.mkdir(omlxDir, { recursive: true })
  await fs.writeFile(
    path.join(omlxDir, 'settings.json'),
    JSON.stringify({ auth: { api_key: 'test-omlx-secret-key' } }),
    'utf8'
  )

  const authedOmlx: FetchLike = async (url, init) => {
    const authHeader = init?.headers?.Authorization
    if (url === 'http://127.0.0.1:8000/v1/models') {
      if (authHeader === 'Bearer test-omlx-secret-key') {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            data: [
              { id: 'Qwen3.6-35B-A3B-oQ8e-mtp', owned_by: 'omlx' },
              { id: 'mlx-community/DeepSeek-Coder-V2', owned_by: 'omlx' }
            ]
          })
        }
      }
      return { ok: false, status: 401, json: async () => ({ error: { message: 'API key required' } }) }
    }
    if (url === 'http://127.0.0.1:8000/health') {
      return {
        ok: true,
        status: 200,
        json: async () => ({ status: 'healthy', engine_pool: { model_count: 2 } })
      }
    }
    throw new Error('ECONNREFUSED')
  }

  setWorkerDepsForTest({ fetchImpl: authedOmlx, homeDir: home })
  const host = mockHost({
    results: {
      'workspace.readContext': null,
      'statusBar.update': { ok: true }
    }
  })
  const worker = await mountWorker(main, { host })

  const discovered = await worker.request('engines.discover', { engineId: 'omlx' })
  assert.equal(discovered.status.online, true)
  assert.equal(discovered.status.authRequired, undefined)
  assert.equal(discovered.status.authSource, 'local-config')
  assert.equal(discovered.status.models.length, 2)
  // Secret must never leak into stored engine config
  assert.equal(discovered.status.engine.apiKey, undefined)

  // Routing Claude through oMLX should inject the resolved local API key at launch time
  await worker.request('routes.set', {
    harnessId: 'claude',
    scope: 'global',
    route: {
      mode: 'local',
      engineId: 'omlx',
      modelId: 'Qwen3.6-35B-A3B-oQ8e-mtp',
      contextLength: 65536
    }
  })
  const launch = await worker.hooks.fire('agent.launch.before', {
    agent: 'claude',
    workspaceId: 'ws-1',
    workspaceKind: 'worktree',
    command: 'claude',
    env: {}
  })
  assert.equal(launch.kind, 'continue')
  if (launch.kind === 'continue') {
    assert.equal(launch.event.env.ANTHROPIC_AUTH_TOKEN, 'test-omlx-secret-key')
    assert.equal(launch.event.env.ANTHROPIC_BASE_URL, 'http://127.0.0.1:8000')
  }

  await fs.unlink(path.join(omlxDir, 'settings.json')).catch(() => {})
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('toggles and persists favourite harnesses, engines, and models', async () => {
  const home = await makeTempHome()
  setWorkerDepsForTest({ fetchImpl: mockFetch, homeDir: home })
  const host = mockHost({
    results: {
      'workspace.readContext': null,
      'statusBar.update': { ok: true }
    }
  })
  const worker = await mountWorker(main, { host })

  const afterHarness = await worker.request('favorites.toggle', { kind: 'harness', id: 'omp' })
  assert.deepEqual(afterHarness.favorites.harnesses, ['omp'])

  const afterEngine = await worker.request('favorites.toggle', { kind: 'engine', id: 'omlx' })
  assert.deepEqual(afterEngine.favorites.engines, ['omlx'])

  const afterModel = await worker.request('favorites.toggle', {
    kind: 'model',
    id: 'omlx::Qwen3.6-35B-A3B-oQ8e-mtp'
  })
  assert.deepEqual(afterModel.favorites.models, ['omlx::Qwen3.6-35B-A3B-oQ8e-mtp'])

  // Toggling again removes it
  const unstarred = await worker.request('favorites.toggle', { kind: 'harness', id: 'omp' })
  assert.deepEqual(unstarred.favorites.harnesses, [])

  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('toggles and persists hidden harnesses, engines, and models', async () => {
  const home = await makeTempHome()
  setWorkerDepsForTest({ fetchImpl: mockFetch, homeDir: home })
  const host = mockHost({
    results: {
      'workspace.readContext': null,
      'statusBar.update': { ok: true }
    }
  })
  const worker = await mountWorker(main, { host })

  const afterHideModel = await worker.request('hidden.toggle', {
    kind: 'model',
    id: 'omlx::Qwen3-Embedding-0.6B-8bit'
  })
  assert.deepEqual(afterHideModel.hidden.models, ['omlx::Qwen3-Embedding-0.6B-8bit'])

  const afterHideEngine = await worker.request('hidden.toggle', { kind: 'engine', id: 'mlxlm' })
  assert.deepEqual(afterHideEngine.hidden.engines, ['mlxlm'])

  const afterHideHarness = await worker.request('hidden.toggle', { kind: 'harness', id: 'aider' })
  assert.deepEqual(afterHideHarness.hidden.harnesses, ['aider'])

  // Toggling again restores it
  const restored = await worker.request('hidden.toggle', {
    kind: 'model',
    id: 'omlx::Qwen3-Embedding-0.6B-8bit'
  })
  assert.deepEqual(restored.hidden.models, [])

  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('resolves 3-tier Worktree -> Repo -> Global route pinning across Git worktrees', async () => {
  const home = await makeTempHome()
  setWorkerDepsForTest({ fetchImpl: mockFetch, homeDir: home })

  const host = mockHost({
    results: {
      'workspace.readContext': {
        workspaceId: 'wt-alpha-1',
        branch: 'feat/a',
        displayName: 'feat/a',
        terminals: []
      },
      'workspace.list': {
        workspaces: [
          {
            id: 'wt-alpha-1',
            kind: 'worktree',
            name: 'feat/a',
            project: 'private-client',
            projectId: 'repo-alpha',
            path: '/tmp/alpha/wt1',
            branch: 'feat/a',
            hostId: 'local'
          },
          {
            id: 'wt-alpha-2',
            kind: 'worktree',
            name: 'feat/b',
            project: 'private-client',
            projectId: 'repo-alpha',
            path: '/tmp/alpha/wt2',
            branch: 'feat/b',
            hostId: 'local'
          },
          {
            id: 'wt-beta-1',
            kind: 'worktree',
            name: 'main',
            project: 'open-source-app',
            projectId: 'repo-beta',
            path: '/tmp/beta/wt1',
            branch: 'main',
            hostId: 'local'
          }
        ],
        truncated: false
      },
      'statusBar.update': { ok: true }
    }
  })

  const worker = await mountWorker(main, { host })
  const initial = await worker.request('state.get', { probe: false })
  assert.equal(initial.focusedWorkspace?.repoId, 'repo-alpha')
  assert.equal(initial.focusedWorkspace?.repoName, 'private-client')

  // Global Claude -> oMLX
  await worker.request('routes.set', {
    harnessId: 'claude',
    scope: 'global',
    route: {
      mode: 'local',
      engineId: 'omlx',
      modelId: 'global-model',
      contextLength: 65536
    }
  })

  // Repo pin for repo-alpha -> Ollama (should apply to both wt-alpha-1 and wt-alpha-2)
  await worker.request('routes.set', {
    harnessId: 'claude',
    scope: 'repo',
    repoId: 'repo-alpha',
    route: {
      mode: 'local',
      engineId: 'ollama',
      modelId: 'repo-pinned-model',
      contextLength: 32768
    }
  })

  // Worktree override on wt-alpha-2 only -> LM Studio
  await worker.request('routes.set', {
    harnessId: 'claude',
    scope: 'workspace',
    workspaceId: 'wt-alpha-2',
    route: {
      mode: 'local',
      engineId: 'lmstudio',
      modelId: 'worktree-override-model',
      contextLength: 16384
    }
  })

  // wt-alpha-1 inherits repo-alpha pin
  const launchAlpha1 = await worker.hooks.fire('agent.launch.before', {
    agent: 'claude',
    workspaceId: 'wt-alpha-1',
    workspaceKind: 'worktree',
    command: 'claude',
    env: {}
  })
  assert.equal(launchAlpha1.kind, 'continue')
  if (launchAlpha1.kind === 'continue') {
    assert.equal(launchAlpha1.event.env.ANTHROPIC_BASE_URL, 'http://127.0.0.1:11434')
    assert.equal(launchAlpha1.event.env.ANTHROPIC_MODEL, 'repo-pinned-model')
  }

  // wt-alpha-2 uses worktree override over repo pin
  const launchAlpha2 = await worker.hooks.fire('agent.launch.before', {
    agent: 'claude',
    workspaceId: 'wt-alpha-2',
    workspaceKind: 'worktree',
    command: 'claude',
    env: {}
  })
  assert.equal(launchAlpha2.kind, 'continue')
  if (launchAlpha2.kind === 'continue') {
    assert.equal(launchAlpha2.event.env.ANTHROPIC_BASE_URL, 'http://127.0.0.1:1234')
    assert.equal(launchAlpha2.event.env.ANTHROPIC_MODEL, 'worktree-override-model')
  }

  // wt-beta-1 (different repo) inherits Global route
  const launchBeta = await worker.hooks.fire('agent.launch.before', {
    agent: 'claude',
    workspaceId: 'wt-beta-1',
    workspaceKind: 'worktree',
    command: 'claude',
    env: {}
  })
  assert.equal(launchBeta.kind, 'continue')
  if (launchBeta.kind === 'continue') {
    assert.equal(launchBeta.event.env.ANTHROPIC_BASE_URL, 'http://127.0.0.1:8000')
    assert.equal(launchBeta.event.env.ANTHROPIC_MODEL, 'global-model')
  }

  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('health-aware offline fallback falls back to Cloud or Backup Engine with notification', async () => {
  const home = await makeTempHome()
  let omlxOnline = false
  let ollamaOnline = true

  const dynamicFetch: FetchLike = async (url) => {
    if (url.startsWith('http://127.0.0.1:8000/v1/models') && omlxOnline) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ data: [{ id: 'omlx-primary', owned_by: 'omlx' }] })
      }
    }
    if (url.startsWith('http://127.0.0.1:11434/api/tags') && ollamaOnline) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ models: [{ name: 'ollama-backup:30b' }] })
      }
    }
    throw new Error('ECONNREFUSED')
  }

  setWorkerDepsForTest({ fetchImpl: dynamicFetch, homeDir: home })
  const notifications: Array<{ title: string; body?: string }> = []
  const host = mockHost({
    results: {
      'workspace.readContext': null,
      'statusBar.update': { ok: true },
      'notifications.show': (params: { title: string; body?: string }) => {
        notifications.push(params)
        return { delivered: true }
      }
    }
  })
  const worker = await mountWorker(main, { host })

  await worker.request('routes.set', {
    harnessId: 'claude',
    scope: 'global',
    route: {
      mode: 'local',
      engineId: 'omlx',
      modelId: 'omlx-primary',
      contextLength: 65536
    }
  })

  // 1. Offline primary + cloud fallback -> skips local env overrides
  await worker.request('fallback.set', { mode: 'cloud', timeoutMs: 300 })
  const cloudFallback = await worker.hooks.fire('agent.launch.before', {
    agent: 'claude',
    workspaceId: 'ws-1',
    workspaceKind: 'worktree',
    command: 'claude',
    env: {}
  })
  assert.equal(cloudFallback.kind, 'continue')
  if (cloudFallback.kind === 'continue') {
    assert.equal(cloudFallback.event.env.ANTHROPIC_BASE_URL, undefined)
    assert.equal(cloudFallback.event.command, 'claude')
  }
  assert.ok(notifications.some((n) => n.body?.includes('fell back to Cloud / Default')))

  // 2. Offline primary + backup-engine (ollama online) -> routes to Ollama
  await worker.request('fallback.set', {
    mode: 'backup-engine',
    backupEngineId: 'ollama',
    backupModelId: ''
  })
  const backupFallback = await worker.hooks.fire('agent.launch.before', {
    agent: 'claude',
    workspaceId: 'ws-1',
    workspaceKind: 'worktree',
    command: 'claude',
    env: {}
  })
  assert.equal(backupFallback.kind, 'continue')
  if (backupFallback.kind === 'continue') {
    assert.equal(backupFallback.event.env.ANTHROPIC_BASE_URL, 'http://127.0.0.1:11434')
    assert.equal(backupFallback.event.env.ANTHROPIC_MODEL, 'ollama-backup:30b')
  }
  assert.ok(notifications.some((n) => n.body?.includes('fell back to Ollama (ollama-backup:30b)')))

  // 3. Both primary and backup offline -> falls back to Cloud / Default
  ollamaOnline = false
  const doubleOffline = await worker.hooks.fire('agent.launch.before', {
    agent: 'claude',
    workspaceId: 'ws-1',
    workspaceKind: 'worktree',
    command: 'claude',
    env: {}
  })
  assert.equal(doubleOffline.kind, 'continue')
  if (doubleOffline.kind === 'continue') {
    assert.equal(doubleOffline.event.env.ANTHROPIC_BASE_URL, undefined)
  }

  // 4. Primary back online -> routes to primary oMLX normally
  omlxOnline = true
  const primaryOnline = await worker.hooks.fire('agent.launch.before', {
    agent: 'claude',
    workspaceId: 'ws-1',
    workspaceKind: 'worktree',
    command: 'claude',
    env: {}
  })
  assert.equal(primaryOnline.kind, 'continue')
  if (primaryOnline.kind === 'continue') {
    assert.equal(primaryOnline.event.env.ANTHROPIC_BASE_URL, 'http://127.0.0.1:8000')
    assert.equal(primaryOnline.event.env.ANTHROPIC_MODEL, 'omlx-primary')
  }

  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('publishes multi-model local catalog for Orca Bots & Native Chat without overriding cloud defaults and supports opencode2', async () => {
  const home = await makeTempHome()
  const overlayDir = path.join(home, 'overlays')
  setWorkerDepsForTest({ fetchImpl: mockFetch, homeDir: home, overlayDir })

  // Seed existing OpenCode and Codex cloud configs to verify non-destructive catalog export
  const ocDir = path.join(home, '.config', 'opencode')
  await fs.mkdir(ocDir, { recursive: true })
  const ocPath = path.join(ocDir, 'opencode.json')
  const originalOc = `${JSON.stringify({ model: 'anthropic/claude-sonnet-4', theme: 'dark' }, null, 2)}\n`
  await fs.writeFile(ocPath, originalOc, 'utf8')

  const codexDir = path.join(home, '.codex')
  await fs.mkdir(codexDir, { recursive: true })
  const codexPath = path.join(codexDir, 'config.toml')
  const originalCodex = 'model_provider = "openai"\nmodel = "gpt-5"\n'
  await fs.writeFile(codexPath, originalCodex, 'utf8')

  const host = mockHost({
    results: {
      'workspace.readContext': null,
      'statusBar.update': { ok: true }
    }
  })
  const worker = await mountWorker(main, { host })

  await worker.request('engines.probe')
  const pub = await worker.request('bots.publishCatalog')
  assert.deepEqual(pub.errors, [])
  assert.equal(pub.modelCount, 2)
  assert.ok(pub.harnesses.includes('pi'))
  assert.ok(pub.harnesses.includes('omp'))
  assert.ok(pub.harnesses.includes('opencode'))
  assert.ok(pub.harnesses.includes('opencode2'))
  assert.ok(pub.harnesses.includes('codex'))
  assert.ok(pub.harnesses.includes('hermes'))

  // OpenCode keeps cloud default model while adding both local-omlx and local-ollama providers
  const ocAfter = JSON.parse(await fs.readFile(ocPath, 'utf8')) as {
    model?: string
    theme?: string
    provider?: Record<string, { models?: Record<string, unknown> }>
  }
  assert.equal(ocAfter.model, 'anthropic/claude-sonnet-4')
  assert.equal(ocAfter.theme, 'dark')
  assert.ok(ocAfter.provider?.['local-omlx']?.models?.['mlx-community/Qwen3-Coder-30B'])
  assert.ok(ocAfter.provider?.['local-ollama']?.models?.['qwen3-coder:30b'])

  // Codex keeps cloud model_provider & model while appending local provider tables
  const codexAfter = await fs.readFile(codexPath, 'utf8')
  assert.ok(codexAfter.includes('model_provider = "openai"'))
  assert.ok(codexAfter.includes('model = "gpt-5"'))
  assert.ok(codexAfter.includes('[model_providers.local_omlx]'))
  assert.ok(codexAfter.includes('[model_providers.local_ollama]'))

  // Pi models.json includes both engines' models
  const piAfter = JSON.parse(
    await fs.readFile(path.join(home, '.pi', 'agent', 'models.json'), 'utf8')
  ) as { providers?: Record<string, { models?: Array<{ id: string }> }> }
  assert.equal(piAfter.providers?.['local-omlx']?.models?.[0]?.id, 'mlx-community/Qwen3-Coder-30B')
  assert.equal(piAfter.providers?.['local-ollama']?.models?.[0]?.id, 'qwen3-coder:30b')

  // opencode2 terminal launch generates isolated OPENCODE_CONFIG overlay
  await worker.request('routes.set', {
    harnessId: 'opencode2',
    scope: 'global',
    route: {
      mode: 'local',
      engineId: 'omlx',
      modelId: 'mlx-community/Qwen3-Coder-30B',
      contextLength: 65536
    }
  })
  const oc2Launch = await worker.hooks.fire('agent.launch.before', {
    agent: 'opencode2',
    workspaceId: 'ws-1',
    workspaceKind: 'worktree',
    command: 'opencode2',
    env: {}
  })
  assert.equal(oc2Launch.kind, 'continue')
  if (oc2Launch.kind === 'continue') {
    assert.ok(oc2Launch.event.env.OPENCODE_CONFIG?.endsWith('opencode-omlx.json'))
  }

  // Restoring OpenCode brings back exact original file from .switchboard.bak and clears sibling opencode2 catalog metadata
  const restoredOc = await worker.request('config.restore', { harnessId: 'opencode' })
  assert.equal(await fs.readFile(ocPath, 'utf8'), originalOc)
  const oc2File = restoredOc.snapshot.configFiles.find((f) => f.harnessId === 'opencode2')
  assert.equal(oc2File?.catalogModelCount, undefined)

  // Launching Pi with autoSyncConfigFiles=false (default) MUST NOT implicitly modify ~/.pi/agent/models.json
  await worker.request('routes.set', {
    harnessId: 'pi',
    scope: 'global',
    route: {
      mode: 'local',
      engineId: 'omlx',
      modelId: 'second-omlx-model',
      contextLength: 65536
    }
  })
  await worker.hooks.fire('agent.launch.before', {
    agent: 'pi',
    workspaceId: 'ws-1',
    workspaceKind: 'worktree',
    command: 'pi',
    env: {}
  })
  const piUnchanged = JSON.parse(
    await fs.readFile(path.join(home, '.pi', 'agent', 'models.json'), 'utf8')
  ) as { providers?: Record<string, { models?: Array<{ id: string }> }> }
  const unchangedIds = (piUnchanged.providers?.['local-omlx']?.models ?? []).map((m) => m.id)
  assert.ok(unchangedIds.includes('mlx-community/Qwen3-Coder-30B'))
  assert.equal(unchangedIds.includes('second-omlx-model'), false)

  // Explicit sync merges the new model while preserving the previously published Bot catalog
  await worker.request('config.sync', { harnessId: 'pi' })
  const piAfterSync = JSON.parse(
    await fs.readFile(path.join(home, '.pi', 'agent', 'models.json'), 'utf8')
  ) as { providers?: Record<string, { models?: Array<{ id: string }> }> }
  const piModelIds = (piAfterSync.providers?.['local-omlx']?.models ?? []).map((m) => m.id)
  assert.ok(piModelIds.includes('mlx-community/Qwen3-Coder-30B'))
  assert.ok(piModelIds.includes('second-omlx-model'))

  // When autoSyncConfigFiles=true, launching Pi DOES sync a new model to ~/.pi/agent/models.json
  host.respond('settings.get', { settings: { autoSyncConfigFiles: true } })
  await worker.request('routes.set', {
    harnessId: 'pi',
    scope: 'global',
    route: {
      mode: 'local',
      engineId: 'omlx',
      modelId: 'third-autosync-model',
      contextLength: 65536
    }
  })
  await worker.hooks.fire('agent.launch.before', {
    agent: 'pi',
    workspaceId: 'ws-1',
    workspaceKind: 'worktree',
    command: 'pi',
    env: {}
  })
  const piAfterAutoSync = JSON.parse(
    await fs.readFile(path.join(home, '.pi', 'agent', 'models.json'), 'utf8')
  ) as { providers?: Record<string, { models?: Array<{ id: string }> }> }
  const autoSyncedIds = (piAfterAutoSync.providers?.['local-omlx']?.models ?? []).map((m) => m.id)
  assert.ok(autoSyncedIds.includes('third-autosync-model'))

  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('routes Microsoft Freehand via CLI flags and syncs/restores ~/.freehand/config.json', async () => {
  const home = await makeTempHome()
  setWorkerDepsForTest({ fetchImpl: mockFetch, homeDir: home })

  // Seed existing ~/.freehand/config.json with user interface settings
  const fhDir = path.join(home, '.freehand')
  await fs.mkdir(fhDir, { recursive: true })
  const fhPath = path.join(fhDir, 'config.json')
  const originalFh = `${JSON.stringify({ theme: 'dark', editor_mode: 'vim', provider: 'openai-responses', model: 'gpt-6.1-sol' }, null, 2)}\n`
  await fs.writeFile(fhPath, originalFh, 'utf8')

  const host = mockHost({
    results: {
      'workspace.readContext': null,
      'statusBar.update': { ok: true }
    }
  })
  const worker = await mountWorker(main, { host })

  await worker.request('routes.set', {
    harnessId: 'freehand',
    scope: 'global',
    route: {
      mode: 'local',
      engineId: 'ollama',
      modelId: 'qwen3-coder:30b',
      contextLength: 65536
    }
  })

  // Launch hook injects --provider openai-chat, --api-base, --api-key-env, --model, and OPENAI_API_KEY
  const launch = await worker.hooks.fire('agent.launch.before', {
    agent: 'freehand',
    workspaceId: 'ws-1',
    workspaceKind: 'worktree',
    command: 'freehand',
    env: {}
  })
  assert.equal(launch.kind, 'continue')
  if (launch.kind === 'continue') {
    assert.equal(launch.event.env.OPENAI_API_KEY, 'ollama')
    assert.ok(launch.event.command.includes('--provider openai-chat'))
    assert.ok(launch.event.command.includes('--api-base http://127.0.0.1:11434/v1'))
    assert.ok(launch.event.command.includes('--api-key-env OPENAI_API_KEY'))
    assert.ok(launch.event.command.includes('--model qwen3-coder:30b'))
  }

  // Config sync preserves existing Freehand settings and creates .switchboard.bak backup
  await worker.request('config.sync', { harnessId: 'freehand' })
  const synced = JSON.parse(await fs.readFile(fhPath, 'utf8')) as Record<string, unknown>
  assert.equal(synced.theme, 'dark')
  assert.equal(synced.editor_mode, 'vim')
  assert.equal(synced.provider, 'openai-chat')
  assert.equal(synced.model, 'qwen3-coder:30b')
  assert.equal(synced.api_base, 'http://127.0.0.1:11434/v1')
  assert.equal(synced.api_key_env, 'OPENAI_API_KEY')
  assert.equal(synced.auth, 'api_key')

  // Restore brings back exact original ~/.freehand/config.json
  await worker.request('config.restore', { harnessId: 'freehand' })
  assert.equal(await fs.readFile(fhPath, 'utf8'), originalFh)

  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('detects missing harnesses, runs confirmed pinned Repo/Worktree installs, prepends PATH, and rejects global/script/unconfirmed installs', async () => {
  const home = await makeTempHome()
  const ranCommands: Array<{ file: string; args: readonly string[] }> = []

  setWorkerDepsForTest({
    fetchImpl: mockFetch,
    homeDir: home,
    pathEnv: '',
    runCommandImpl: async (file, args) => {
      ranCommands.push({ file, args })
      // Simulate npm --prefix <dir> creating executable <dir>/node_modules/.bin/pi
      const prefixIdx = args.indexOf('--prefix')
      if (prefixIdx >= 0 && args[prefixIdx + 1]) {
        const binDir = path.join(args[prefixIdx + 1], 'node_modules', '.bin')
        await fs.mkdir(binDir, { recursive: true })
        const binPath = path.join(binDir, 'pi')
        await fs.writeFile(binPath, '#!/bin/sh\n', 'utf8')
        await fs.chmod(binPath, 0o755)
      }
      // Simulate python venv pip install freehand-ai==<ver>
      if (args[0] === 'install' && args[1]?.startsWith('freehand-ai==')) {
        const binDir = path.dirname(file)
        await fs.mkdir(binDir, { recursive: true })
        const binPath = path.join(binDir, 'freehand')
        await fs.writeFile(binPath, '#!/bin/sh\n', 'utf8')
        await fs.chmod(binPath, 0o755)
      }
      // Simulate uv pip install --python <venv>/bin/python freehand-ai==<ver>
      const pyIdx = args.indexOf('--python')
      if (pyIdx >= 0 && args[pyIdx + 1] && args.some((a) => a.startsWith('freehand-ai=='))) {
        const binDir = path.dirname(args[pyIdx + 1])
        await fs.mkdir(binDir, { recursive: true })
        const binPath = path.join(binDir, 'freehand')
        await fs.writeFile(binPath, '#!/bin/sh\n', 'utf8')
        await fs.chmod(binPath, 0o755)
      }
      return { stdout: 'ok', stderr: '' }
    }
  })

  const host = mockHost({
    results: {
      'workspace.readContext': {
        workspaceId: 'wt-alpha-1',
        branch: 'feat/install',
        displayName: 'feat/install',
        terminals: []
      },
      'workspace.list': {
        workspaces: [
          {
            id: 'wt-alpha-1',
            kind: 'worktree',
            name: 'feat/install',
            project: 'private-client',
            projectId: 'repo-alpha',
            path: '/tmp/alpha/wt1',
            branch: 'feat/install',
            hostId: 'local'
          }
        ],
        truncated: false
      },
      'statusBar.update': { ok: true },
      'notifications.show': { delivered: true }
    }
  })

  const worker = await mountWorker(main, { host })

  // 0. Rejects unconfirmed install, global scope, script harnesses, and invalid version pins
  await assert.rejects(
    () => worker.request('harnesses.install', { harnessId: 'pi', scope: 'repo', repoId: 'repo-alpha' }),
    /confirmation/i
  )
  await assert.rejects(
    () =>
      worker.request('harnesses.install', {
        harnessId: 'pi',
        scope: 'global' as unknown as 'repo',
        confirmed: true
      }),
    /repo or worktree/i
  )
  await assert.rejects(
    () =>
      worker.request('harnesses.install', {
        harnessId: 'goose',
        scope: 'repo',
        repoId: 'repo-alpha',
        confirmed: true
      }),
    /terminal|scoped/i
  )
  await assert.rejects(
    () =>
      worker.request('harnesses.install', {
        harnessId: 'pi',
        scope: 'repo',
        repoId: 'repo-alpha',
        version: 'latest',
        confirmed: true
      }),
    /pinned version/i
  )
  assert.equal(ranCommands.length, 0)

  // 1. Confirmed pinned install of Pi at repo scope -> runs npm install --prefix <scopedDir> pkg@ver
  const piInstall = await worker.request('harnesses.install', {
    harnessId: 'pi',
    scope: 'repo',
    repoId: 'repo-alpha',
    confirmed: true
  })
  assert.equal(piInstall.ok, true)
  assert.equal(piInstall.scope, 'repo')
  assert.equal(piInstall.status.repoInstalled, true)
  assert.equal(piInstall.status.resolvedScope, 'repo')
  assert.ok(piInstall.command.includes('--prefix'))
  assert.ok(piInstall.command.includes('@mariozechner/pi-coding-agent@0.73.1'))

  // 2. Launching Pi in wt-alpha-1 prepends repo-alpha's scoped bin dir to PATH (even in Cloud mode!)
  const piLaunch = await worker.hooks.fire('agent.launch.before', {
    agent: 'pi',
    workspaceId: 'wt-alpha-1',
    workspaceKind: 'worktree',
    command: 'pi',
    env: { PATH: '/usr/bin' }
  })
  assert.equal(piLaunch.kind, 'continue')
  if (piLaunch.kind === 'continue') {
    assert.ok(piLaunch.event.env.PATH?.includes(path.join('repos', 'repo-alpha', 'pi', 'node_modules', '.bin')))
    assert.ok(piLaunch.event.env.PATH?.endsWith('/usr/bin'))
  }

  // 3. Confirmed pinned install of Freehand at worktree scope -> isolated venv with pinned freehand-ai==0.1.5
  const fhInstall = await worker.request('harnesses.install', {
    harnessId: 'freehand',
    scope: 'workspace',
    workspaceId: 'wt-alpha-1',
    confirmed: true
  })
  assert.equal(fhInstall.ok, true)
  assert.equal(fhInstall.scope, 'workspace')
  assert.equal(fhInstall.status.workspaceInstalled, true)
  assert.equal(fhInstall.status.resolvedScope, 'workspace')
  assert.ok(fhInstall.command.includes('freehand-ai==0.1.5'))

  // Launching Freehand in wt-alpha-1 prepends worktree venv bin dir to PATH
  const fhLaunch = await worker.hooks.fire('agent.launch.before', {
    agent: 'freehand',
    workspaceId: 'wt-alpha-1',
    workspaceKind: 'worktree',
    command: 'freehand',
    env: { PATH: '/usr/bin' }
  })
  assert.equal(fhLaunch.kind, 'continue')
  if (fhLaunch.kind === 'continue') {
    assert.ok(fhLaunch.event.env.PATH?.includes(path.join('workspaces', 'wt-alpha-1', 'freehand', '.venv')))
  }

  // 4. Uninstall repo-scoped Pi cleanly removes the scoped dir; global uninstall is rejected
  const piRemove = await worker.request('harnesses.uninstall', {
    harnessId: 'pi',
    scope: 'repo',
    repoId: 'repo-alpha'
  })
  assert.equal(piRemove.ok, true)
  assert.equal(piRemove.status.repoInstalled, false)

  await assert.rejects(
    () =>
      worker.request('harnesses.uninstall', {
        harnessId: 'pi',
        scope: 'global' as unknown as 'repo'
      }),
    /repo-? or worktree/i
  )

  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('preserves v0.1.x stored state backward compatibility, shows active scope in status bar, and honors Orca settings over storage', async () => {
  const home = await makeTempHome()
  setWorkerDepsForTest({ fetchImpl: mockFetch, homeDir: home, pathEnv: '' })

  const statusUpdates: Array<{ text?: string; tooltip?: string }> = []
  const settingsStore: Record<string, unknown> = {
    offlineFallbackMode: 'strict',
    offlineFallbackTimeoutMs: 450,
    offlineBackupEngineId: '',
    offlineBackupModelId: ''
  }

  const host = mockHost({
    storage: {
      // Simulate pre-existing v0.1.x storage (no repoRoutes, no fallbackPolicy)
      globalRoutes: {
        claude: {
          mode: 'local',
          engineId: 'omlx',
          modelId: 'legacy-v01-model',
          contextLength: 65536
        }
      },
      workspaceRoutes: {}
    },
    results: {
      'workspace.readContext': {
        workspaceId: 'repo-legacy::/tmp/legacy',
        branch: 'main',
        displayName: 'legacy',
        terminals: []
      },
      'settings.get': () => ({ settings: { ...settingsStore } }),
      'settings.set': ({ key, value }: { key: string; value: unknown }) => {
        settingsStore[key] = value
        return { ok: true }
      },
      'statusBar.update': (params: { text?: string; tooltip?: string }) => {
        statusUpdates.push(params)
        return { ok: true }
      }
    }
  })

  const worker = await mountWorker(main, { host })
  const snap = await worker.request('state.get', { probe: false })
  assert.equal(snap.globalRoutes.claude?.modelId, 'legacy-v01-model')
  assert.deepEqual(snap.repoRoutes, {})
  assert.equal(snap.fallbackPolicy.mode, 'strict')
  assert.ok(statusUpdates.some((u) => u.text?.includes('(Global)')))

  // Pin a repo route and confirm status bar reflects Repo scope
  await worker.request('routes.set', {
    harnessId: 'codex',
    scope: 'repo',
    repoId: 'repo-legacy',
    route: {
      mode: 'local',
      engineId: 'ollama',
      modelId: 'qwen3-coder:30b',
      contextLength: 32768
    }
  })
  assert.ok(statusUpdates[statusUpdates.length - 1]?.text?.includes('(Repo)'))
  assert.ok(statusUpdates[statusUpdates.length - 1]?.tooltip?.includes('Repo'))

  // Panel edits fallback policy -> writes to Orca settings; subsequent Orca Settings UI edit takes effect immediately
  await worker.request('fallback.set', { mode: 'cloud' })
  assert.equal(settingsStore.offlineFallbackMode, 'cloud')
  settingsStore.offlineFallbackTimeoutMs = 900
  settingsStore.offlineFallbackMode = 'strict'
  const afterSettingsEdit = await worker.request('state.get', { probe: false })
  assert.equal(afterSettingsEdit.fallbackPolicy.mode, 'strict')
  assert.equal(afterSettingsEdit.fallbackPolicy.timeoutMs, 900)

  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('ignores directories and non-executable files in PATH and never runs remote curl|bash scripts', async () => {
  const home = await makeTempHome()
  const localBin = path.join(home, '.local', 'bin')
  await fs.mkdir(localBin, { recursive: true })
  // Create a directory named `claude` and a non-executable file named `codex` — neither should count as installed
  await fs.mkdir(path.join(localBin, 'claude'), { recursive: true })
  await fs.writeFile(path.join(localBin, 'codex'), 'not executable', 'utf8')
  await fs.chmod(path.join(localBin, 'codex'), 0o644)

  // Create executable cursor binary inside ~/.local/bin
  const cursorAgentPath = path.join(localBin, 'cursor-agent')
  await fs.writeFile(cursorAgentPath, '#!/bin/sh\n', 'utf8')
  await fs.chmod(cursorAgentPath, 0o755)

  let shellExecCount = 0
  setWorkerDepsForTest({
    fetchImpl: mockFetch,
    homeDir: home,
    pathEnv: localBin,
    runCommandImpl: async () => {
      shellExecCount += 1
      return { stdout: 'ok', stderr: '' }
    }
  })

  const host = mockHost({
    results: {
      'workspace.readContext': null,
      'statusBar.update': { ok: true },
      'notifications.show': { delivered: true }
    }
  })
  const worker = await mountWorker(main, { host })

  const snap = await worker.request('state.get', { probe: false })
  assert.equal(snap.harnessInstalls.claude?.installed, false)
  assert.equal(snap.harnessInstalls.codex?.installed, false)
  assert.equal(snap.harnessInstalls.cursor?.installed, true)
  assert.ok(snap.harnessInstalls.goose?.globalCommand.includes('curl -fsSL'))

  // Script harness install is rejected without running any shell script
  await assert.rejects(
    () =>
      worker.request('harnesses.install', {
        harnessId: 'goose',
        scope: 'repo',
        repoId: 'repo-1',
        confirmed: true
      }),
    /terminal|scoped/i
  )
  assert.equal(shellExecCount, 0)

  await fs.rm(localBin, { recursive: true, force: true }).catch(() => {})
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('stores API keys exclusively in encrypted orca.secrets, migrates legacy plaintext keys, and never leaks them to storage or snapshots', async () => {
  const home = await makeTempHome()
  let receivedAuth: string | undefined

  const secretFetch: FetchLike = async (url, init) => {
    if (url.startsWith('http://10.0.0.9:8000/v1/models')) {
      receivedAuth = init?.headers?.Authorization
      if (receivedAuth === 'Bearer rotated-secret-key' || receivedAuth === 'Bearer legacy-plain-key') {
        return {
          ok: true,
          status: 200,
          json: async () => ({ data: [{ id: 'lan-model-70b', owned_by: 'vllm' }] })
        }
      }
      return { ok: false, status: 401, json: async () => ({ error: 'unauthorized' }) }
    }
    throw new Error('ECONNREFUSED')
  }

  setWorkerDepsForTest({ fetchImpl: secretFetch, homeDir: home })
  const host = mockHost({
    storage: {
      // Simulate legacy v0.2.0 storage with a plaintext apiKey
      engines: [
        {
          id: 'lan-vllm',
          name: 'LAN vLLM',
          kind: 'vllm',
          baseUrl: 'http://10.0.0.9:8000',
          apiSupport: 'both',
          apiKey: 'legacy-plain-key',
          enabled: true
        }
      ]
    },
    results: {
      'workspace.readContext': null,
      'statusBar.update': { ok: true }
    }
  })

  const worker = await mountWorker(main, { host })

  // 1. Probing migrates legacy plaintext key into orca.secrets and strips it from plain storage & snapshot
  const probed = await worker.request('engines.probe')
  const lan = probed.engines.find((e) => e.engine.id === 'lan-vllm')
  assert.equal(lan?.online, true)
  assert.equal(lan?.authSource, 'secret')
  assert.equal(lan?.engine.hasSecretKey, true)
  assert.equal(lan?.engine.apiKey, undefined)
  assert.equal(host.data().secrets['engine-api-key:lan-vllm'], 'legacy-plain-key')
  const storedJson = JSON.stringify(host.data().storage)
  assert.equal(storedJson.includes('legacy-plain-key'), false)

  // 2. Rotating key via engines.setSecret updates orca.secrets and never leaks into storage/snapshot
  const rotated = await worker.request('engines.setSecret', {
    engineId: 'lan-vllm',
    apiKey: 'rotated-secret-key'
  })
  const lanRotated = rotated.engines.find((e) => e.engine.id === 'lan-vllm')
  assert.equal(lanRotated?.online, true)
  assert.equal(lanRotated?.engine.hasSecretKey, true)
  assert.equal(lanRotated?.engine.apiKey, undefined)
  assert.equal(receivedAuth, 'Bearer rotated-secret-key')
  assert.equal(JSON.stringify(rotated).includes('rotated-secret-key'), false)
  assert.equal(JSON.stringify(host.data().storage).includes('rotated-secret-key'), false)

  // 3. agent.launch.before injects the decrypted secret key at launch time
  await worker.request('routes.set', {
    harnessId: 'claude',
    scope: 'global',
    route: {
      mode: 'local',
      engineId: 'lan-vllm',
      modelId: 'lan-model-70b',
      contextLength: 65536
    }
  })
  const launch = await worker.hooks.fire('agent.launch.before', {
    agent: 'claude',
    workspaceId: 'ws-1',
    workspaceKind: 'worktree',
    command: 'claude',
    env: {}
  })
  assert.equal(launch.kind, 'continue')
  if (launch.kind === 'continue') {
    assert.equal(launch.event.env.ANTHROPIC_AUTH_TOKEN, 'rotated-secret-key')
  }

  // 4. Clearing secret removes it from orca.secrets
  const cleared = await worker.request('engines.setSecret', {
    engineId: 'lan-vllm',
    apiKey: null
  })
  assert.equal(host.data().secrets['engine-api-key:lan-vllm'], undefined)
  const lanCleared = cleared.engines.find((e) => e.engine.id === 'lan-vllm')
  assert.equal(lanCleared?.engine.hasSecretKey, undefined)

  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('supports Ollama VRAM telemetry, model load/unload lifecycle controls, and endpoint smoke-tests', async () => {
  const home = await makeTempHome()
  let loadedModels = new Set<string>(['qwen3-coder:30b'])
  const lifecycleBodies: string[] = []

  const ollamaFetch: FetchLike = async (url, init) => {
    if (url === 'http://127.0.0.1:11434/api/tags') {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          models: [{ name: 'qwen3-coder:30b' }, { name: 'gemma3:27b' }]
        })
      }
    }
    if (url === 'http://127.0.0.1:11434/api/ps') {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          models: [...loadedModels].map((name) => ({
            name,
            size_vram: name === 'qwen3-coder:30b' ? 19_000_000_000 : 16_000_000_000
          }))
        })
      }
    }
    if (url === 'http://127.0.0.1:11434/api/generate' && init?.method === 'POST') {
      const body = JSON.parse(init.body ?? '{}') as { model: string; keep_alive: string | number }
      lifecycleBodies.push(`${body.model}:${body.keep_alive}`)
      if (body.keep_alive === 0) loadedModels.delete(body.model)
      else loadedModels.add(body.model)
      return { ok: true, status: 200, json: async () => ({ done: true }) }
    }
    if (url === 'http://127.0.0.1:11434/v1/chat/completions' && init?.method === 'POST') {
      return {
        ok: true,
        status: 200,
        json: async () => ({ choices: [{ message: { role: 'assistant', content: 'ok' } }] })
      }
    }
    if (url === 'http://127.0.0.1:11434/v1/messages' && init?.method === 'POST') {
      return {
        ok: true,
        status: 200,
        json: async () => ({ content: [{ type: 'text', text: 'ok' }] })
      }
    }
    throw new Error('ECONNREFUSED')
  }

  setWorkerDepsForTest({ fetchImpl: ollamaFetch, homeDir: home })
  const host = mockHost({
    results: {
      'workspace.readContext': null,
      'statusBar.update': { ok: true }
    }
  })
  const worker = await mountWorker(main, { host })

  // Probe parses /api/ps size_vram
  const probed = await worker.request('engines.probe')
  const ollama = probed.engines.find((e) => e.engine.id === 'ollama')
  assert.equal(ollama?.supportsLifecycle, true)
  assert.equal(ollama?.vramUsedBytes, 19_000_000_000)
  assert.equal(ollama?.models.find((m) => m.id === 'qwen3-coder:30b')?.vramBytes, 19_000_000_000)

  // Load second model
  const loaded = await worker.request('engines.loadModel', {
    engineId: 'ollama',
    modelId: 'gemma3:27b'
  })
  assert.equal(loaded.ok, true)
  const ollamaAfterLoad = loaded.snapshot.engines.find((e) => e.engine.id === 'ollama')
  assert.equal(ollamaAfterLoad?.vramUsedBytes, 35_000_000_000)

  // Unload first model
  const unloaded = await worker.request('engines.unloadModel', {
    engineId: 'ollama',
    modelId: 'qwen3-coder:30b'
  })
  assert.equal(unloaded.ok, true)
  const ollamaAfterUnload = unloaded.snapshot.engines.find((e) => e.engine.id === 'ollama')
  assert.equal(ollamaAfterUnload?.vramUsedBytes, 16_000_000_000)
  assert.ok(lifecycleBodies.includes('gemma3:27b:15m'))
  assert.ok(lifecycleBodies.includes('qwen3-coder:30b:0'))

  // Smoke-test checks both OpenAI and Anthropic endpoints
  const smoke = await worker.request('engines.smokeTest', { engineId: 'ollama' })
  assert.equal(smoke.ok, true)
  assert.equal(smoke.openaiOk, true)
  assert.equal(smoke.anthropicOk, true)
  assert.ok(typeof smoke.latencyMs === 'number' && smoke.latencyMs >= 0)

  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('saves/applies/renames/deletes presets (with Command Palette slots) and injects per-route reasoningEffort, extraArgs & extraEnv', async () => {
  const home = await makeTempHome()
  setWorkerDepsForTest({ fetchImpl: mockFetch, homeDir: home })
  const host = mockHost({
    results: {
      'workspace.readContext': null,
      'statusBar.update': { ok: true },
      'notifications.show': { delivered: true }
    }
  })
  const worker = await mountWorker(main, { host })

  // Configure Claude + Codex routes with advanced launch knobs
  await worker.request('routes.set', {
    harnessId: 'claude',
    scope: 'global',
    route: {
      mode: 'local',
      engineId: 'omlx',
      modelId: 'mlx-community/Qwen3-Coder-30B',
      contextLength: 131072,
      reasoningEffort: 'high',
      extraArgs: '--max-turns 15 --verbose',
      extraEnv: { MY_CUSTOM_VAR: '42' }
    }
  })
  await worker.request('routes.set', {
    harnessId: 'codex',
    scope: 'global',
    route: {
      mode: 'local',
      engineId: 'ollama',
      modelId: 'qwen3-coder:30b',
      contextLength: 65536,
      reasoningEffort: 'medium'
    }
  })

  // Verify launch hook injects reasoningEffort, extraArgs, extraEnv
  const claudeLaunch = await worker.hooks.fire('agent.launch.before', {
    agent: 'claude',
    workspaceId: 'ws-1',
    workspaceKind: 'worktree',
    command: 'claude',
    env: {}
  })
  assert.equal(claudeLaunch.kind, 'continue')
  if (claudeLaunch.kind === 'continue') {
    assert.equal(claudeLaunch.event.env.CLAUDE_CODE_EFFORT_LEVEL, 'high')
    assert.equal(claudeLaunch.event.env.MY_CUSTOM_VAR, '42')
    assert.ok(claudeLaunch.event.command.includes('--max-turns 15 --verbose'))
  }

  const codexLaunch = await worker.hooks.fire('agent.launch.before', {
    agent: 'codex',
    workspaceId: 'ws-1',
    workspaceKind: 'worktree',
    command: 'codex',
    env: {}
  })
  assert.equal(codexLaunch.kind, 'continue')
  if (codexLaunch.kind === 'continue') {
    assert.ok(codexLaunch.event.command.includes('model_reasoning_effort="medium"'))
  }

  // Save current routes as Preset #1, rename it, reset routes, then apply via Command Palette slot 1
  const savedSnap = await worker.request('presets.save', {
    name: 'Deep Local',
    includeFallback: true
  })
  assert.equal(savedSnap.presets.length, 1)
  const presetId = savedSnap.presets[0].id

  const renamedSnap = await worker.request('presets.rename', {
    id: presetId,
    name: 'Deep Review'
  })
  assert.equal(renamedSnap.presets[0].name, 'Deep Review')

  await worker.request('routes.resetAll', { scope: 'global' })
  const clearedSnap = await worker.request('state.get', { probe: false })
  assert.deepEqual(clearedSnap.globalRoutes, {})

  const cmdOut = await worker.command('harness-switchboard.applyPreset1')
  assert.match(String(cmdOut), /Deep Review/)
  const restoredSnap = await worker.request('state.get', { probe: false })
  assert.equal(restoredSnap.globalRoutes.claude?.reasoningEffort, 'high')
  assert.equal(restoredSnap.globalRoutes.claude?.extraArgs, '--max-turns 15 --verbose')
  assert.equal(restoredSnap.globalRoutes.codex?.modelId, 'qwen3-coder:30b')

  // Delete preset
  const afterDelete = await worker.request('presets.delete', { id: presetId })
  assert.equal(afterDelete.presets.length, 0)

  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('runs opt-in localhost Anthropic <-> OpenAI bridge (text, tool_use, SSE streaming, Claude routing, and teardown on deactivate)', async () => {
  const home = await makeTempHome()

  // Start a real loopback OpenAI-compatible mock server on 127.0.0.1:0
  let failPrimaryNext = false
  const upstreamServer = http.createServer((req, res) => {
    if (req.url === '/v1/chat/completions' && req.method === 'POST') {
      if (failPrimaryNext) {
        failPrimaryNext = false
        res.writeHead(503, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: { message: 'primary temporarily overloaded' } }))
        return
      }
      const chunks: Buffer[] = []
      req.on('data', (c: Buffer) => chunks.push(c))
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
          model?: string
          stream?: boolean
          tools?: unknown[]
          messages?: Array<{ role: string; content: string }>
        }
        if (body.stream) {
          res.writeHead(200, { 'Content-Type': 'text/event-stream' })
          res.write(
            `data: ${JSON.stringify({
              id: 'chatcmpl-sse',
              choices: [{ index: 0, delta: { role: 'assistant', content: 'Hello ' }, finish_reason: null }]
            })}\n\n`
          )
          res.write(
            `data: ${JSON.stringify({
              id: 'chatcmpl-sse',
              choices: [
                {
                  index: 0,
                  delta: {
                    tool_calls: [
                      {
                        index: 0,
                        id: 'call_sse_1',
                        type: 'function',
                        function: { name: 'read_file', arguments: '{"path":"README.md"}' }
                      }
                    ]
                  },
                  finish_reason: null
                }
              ]
            })}\n\n`
          )
          res.write(
            `data: ${JSON.stringify({
              id: 'chatcmpl-sse',
              choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
              usage: { prompt_tokens: 12, completion_tokens: 7 }
            })}\n\n`
          )
          res.end('data: [DONE]\n\n')
          return
        }

        if (Array.isArray(body.tools) && body.tools.length > 0) {
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(
            JSON.stringify({
              id: 'chatcmpl-tool',
              model: body.model,
              choices: [
                {
                  index: 0,
                  finish_reason: 'tool_calls',
                  message: {
                    role: 'assistant',
                    content: 'Checking file.',
                    tool_calls: [
                      {
                        id: 'call_1',
                        type: 'function',
                        function: { name: 'read_file', arguments: '{"path":"a.ts"}' }
                      }
                    ]
                  }
                }
              ],
              usage: { prompt_tokens: 10, completion_tokens: 8 }
            })
          )
          return
        }

        const sys = body.messages?.find((m) => m.role === 'system')?.content ?? ''
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify({
            id: 'chatcmpl-text',
            model: body.model,
            choices: [
              {
                index: 0,
                finish_reason: 'stop',
                message: { role: 'assistant', content: `Echo:${sys}` }
              }
            ],
            usage: { prompt_tokens: 5, completion_tokens: 4 }
          })
        )
      })
      return
    }
    res.writeHead(404)
    res.end()
  })

  const backupServer = http.createServer((req, res) => {
    if (req.url === '/v1/chat/completions' && req.method === 'POST') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(
        JSON.stringify({
          id: 'chatcmpl-backup',
          model: 'backup-model',
          choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'FromBackup' } }],
          usage: { prompt_tokens: 3, completion_tokens: 2 }
        })
      )
      return
    }
    res.writeHead(404)
    res.end()
  })

  await new Promise<void>((resolve) => upstreamServer.listen(0, '127.0.0.1', () => resolve()))
  await new Promise<void>((resolve) => backupServer.listen(0, '127.0.0.1', () => resolve()))
  const upstreamAddr = upstreamServer.address()
  const backupAddr = backupServer.address()
  assert.ok(upstreamAddr && typeof upstreamAddr !== 'string')
  assert.ok(backupAddr && typeof backupAddr !== 'string')
  const upstreamUrl = `http://127.0.0.1:${upstreamAddr.port}`
  const backupUrl = `http://127.0.0.1:${backupAddr.port}`

  let worker: Awaited<ReturnType<typeof mountWorker>> | undefined
  try {
    setWorkerDepsForTest({ fetchImpl: mockFetch, homeDir: home })
    const host = mockHost({
      results: {
        'workspace.readContext': null,
        'statusBar.update': { ok: true }
      }
    })
    worker = await mountWorker(main, { host })

    // Point built-in OpenAI-only engine `mlxlm` at primary and `llamacpp` at backup for failover
    await worker.request('engines.upsert', {
      id: 'mlxlm',
      name: 'MLX-LM',
      kind: 'mlxlm',
      baseUrl: upstreamUrl,
      apiSupport: 'openai',
      enabled: true
    })
    await worker.request('engines.upsert', {
      id: 'llamacpp',
      name: 'llama.cpp',
      kind: 'llamacpp',
      baseUrl: backupUrl,
      apiSupport: 'openai',
      enabled: true
    })
    await worker.request('fallback.set', {
      mode: 'backup-engine',
      backupEngineId: 'llamacpp',
      backupModelId: 'backup-model'
    })

    // Bridge is off by default
    const initial = await worker.request('state.get', { probe: false })
    assert.equal(initial.bridge.running, false)

    // Enable bridge targeting mlxlm
    const enabled = await worker.request('bridge.configure', {
      enabled: true,
      engineId: 'mlxlm'
    })
    assert.equal(enabled.bridge.running, true)
    assert.ok(enabled.bridge.url?.startsWith('http://127.0.0.1:'))
    const bridgeUrl = enabled.bridge.url!
    const bridgeToken = getActiveBridgeAuthTokenForTest()
    assert.ok(bridgeToken && bridgeToken.length === 64)
    // Bridge auth token must never be serialized into snapshots or /health
    assert.equal(JSON.stringify(enabled).includes(bridgeToken), false)
    const healthResp = await fetch(`${bridgeUrl}/health`)
    assert.equal(healthResp.status, 200)
    assert.equal((await healthResp.text()).includes(bridgeToken), false)

    // 1. Non-streaming text + system prompt (authenticated via x-api-key)
    const textResp = await fetch(`${bridgeUrl}/v1/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': bridgeToken },
      body: JSON.stringify({
        model: 'mlx-qwen',
        max_tokens: 64,
        system: 'Be brief',
        messages: [{ role: 'user', content: 'Hi' }]
      })
    })
    assert.equal(textResp.status, 200)
    const textJson = (await textResp.json()) as {
      type: string
      stop_reason: string
      content: Array<{ type: string; text?: string }>
    }
    assert.equal(textJson.type, 'message')
    assert.equal(textJson.stop_reason, 'end_turn')
    assert.equal(textJson.content[0]?.text, 'Echo:Be brief')

    // 2. Tool-use round-trip
    const toolResp = await fetch(`${bridgeUrl}/v1/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': bridgeToken },
      body: JSON.stringify({
        model: 'mlx-qwen',
        max_tokens: 64,
        tools: [
          {
            name: 'read_file',
            description: 'Read a file',
            input_schema: { type: 'object', properties: { path: { type: 'string' } } }
          }
        ],
        messages: [{ role: 'user', content: 'Read a.ts' }]
      })
    })
    assert.equal(toolResp.status, 200)
    const toolJson = (await toolResp.json()) as {
      stop_reason: string
      content: Array<{ type: string; id?: string; name?: string; input?: Record<string, unknown> }>
    }
    assert.equal(toolJson.stop_reason, 'tool_use')
    const toolBlock = toolJson.content.find((b) => b.type === 'tool_use')
    assert.equal(toolBlock?.name, 'read_file')
    assert.deepEqual(toolBlock?.input, { path: 'a.ts' })

    // 3. Streaming SSE (text_delta + input_json_delta)
    const sseResp = await fetch(`${bridgeUrl}/v1/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': bridgeToken },
      body: JSON.stringify({
        model: 'mlx-qwen',
        max_tokens: 64,
        stream: true,
        messages: [{ role: 'user', content: 'Stream please' }]
      })
    })
    assert.equal(sseResp.status, 200)
    const sseBody = await sseResp.text()
    assert.ok(sseBody.includes('event: message_start'))
    assert.ok(sseBody.includes('"type":"text_delta","text":"Hello "'))
    assert.ok(sseBody.includes('"type":"tool_use","id":"call_sse_1","name":"read_file"'))
    assert.ok(sseBody.includes('"type":"input_json_delta"'))
    assert.ok(sseBody.includes('event: message_stop'))

    // 4. Request-level failover: primary returns 503 -> bridge retries backup target transparently
    failPrimaryNext = true
    const failoverResp = await fetch(`${bridgeUrl}/v1/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': bridgeToken },
      body: JSON.stringify({
        model: 'mlx-qwen',
        max_tokens: 64,
        messages: [{ role: 'user', content: 'Failover please' }]
      })
    })
    assert.equal(failoverResp.status, 200)
    const failoverJson = (await failoverResp.json()) as {
      content: Array<{ type: string; text?: string }>
    }
    assert.equal(failoverJson.content[0]?.text, 'FromBackup')

    // 5. Claude Code routed to OpenAI-only mlxlm automatically receives bridge URL and bridge bearer token
    await worker.request('fallback.set', { mode: 'strict' })
    await worker.request('routes.set', {
      harnessId: 'claude',
      scope: 'global',
      route: {
        mode: 'local',
        engineId: 'mlxlm',
        modelId: 'mlx-qwen',
        contextLength: 65536
      }
    })
    const launch = await worker.hooks.fire('agent.launch.before', {
      agent: 'claude',
      workspaceId: 'ws-1',
      workspaceKind: 'worktree',
      command: 'claude',
      env: {}
    })
    assert.equal(launch.kind, 'continue')
    if (launch.kind === 'continue') {
      assert.equal(launch.event.env.ANTHROPIC_BASE_URL, bridgeUrl)
      assert.equal(launch.event.env.ANTHROPIC_AUTH_TOKEN, bridgeToken)
      assert.equal(launch.event.env.ANTHROPIC_API_KEY, bridgeToken)
    }

    assert.deepEqual(worker.refusals, [])

    // 6. Deactivate stops the localhost bridge cleanly
    await worker.deactivate()
    worker = undefined
    await assert.rejects(() => fetch(`${bridgeUrl}/health`))
  } finally {
    if (worker) await worker.deactivate().catch(() => {})
    await new Promise<void>((resolve) => upstreamServer.close(() => resolve()))
    await new Promise<void>((resolve) => backupServer.close(() => resolve()))
  }
})

test('supports LM Studio /api/v0/models + load/unload and oMLX load/unload + remote keyring secret overriding ~/.omlx/settings.json', async () => {
  const home = await makeTempHome()
  const omlxDir = path.join(home, '.omlx')
  await fs.mkdir(omlxDir, { recursive: true })
  await fs.writeFile(
    path.join(omlxDir, 'settings.json'),
    JSON.stringify({ auth: { api_key: 'local-omlx-disk-key' } }),
    'utf8'
  )

  const lmsLoaded = new Set<string>(['qwen2.5-coder-14b'])
  const omlxLoaded = new Set<string>()
  const lifecycleCalls: Array<{ url: string; auth?: string; body: Record<string, unknown> }> = []
  let remoteOmlxAuthHeader: string | undefined

  const lifecycleFetch: FetchLike = async (url, init) => {
    const auth = init?.headers?.Authorization
    if (url === 'http://127.0.0.1:1234/api/v0/models') {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          data: [
            {
              id: 'qwen2.5-coder-14b',
              owned_by: 'lmstudio',
              state: lmsLoaded.has('qwen2.5-coder-14b') ? 'loaded' : 'not-loaded',
              max_context_length: 131072,
              vram_bytes: lmsLoaded.has('qwen2.5-coder-14b') ? 10_000_000_000 : 0
            },
            {
              id: 'gemma-3-27b',
              owned_by: 'lmstudio',
              state: lmsLoaded.has('gemma-3-27b') ? 'loaded' : 'not-loaded',
              max_context_length: 65536,
              vram_bytes: lmsLoaded.has('gemma-3-27b') ? 18_000_000_000 : 0
            }
          ]
        })
      }
    }
    if (url === 'http://127.0.0.1:1234/api/v1/models/load' && init?.method === 'POST') {
      const body = JSON.parse(init.body ?? '{}') as { model: string }
      lifecycleCalls.push({ url, auth, body })
      lmsLoaded.add(body.model)
      return { ok: true, status: 200, json: async () => ({ loaded: true }) }
    }
    if (url === 'http://127.0.0.1:1234/api/v1/models/unload' && init?.method === 'POST') {
      const body = JSON.parse(init.body ?? '{}') as { instance_id?: string; model: string }
      lifecycleCalls.push({ url, auth, body })
      lmsLoaded.delete(body.model)
      return { ok: true, status: 200, json: async () => ({ unloaded: true }) }
    }
    if (url === 'http://127.0.0.1:8000/v1/models') {
      if (auth !== 'Bearer local-omlx-disk-key') {
        return { ok: false, status: 401, json: async () => ({}) }
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          data: [
            {
              id: 'omlx-local-model',
              owned_by: 'omlx',
              loaded: omlxLoaded.has('omlx-local-model')
            }
          ]
        })
      }
    }
    if (url === 'http://127.0.0.1:8000/v1/models/load' && init?.method === 'POST') {
      const body = JSON.parse(init.body ?? '{}') as { model: string }
      lifecycleCalls.push({ url, auth, body })
      omlxLoaded.add(body.model)
      return { ok: true, status: 200, json: async () => ({ ok: true }) }
    }
    if (url === 'http://127.0.0.1:8000/v1/models/unload' && init?.method === 'POST') {
      const body = JSON.parse(init.body ?? '{}') as { model: string }
      lifecycleCalls.push({ url, auth, body })
      omlxLoaded.delete(body.model)
      return { ok: true, status: 200, json: async () => ({ ok: true }) }
    }
    if (url === 'http://10.0.0.55:8000/v1/models') {
      remoteOmlxAuthHeader = auth
      if (auth === 'Bearer remote-omlx-secret') {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            data: [{ id: 'remote-omlx-72b', owned_by: 'omlx', loaded: true }]
          })
        }
      }
      return { ok: false, status: 401, json: async () => ({ error: 'unauthorized' }) }
    }
    throw new Error('ECONNREFUSED')
  }

  setWorkerDepsForTest({ fetchImpl: lifecycleFetch, homeDir: home })
  const host = mockHost({
    results: {
      'workspace.readContext': null,
      'statusBar.update': { ok: true }
    }
  })
  const worker = await mountWorker(main, { host })

  // 1. LM Studio /api/v0/models parsing (loaded state, VRAM, contextLength)
  const probed = await worker.request('engines.probe')
  const lms = probed.engines.find((e) => e.engine.id === 'lmstudio')
  assert.equal(lms?.online, true)
  assert.equal(lms?.supportsLifecycle, true)
  assert.equal(lms?.vramUsedBytes, 10_000_000_000)
  const lmsQwen = lms?.models.find((m) => m.id === 'qwen2.5-coder-14b')
  const lmsGemma = lms?.models.find((m) => m.id === 'gemma-3-27b')
  assert.equal(lmsQwen?.loaded, true)
  assert.equal(lmsQwen?.contextLength, 131072)
  assert.equal(lmsGemma?.loaded, undefined)

  // 2. LM Studio load & unload lifecycle endpoints
  const lmsLoad = await worker.request('engines.loadModel', {
    engineId: 'lmstudio',
    modelId: 'gemma-3-27b'
  })
  assert.equal(lmsLoad.ok, true)
  const lmsAfterLoad = lmsLoad.snapshot.engines.find((e) => e.engine.id === 'lmstudio')
  assert.equal(lmsAfterLoad?.vramUsedBytes, 28_000_000_000)
  assert.equal(lmsAfterLoad?.models.find((m) => m.id === 'gemma-3-27b')?.loaded, true)

  const lmsUnload = await worker.request('engines.unloadModel', {
    engineId: 'lmstudio',
    modelId: 'qwen2.5-coder-14b'
  })
  assert.equal(lmsUnload.ok, true)
  const lmsAfterUnload = lmsUnload.snapshot.engines.find((e) => e.engine.id === 'lmstudio')
  assert.equal(lmsAfterUnload?.vramUsedBytes, 18_000_000_000)
  assert.ok(
    lifecycleCalls.some(
      (c) =>
        c.url === 'http://127.0.0.1:1234/api/v1/models/unload' &&
        c.body.instance_id === 'qwen2.5-coder-14b' &&
        c.body.model === 'qwen2.5-coder-14b'
    )
  )

  // 3. oMLX load & unload lifecycle endpoints (with ~/.omlx/settings.json auth)
  const omlxLoad = await worker.request('engines.loadModel', {
    engineId: 'omlx',
    modelId: 'omlx-local-model'
  })
  assert.equal(omlxLoad.ok, true)
  assert.equal(
    omlxLoad.snapshot.engines
      .find((e) => e.engine.id === 'omlx')
      ?.models.find((m) => m.id === 'omlx-local-model')?.loaded,
    true
  )
  const omlxUnload = await worker.request('engines.unloadModel', {
    engineId: 'omlx',
    modelId: 'omlx-local-model'
  })
  assert.equal(omlxUnload.ok, true)
  assert.ok(
    lifecycleCalls.some(
      (c) =>
        c.url === 'http://127.0.0.1:8000/v1/models/load' && c.auth === 'Bearer local-omlx-disk-key'
    )
  )
  assert.ok(
    lifecycleCalls.some(
      (c) =>
        c.url === 'http://127.0.0.1:8000/v1/models/unload' && c.auth === 'Bearer local-omlx-disk-key'
    )
  )

  // 4. Remote oMLX host with explicit secret in orca.secrets overrides ~/.omlx/settings.json
  const afterRemote = await worker.request('engines.upsert', {
    id: 'remote-omlx',
    name: 'Remote oMLX',
    kind: 'omlx',
    baseUrl: 'http://10.0.0.55:8000',
    apiSupport: 'both',
    apiKey: 'remote-omlx-secret',
    enabled: true
  })
  const remoteStatus = afterRemote.engines.find((e) => e.engine.id === 'remote-omlx')
  assert.equal(remoteStatus?.online, true)
  assert.equal(remoteStatus?.authSource, 'secret')
  assert.equal(remoteOmlxAuthHeader, 'Bearer remote-omlx-secret')
  assert.equal(remoteStatus?.models[0]?.id, 'remote-omlx-72b')

  await worker.request('routes.set', {
    harnessId: 'claude',
    scope: 'global',
    route: {
      mode: 'local',
      engineId: 'remote-omlx',
      modelId: 'remote-omlx-72b',
      contextLength: 65536
    }
  })
  const remoteLaunch = await worker.hooks.fire('agent.launch.before', {
    agent: 'claude',
    workspaceId: 'ws-1',
    workspaceKind: 'worktree',
    command: 'claude',
    env: {}
  })
  assert.equal(remoteLaunch.kind, 'continue')
  if (remoteLaunch.kind === 'continue') {
    assert.equal(remoteLaunch.event.env.ANTHROPIC_AUTH_TOKEN, 'remote-omlx-secret')
  }

  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('engines.smokeTest reports 401 auth errors, protocol-specific checks, and prefers loaded model when modelId is omitted', async () => {
  const home = await makeTempHome()
  const smokedBodies: Array<{ url: string; model?: string }> = []

  const smokeFetch: FetchLike = async (url, init) => {
    if (url === 'http://127.0.0.1:8000/v1/models') {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          data: [
            { id: 'alpha-unloaded', owned_by: 'omlx' },
            { id: 'zeta-loaded', owned_by: 'omlx', loaded: true }
          ]
        })
      }
    }
    if (url === 'http://127.0.0.1:8000/v1/chat/completions' && init?.method === 'POST') {
      const parsed = JSON.parse(init.body ?? '{}') as { model?: string }
      smokedBodies.push({ url, model: parsed.model })
      return { ok: true, status: 200, json: async () => ({ choices: [] }) }
    }
    if (url === 'http://127.0.0.1:8000/v1/messages' && init?.method === 'POST') {
      const parsed = JSON.parse(init.body ?? '{}') as { model?: string }
      smokedBodies.push({ url, model: parsed.model })
      return { ok: true, status: 200, json: async () => ({ content: [] }) }
    }
    if (url === 'http://127.0.0.1:8081/v1/chat/completions' && init?.method === 'POST') {
      const parsed = JSON.parse(init.body ?? '{}') as { model?: string }
      smokedBodies.push({ url, model: parsed.model })
      return { ok: true, status: 200, json: async () => ({ choices: [] }) }
    }
    if (url === 'http://127.0.0.1:9001/v1/messages' && init?.method === 'POST') {
      const parsed = JSON.parse(init.body ?? '{}') as { model?: string }
      smokedBodies.push({ url, model: parsed.model })
      return { ok: true, status: 200, json: async () => ({ content: [] }) }
    }
    if (url === 'http://127.0.0.1:9002/v1/chat/completions' || url === 'http://127.0.0.1:9002/v1/messages') {
      return { ok: false, status: 401, json: async () => ({ error: 'unauthorized' }) }
    }
    throw new Error('ECONNREFUSED')
  }

  setWorkerDepsForTest({ fetchImpl: smokeFetch, homeDir: home })
  const host = mockHost({
    results: {
      'workspace.readContext': null,
      'statusBar.update': { ok: true }
    }
  })
  const worker = await mountWorker(main, { host })

  // 1. Probe oMLX so cache has alpha-unloaded + zeta-loaded; omit modelId -> prefers zeta-loaded
  await worker.request('engines.probe')
  const omlxSmoke = await worker.request('engines.smokeTest', { engineId: 'omlx' })
  assert.equal(omlxSmoke.ok, true)
  assert.equal(omlxSmoke.modelId, 'zeta-loaded')
  assert.equal(omlxSmoke.openaiOk, true)
  assert.equal(omlxSmoke.anthropicOk, true)
  assert.ok(smokedBodies.some((b) => b.url.includes(':8000/v1/chat/completions') && b.model === 'zeta-loaded'))

  // 2. OpenAI-only engine (mlxlm) checks only OpenAI endpoint
  const oaiOnly = await worker.request('engines.smokeTest', {
    engineId: 'mlxlm',
    modelId: 'mlx-model'
  })
  assert.equal(oaiOnly.ok, true)
  assert.equal(oaiOnly.openaiOk, true)
  assert.equal(oaiOnly.openaiStatus, 200)
  assert.equal(oaiOnly.anthropicOk, undefined)

  // 3. Anthropic-only custom engine checks only Anthropic endpoint
  await worker.request('engines.upsert', {
    id: 'anth-only',
    name: 'Anthropic Only',
    kind: 'custom',
    baseUrl: 'http://127.0.0.1:9001',
    apiSupport: 'anthropic',
    enabled: true
  })
  const anthOnly = await worker.request('engines.smokeTest', {
    engineId: 'anth-only',
    modelId: 'claude-local'
  })
  assert.equal(anthOnly.ok, true)
  assert.equal(anthOnly.anthropicOk, true)
  assert.equal(anthOnly.anthropicStatus, 200)
  assert.equal(anthOnly.openaiOk, undefined)

  // 4. 401 auth failure across both protocols
  await worker.request('engines.upsert', {
    id: 'auth-fail',
    name: 'Auth Fail',
    kind: 'custom',
    baseUrl: 'http://127.0.0.1:9002',
    apiSupport: 'both',
    enabled: true
  })
  const failed = await worker.request('engines.smokeTest', {
    engineId: 'auth-fail',
    modelId: 'locked-model'
  })
  assert.equal(failed.ok, false)
  assert.equal(failed.openaiOk, false)
  assert.equal(failed.openaiStatus, 401)
  assert.equal(failed.anthropicOk, false)
  assert.equal(failed.anthropicStatus, 401)
  assert.match(failed.message, /HTTP 401/)

  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('injects OLLAMA_NUM_CTX for Ollama routes and safely shell-quotes extraArgs metacharacters', async () => {
  const home = await makeTempHome()
  setWorkerDepsForTest({ fetchImpl: mockFetch, homeDir: home })
  const host = mockHost({
    results: {
      'workspace.readContext': null,
      'statusBar.update': { ok: true }
    }
  })
  const worker = await mountWorker(main, { host })

  // Ollama route injects OLLAMA_NUM_CTX and quotes extraArgs metacharacters
  await worker.request('routes.set', {
    harnessId: 'claude',
    scope: 'global',
    route: {
      mode: 'local',
      engineId: 'ollama',
      modelId: 'qwen3-coder:30b',
      contextLength: 131072,
      extraArgs: '--prompt "hello; rm -rf"'
    }
  })
  const ollamaLaunch = await worker.hooks.fire('agent.launch.before', {
    agent: 'claude',
    workspaceId: 'ws-1',
    workspaceKind: 'worktree',
    command: 'claude',
    env: {}
  })
  assert.equal(ollamaLaunch.kind, 'continue')
  if (ollamaLaunch.kind === 'continue') {
    assert.equal(ollamaLaunch.event.env.OLLAMA_NUM_CTX, '131072')
    assert.ok(ollamaLaunch.event.command.includes("--prompt 'hello; rm -rf'"))
  }

  // extraEnv can explicitly override OLLAMA_NUM_CTX
  await worker.request('routes.set', {
    harnessId: 'claude',
    scope: 'global',
    route: {
      mode: 'local',
      engineId: 'ollama',
      modelId: 'qwen3-coder:30b',
      contextLength: 131072,
      extraEnv: { OLLAMA_NUM_CTX: '32768' }
    }
  })
  const overrideLaunch = await worker.hooks.fire('agent.launch.before', {
    agent: 'claude',
    workspaceId: 'ws-1',
    workspaceKind: 'worktree',
    command: 'claude',
    env: {}
  })
  assert.equal(overrideLaunch.kind, 'continue')
  if (overrideLaunch.kind === 'continue') {
    assert.equal(overrideLaunch.event.env.OLLAMA_NUM_CTX, '32768')
  }

  // Non-Ollama engine (omlx) does NOT receive OLLAMA_NUM_CTX
  await worker.request('routes.set', {
    harnessId: 'claude',
    scope: 'global',
    route: {
      mode: 'local',
      engineId: 'omlx',
      modelId: 'mlx-community/Qwen3-Coder-30B',
      contextLength: 65536
    }
  })
  const omlxLaunch = await worker.hooks.fire('agent.launch.before', {
    agent: 'claude',
    workspaceId: 'ws-1',
    workspaceKind: 'worktree',
    command: 'claude',
    env: {}
  })
  assert.equal(omlxLaunch.kind, 'continue')
  if (omlxLaunch.kind === 'continue') {
    assert.equal(omlxLaunch.event.env.OLLAMA_NUM_CTX, undefined)
  }

  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('persists syncMeta on autoSyncConfigFiles launch, deduplicates shared opencode/opencode2 restoreAll, and strips local TOML fallback cleanly', async () => {
  const home = await makeTempHome()
  setWorkerDepsForTest({ fetchImpl: mockFetch, homeDir: home })

  // Seed existing ~/.config/opencode/opencode.json so backup is created on sync
  const ocDir = path.join(home, '.config', 'opencode')
  await fs.mkdir(ocDir, { recursive: true })
  const ocPath = path.join(ocDir, 'opencode.json')
  const originalOc = `${JSON.stringify({ model: 'anthropic/claude-sonnet-4' }, null, 2)}\n`
  await fs.writeFile(ocPath, originalOc, 'utf8')

  const host = mockHost({
    settings: { autoSyncConfigFiles: true },
    results: {
      'workspace.readContext': null,
      'statusBar.update': { ok: true }
    }
  })
  const worker = await mountWorker(main, { host })

  // 1. autoSyncConfigFiles=true persists syncMeta during agent.launch.before for Pi
  await worker.request('routes.set', {
    harnessId: 'pi',
    scope: 'global',
    route: {
      mode: 'local',
      engineId: 'omlx',
      modelId: 'pi-autosync-model',
      contextLength: 65536
    }
  })
  // Reset syncMeta to verify launch hook itself populates syncMeta for newly launched pi route
  await worker.request('config.restore', { harnessId: 'pi' })
  await worker.hooks.fire('agent.launch.before', {
    agent: 'pi',
    workspaceId: 'ws-1',
    workspaceKind: 'worktree',
    command: 'pi',
    env: {}
  })
  const afterLaunchSnap = await worker.request('state.get', { probe: false })
  const piCfg = afterLaunchSnap.configFiles.find((f) => f.harnessId === 'pi')
  assert.equal(piCfg?.lastSyncedModel, 'pi-autosync-model')
  assert.ok(typeof piCfg?.lastSyncedAt === 'number')

  // 2. config.restoreAll deduplicates shared ~/.config/opencode/opencode.json across opencode & opencode2
  await worker.request('engines.probe')
  await worker.request('bots.publishCatalog', { harnessIds: ['opencode', 'opencode2'] })
  const restoreAll = await worker.request('config.restoreAll')
  assert.deepEqual(restoreAll.errors, [])
  // Count should reflect deduplicated restores: 1 for pi + 1 for shared opencode/opencode2 = 2
  assert.equal(restoreAll.count, 2)
  assert.equal(await fs.readFile(ocPath, 'utf8'), originalOc)
  const afterRestoreSnap = restoreAll.snapshot
  assert.equal(
    afterRestoreSnap.configFiles.find((f) => f.harnessId === 'opencode')?.catalogModelCount,
    undefined
  )
  assert.equal(
    afterRestoreSnap.configFiles.find((f) => f.harnessId === 'opencode2')?.catalogModelCount,
    undefined
  )

  // 3. restoreHarnessConfigFile TOML fallback (no .switchboard.bak) strips local_* model_provider + matching model, preserving unrelated model keys
  const codexDir = path.join(home, '.codex')
  await fs.mkdir(codexDir, { recursive: true })
  const codexPath = path.join(codexDir, 'config.toml')
  await fs.writeFile(
    codexPath,
    [
      'model_provider = "local_omlx"',
      'model = "qwen3-coder:30b"',
      '',
      '[profiles.other]',
      'model = "keep-unrelated-profile-model"',
      '',
      '# BEGIN switchboard (managed by Orca Switchboard plugin)',
      '[model_providers.local_omlx]',
      'name = "oMLX"',
      '# END switchboard',
      ''
    ].join('\n'),
    'utf8'
  )
  await restoreHarnessConfigFile('codex', home)
  const cleanedCodex = await fs.readFile(codexPath, 'utf8')
  assert.equal(cleanedCodex.includes('model_provider = "local_omlx"'), false)
  assert.equal(cleanedCodex.includes('model = "qwen3-coder:30b"'), false)
  assert.equal(cleanedCodex.includes('BEGIN switchboard'), false)
  assert.ok(cleanedCodex.includes('model = "keep-unrelated-profile-model"'))

  // When model_provider is non-local (e.g. "openai"), restoreHarnessConfigFile preserves top-level model_provider & model
  await fs.writeFile(
    codexPath,
    [
      'model_provider = "openai"',
      'model = "gpt-5"',
      '',
      '# BEGIN switchboard (managed by Orca Switchboard plugin)',
      '[model_providers.local_omlx]',
      'name = "oMLX"',
      '# END switchboard',
      ''
    ].join('\n'),
    'utf8'
  )
  await restoreHarnessConfigFile('codex', home)
  const preservedCodex = await fs.readFile(codexPath, 'utf8')
  assert.ok(preservedCodex.includes('model_provider = "openai"'))
  assert.ok(preservedCodex.includes('model = "gpt-5"'))
  assert.equal(preservedCodex.includes('BEGIN switchboard'), false)

  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('bridge handles SSE usage/block-stop/un-newlined flush, request edge cases, failover backupModelId, live target sync, anthropic guard, and engine isolation', async () => {
  const home = await makeTempHome()

  // Unit assertions for convertAnthropicRequestToOpenAi edge cases
  const converted = convertAnthropicRequestToOpenAi({
    model: 'claude-sonnet-4',
    tool_choice: { type: 'none' },
    messages: [
      { role: 'assistant', content: [] },
      {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'call_err_1',
            is_error: true,
            content: [{ type: 'text', text: 'permission denied' }]
          }
        ]
      }
    ]
  })
  assert.equal(converted.tool_choice, 'none')
  const convertedMsgs = converted.messages as Array<Record<string, unknown>>
  assert.equal(convertedMsgs[0]?.role, 'assistant')
  assert.equal(convertedMsgs[0]?.content, '')
  assert.equal(convertedMsgs[1]?.role, 'tool')
  assert.equal(convertedMsgs[1]?.content, '[Tool Error]\npermission denied')

  // Real loopback upstream servers
  let failPrimary = false
  let lastPrimaryAuth: string | undefined
  let lastBackupModel: string | undefined

  const primaryServer = http.createServer((req, res) => {
    if (req.url === '/v1/chat/completions' && req.method === 'POST') {
      lastPrimaryAuth = req.headers.authorization
      if (failPrimary) {
        failPrimary = false
        res.writeHead(503, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: { message: 'overloaded' } }))
        return
      }
      const chunks: Buffer[] = []
      req.on('data', (c: Buffer) => chunks.push(c))
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { stream?: boolean; model?: string }
        if (body.stream) {
          res.writeHead(200, { 'Content-Type': 'text/event-stream' })
          // Text chunk (block 0) -> tool_use chunk (closes block 0, opens block 1) -> un-newlined final chunk with usage
          res.write(
            `data: ${JSON.stringify({
              id: 'chatcmpl-1',
              choices: [{ index: 0, delta: { role: 'assistant', content: 'Hi ' }, finish_reason: null }]
            })}\n\n`
          )
          res.write(
            `data: ${JSON.stringify({
              id: 'chatcmpl-1',
              choices: [
                {
                  index: 0,
                  delta: {
                    tool_calls: [
                      {
                        index: 0,
                        id: 'call_edge_1',
                        type: 'function',
                        function: { name: 'glob', arguments: '{"pattern":"*.ts"}' }
                      }
                    ]
                  },
                  finish_reason: null
                }
              ]
            })}\n\n`
          )
          // Deliberately omit trailing \n on final chunk to verify buffer flush + usage mapping
          res.end(
            `data: ${JSON.stringify({
              id: 'chatcmpl-1',
              choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
              usage: { prompt_tokens: 15, completion_tokens: 9 }
            })}`
          )
          return
        }
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify({
            id: 'chatcmpl-ok',
            model: body.model,
            choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'PrimaryOK' } }],
            usage: { prompt_tokens: 4, completion_tokens: 3 }
          })
        )
      })
      return
    }
    res.writeHead(404)
    res.end()
  })

  const backupServer = http.createServer((req, res) => {
    if (req.url === '/v1/chat/completions' && req.method === 'POST') {
      const chunks: Buffer[] = []
      req.on('data', (c: Buffer) => chunks.push(c))
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { model?: string }
        lastBackupModel = body.model
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify({
            id: 'chatcmpl-bak',
            model: body.model,
            choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'BackupOK' } }],
            usage: { prompt_tokens: 3, completion_tokens: 2 }
          })
        )
      })
      return
    }
    res.writeHead(404)
    res.end()
  })

  await new Promise<void>((resolve) => primaryServer.listen(0, '127.0.0.1', () => resolve()))
  await new Promise<void>((resolve) => backupServer.listen(0, '127.0.0.1', () => resolve()))
  const primaryAddr = primaryServer.address()
  const backupAddr = backupServer.address()
  assert.ok(primaryAddr && typeof primaryAddr !== 'string')
  assert.ok(backupAddr && typeof backupAddr !== 'string')
  const primaryUrl = `http://127.0.0.1:${primaryAddr.port}`
  const backupUrl = `http://127.0.0.1:${backupAddr.port}`

  let worker: Awaited<ReturnType<typeof mountWorker>> | undefined
  try {
    setWorkerDepsForTest({ fetchImpl: mockFetch, homeDir: home })
    const host = mockHost({
      results: {
        'workspace.readContext': null,
        'statusBar.update': { ok: true }
      }
    })
    worker = await mountWorker(main, { host })

    await worker.request('engines.upsert', {
      id: 'mlxlm',
      name: 'MLX-LM',
      kind: 'mlxlm',
      baseUrl: primaryUrl,
      apiSupport: 'openai',
      enabled: true
    })
    await worker.request('engines.upsert', {
      id: 'llamacpp',
      name: 'llama.cpp',
      kind: 'llamacpp',
      baseUrl: backupUrl,
      apiSupport: 'openai',
      enabled: true
    })
    await worker.request('engines.upsert', {
      id: 'anth-native',
      name: 'Anthropic Native',
      kind: 'custom',
      baseUrl: 'http://127.0.0.1:9999',
      apiSupport: 'anthropic',
      enabled: true
    })

    // 1. Reject Anthropic-only target in bridge.configure
    await assert.rejects(
      () => worker!.request('bridge.configure', { enabled: true, engineId: 'anth-native' }),
      /OpenAI/i
    )

    // 2. Enable bridge targeting mlxlm with backupEngine llamacpp + backupModelId
    await worker.request('fallback.set', {
      mode: 'backup-engine',
      backupEngineId: 'llamacpp',
      backupModelId: 'explicit-backup-model'
    })
    const started = await worker.request('bridge.configure', { enabled: true, engineId: 'mlxlm' })
    const bridgeUrl = started.bridge.url!
    const bridgeToken = getActiveBridgeAuthTokenForTest()!
    assert.ok(bridgeUrl)
    assert.ok(bridgeToken)
    const authHeaders = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${bridgeToken}`
    }

    // 3. Claude routed to DIFFERENT engine (ollama) must NOT get bridgeUrl
    await worker.request('routes.set', {
      harnessId: 'claude',
      scope: 'global',
      route: {
        mode: 'local',
        engineId: 'ollama',
        modelId: 'qwen3-coder:30b',
        contextLength: 65536
      }
    })
    const otherEngineLaunch = await worker.hooks.fire('agent.launch.before', {
      agent: 'claude',
      workspaceId: 'ws-1',
      workspaceKind: 'worktree',
      command: 'claude',
      env: {}
    })
    assert.equal(otherEngineLaunch.kind, 'continue')
    if (otherEngineLaunch.kind === 'continue') {
      assert.equal(otherEngineLaunch.event.env.ANTHROPIC_BASE_URL, 'http://127.0.0.1:11434')
    }

    // 4. Streaming SSE: usage tokens, single content_block_stop per index, and trailing un-newlined chunk flush
    const sseResp = await fetch(`${bridgeUrl}/v1/messages`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        model: 'mlx-qwen',
        max_tokens: 64,
        stream: true,
        messages: [{ role: 'user', content: 'Hi' }]
      })
    })
    assert.equal(sseResp.status, 200)
    const sseText = await sseResp.text()
    const stopIndex0Matches = sseText.match(/"type":"content_block_stop","index":0/g) ?? []
    const stopIndex1Matches = sseText.match(/"type":"content_block_stop","index":1/g) ?? []
    assert.equal(stopIndex0Matches.length, 1)
    assert.equal(stopIndex1Matches.length, 1)
    assert.ok(sseText.includes('"stop_reason":"tool_use"'))
    assert.ok(sseText.includes('"usage":{"input_tokens":15,"output_tokens":9}'))

    // 5. Failover applies backupModelId to backup target
    failPrimary = true
    const failoverResp = await fetch(`${bridgeUrl}/v1/messages`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        model: 'dead-primary-model',
        max_tokens: 64,
        messages: [{ role: 'user', content: 'Failover' }]
      })
    })
    assert.equal(failoverResp.status, 200)
    assert.equal(lastBackupModel, 'explicit-backup-model')

    // 6. syncActiveBridgeTargets updates secret on engines.setSecret & backup on fallback.set, and stops when engine is disabled or removed
    await worker.request('engines.setSecret', { engineId: 'mlxlm', apiKey: 'bridge-secret-1' })
    await fetch(`${bridgeUrl}/v1/messages`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        model: 'mlx-qwen',
        max_tokens: 16,
        messages: [{ role: 'user', content: 'Auth check' }]
      })
    })
    assert.equal(lastPrimaryAuth, 'Bearer bridge-secret-1')

    await worker.request('fallback.set', {
      mode: 'backup-engine',
      backupEngineId: 'llamacpp',
      backupModelId: 'updated-backup-model'
    })
    failPrimary = true
    await fetch(`${bridgeUrl}/v1/messages`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        model: 'dead-primary-model',
        max_tokens: 16,
        messages: [{ role: 'user', content: 'Updated failover' }]
      })
    })
    assert.equal(lastBackupModel, 'updated-backup-model')

    // Switching target engine to apiSupport: 'anthropic' stops the running bridge
    const afterAnthropicSwitch = await worker.request('engines.upsert', {
      id: 'mlxlm',
      name: 'MLX-LM',
      kind: 'mlxlm',
      baseUrl: primaryUrl,
      apiSupport: 'anthropic',
      enabled: true
    })
    assert.equal(afterAnthropicSwitch.bridge.running, false)

    assert.deepEqual(worker.refusals, [])
    await worker.deactivate()
    worker = undefined
  } finally {
    if (worker) await worker.deactivate().catch(() => {})
    await new Promise<void>((resolve) => primaryServer.close(() => resolve()))
    await new Promise<void>((resolve) => backupServer.close(() => resolve()))
  }
})

test('bridge enforces bearer auth (401), blocks cross-origin requests (403), caps body size (413), validates payloads, decodes split UTF-8, and isolates upstream keys', async () => {
  const home = await makeTempHome()
  let failPrimary = false
  let lastPrimaryAuth: string | undefined
  let lastPrimaryUserContent: unknown
  let backupHitCount = 0

  const primaryServer = http.createServer((req, res) => {
    if (req.url === '/v1/chat/completions' && req.method === 'POST') {
      lastPrimaryAuth = req.headers.authorization
      if (failPrimary) {
        failPrimary = false
        res.writeHead(503, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: { message: 'primary 503' } }))
        return
      }
      const chunks: Buffer[] = []
      req.on('data', (c: Buffer) => chunks.push(c))
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
          model?: string
          messages?: Array<{ role: string; content: unknown }>
        }
        lastPrimaryUserContent = body.messages?.find((m) => m.role === 'user')?.content
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify({
            id: 'chatcmpl-reg',
            model: body.model,
            choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'PrimaryOK' } }],
            usage: { prompt_tokens: 4, completion_tokens: 2 }
          })
        )
      })
      return
    }
    res.writeHead(404)
    res.end()
  })

  const backupServer = http.createServer((req, res) => {
    if (req.url === '/v1/chat/completions' && req.method === 'POST') {
      backupHitCount += 1
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(
        JSON.stringify({
          id: 'chatcmpl-bak',
          model: 'bak-m',
          choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'BackupOK' } }],
          usage: { prompt_tokens: 3, completion_tokens: 2 }
        })
      )
      return
    }
    res.writeHead(404)
    res.end()
  })

  await new Promise<void>((resolve) => primaryServer.listen(0, '127.0.0.1', () => resolve()))
  await new Promise<void>((resolve) => backupServer.listen(0, '127.0.0.1', () => resolve()))
  const primaryAddr = primaryServer.address()
  const backupAddr = backupServer.address()
  assert.ok(primaryAddr && typeof primaryAddr !== 'string')
  assert.ok(backupAddr && typeof backupAddr !== 'string')
  const primaryUrl = `http://127.0.0.1:${primaryAddr.port}`
  const backupUrl = `http://127.0.0.1:${backupAddr.port}`

  let worker: Awaited<ReturnType<typeof mountWorker>> | undefined
  try {
    setWorkerDepsForTest({ fetchImpl: mockFetch, homeDir: home })
    const host = mockHost({
      results: {
        'workspace.readContext': null,
        'statusBar.update': { ok: true }
      }
    })
    worker = await mountWorker(main, { host })

    await worker.request('engines.upsert', {
      id: 'mlxlm',
      name: 'MLX-LM',
      kind: 'mlxlm',
      baseUrl: primaryUrl,
      apiSupport: 'openai',
      enabled: true
    })
    await worker.request('engines.upsert', {
      id: 'llamacpp',
      name: 'llama.cpp',
      kind: 'llamacpp',
      baseUrl: backupUrl,
      apiSupport: 'openai',
      enabled: true
    })

    const started = await worker.request('bridge.configure', { enabled: true, engineId: 'mlxlm' })
    const bridgeUrl = started.bridge.url!
    const bridgeToken = getActiveBridgeAuthTokenForTest()!
    assert.ok(bridgeUrl)
    assert.ok(bridgeToken && bridgeToken.length === 64)

    // 0a. Unauthenticated and wrong-token requests are rejected with 401 before touching upstream
    for (const badHeaders of [
      { 'Content-Type': 'application/json' },
      { 'Content-Type': 'application/json', 'x-api-key': 'wrong-token' },
      { 'Content-Type': 'application/json', Authorization: 'Bearer wrong-token' }
    ] as Array<Record<string, string>>) {
      const unauthResp = await fetch(`${bridgeUrl}/v1/messages`, {
        method: 'POST',
        headers: badHeaders,
        body: JSON.stringify({ model: 'mlx-qwen', messages: [{ role: 'user', content: 'hi' }] })
      })
      assert.equal(unauthResp.status, 401)
      const unauthJson = (await unauthResp.json()) as { type: string; error: { type: string } }
      assert.equal(unauthJson.type, 'error')
      assert.equal(unauthJson.error.type, 'authentication_error')
    }

    // 0b. Cross-origin browser requests (even with valid token) are rejected with 403
    const corsResp = await fetch(`${bridgeUrl}/v1/messages`, {
      method: 'POST',
      headers: {
        'Content-Type': 'text/plain',
        Origin: 'https://evil.example',
        'x-api-key': bridgeToken
      },
      body: JSON.stringify({ model: 'mlx-qwen', messages: [{ role: 'user', content: 'hi' }] })
    })
    assert.equal(corsResp.status, 403)

    // 1. Malformed/non-object JSON & invalid messages return HTTP 400 invalid_request_error cleanly
    for (const badBody of ['null', '{"messages": 123}', '{"messages": [null]}']) {
      const badResp = await fetch(`${bridgeUrl}/v1/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-api-key': bridgeToken },
        body: badBody
      })
      assert.equal(badResp.status, 400)
      const badJson = (await badResp.json()) as {
        type: string
        error: { type: string; message: string }
      }
      assert.equal(badJson.type, 'error')
      assert.equal(badJson.error.type, 'invalid_request_error')
    }

    // 2. Multi-byte UTF-8 split mid-codepoint across separate body chunks decodes intact
    const utf8Text = 'Hello 🚀 中文 test'
    const encoded = new TextEncoder().encode(
      JSON.stringify({
        model: 'mlx-qwen',
        max_tokens: 32,
        messages: [{ role: 'user', content: utf8Text }]
      })
    )
    // Locate the 4-byte UTF-8 sequence for 🚀 (F0 9F 9A 80) and split right in the middle
    let rocketIdx = -1
    for (let i = 0; i <= encoded.length - 4; i++) {
      if (
        encoded[i] === 0xf0 &&
        encoded[i + 1] === 0x9f &&
        encoded[i + 2] === 0x9a &&
        encoded[i + 3] === 0x80
      ) {
        rocketIdx = i
        break
      }
    }
    assert.ok(rocketIdx > 0)
    const part1 = encoded.slice(0, rocketIdx + 2)
    const part2 = encoded.slice(rocketIdx + 2)
    const splitStream = new ReadableStream<Uint8Array>({
      async start(controller) {
        controller.enqueue(part1)
        await new Promise((r) => setTimeout(r, 15))
        controller.enqueue(part2)
        controller.close()
      }
    })
    const utf8Resp = await fetch(`${bridgeUrl}/v1/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': bridgeToken },
      body: splitStream,
      duplex: 'half'
    } as RequestInit)
    assert.equal(utf8Resp.status, 200)
    assert.equal(lastPrimaryUserContent, utf8Text)
    // Internal bridge bearer token must never be forwarded to upstream when engine has no configured key
    assert.equal(lastPrimaryAuth, undefined)

    // 3. Configured upstream secret is attached by bridge; Claude Code receives bridgeToken (never raw upstream secret)
    await worker.request('engines.setSecret', {
      engineId: 'mlxlm',
      apiKey: 'engine-configured-key'
    })
    const engineKeyResp = await fetch(`${bridgeUrl}/v1/messages`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${bridgeToken}`
      },
      body: JSON.stringify({
        model: 'mlx-qwen',
        max_tokens: 16,
        messages: [{ role: 'user', content: 'engine auth precedence' }]
      })
    })
    assert.equal(engineKeyResp.status, 200)
    assert.equal(lastPrimaryAuth, 'Bearer engine-configured-key')

    await worker.request('routes.set', {
      harnessId: 'claude',
      scope: 'global',
      route: {
        mode: 'local',
        engineId: 'mlxlm',
        modelId: 'mlx-qwen',
        contextLength: 65536
      }
    })
    const claudeLaunch = await worker.hooks.fire('agent.launch.before', {
      agent: 'claude',
      workspaceId: 'ws-1',
      workspaceKind: 'worktree',
      command: 'claude',
      env: {}
    })
    assert.equal(claudeLaunch.kind, 'continue')
    if (claudeLaunch.kind === 'continue') {
      assert.equal(claudeLaunch.event.env.ANTHROPIC_BASE_URL, bridgeUrl)
      assert.equal(claudeLaunch.event.env.ANTHROPIC_AUTH_TOKEN, bridgeToken)
      assert.equal(claudeLaunch.event.env.ANTHROPIC_API_KEY, bridgeToken)
      assert.notEqual(claudeLaunch.event.env.ANTHROPIC_AUTH_TOKEN, 'engine-configured-key')
    }

    // 4. Failover mode guard: backup-engine fails over on 503, switching to strict disables failover (returns 502)
    await worker.request('fallback.set', {
      mode: 'backup-engine',
      backupEngineId: 'llamacpp',
      backupModelId: 'bak-m'
    })
    failPrimary = true
    const failoverOk = await fetch(`${bridgeUrl}/v1/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': bridgeToken },
      body: JSON.stringify({
        model: 'mlx-qwen',
        max_tokens: 16,
        messages: [{ role: 'user', content: 'failover enabled' }]
      })
    })
    assert.equal(failoverOk.status, 200)
    assert.equal(backupHitCount, 1)

    await worker.request('fallback.set', { mode: 'strict' })
    failPrimary = true
    const strictFail = await fetch(`${bridgeUrl}/v1/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': bridgeToken },
      body: JSON.stringify({
        model: 'mlx-qwen',
        max_tokens: 16,
        messages: [{ role: 'user', content: 'strict mode no failover' }]
      })
    })
    assert.equal(strictFail.status, 502)
    assert.equal(backupHitCount, 1)

    // 5. Request body exceeding maxBodyBytes returns 413 request_too_large (both Content-Length and chunked stream)
    const cappedBridge = new AnthropicOpenAiBridge({ maxBodyBytes: 256 })
    try {
      const cappedStatus = await cappedBridge.start([
        {
          engine: {
            id: 'mlxlm',
            name: 'MLX-LM',
            kind: 'mlxlm',
            baseUrl: primaryUrl,
            apiSupport: 'openai',
            enabled: true
          }
        }
      ])
      const cappedToken = cappedBridge.getAuthToken()!
      const hugePayload = JSON.stringify({
        model: 'mlx-qwen',
        messages: [{ role: 'user', content: 'x'.repeat(512) }]
      })
      const tooLargeResp = await fetch(`${cappedStatus.url}/v1/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-api-key': cappedToken },
        body: hugePayload
      })
      assert.equal(tooLargeResp.status, 413)
      const tooLargeJson = (await tooLargeResp.json()) as {
        type: string
        error: { type: string }
      }
      assert.equal(tooLargeJson.type, 'error')
      assert.equal(tooLargeJson.error.type, 'request_too_large')

      // Chunked stream (no Content-Length) exceeding maxBodyBytes also returns 413
      const chunkBytes = new TextEncoder().encode(hugePayload)
      const chunkedStream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(chunkBytes.slice(0, 150))
          controller.enqueue(chunkBytes.slice(150))
          controller.close()
        }
      })
      const chunkedTooLarge = await fetch(`${cappedStatus.url}/v1/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-api-key': cappedToken },
        body: chunkedStream,
        duplex: 'half'
      } as RequestInit)
      assert.equal(chunkedTooLarge.status, 413)
    } finally {
      await cappedBridge.stop()
    }

    assert.deepEqual(worker.refusals, [])
    await worker.deactivate()
    worker = undefined
  } finally {
    if (worker) await worker.deactivate().catch(() => {})
    await new Promise<void>((resolve) => primaryServer.close(() => resolve()))
    await new Promise<void>((resolve) => backupServer.close(() => resolve()))
  }
})

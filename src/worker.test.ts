// Worker tests: engine probing, agent.launch.before routing (global + per-workspace),
// and safe hidden config-file sync + backup/restore in a temporary home directory.
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, assert, mockHost, mountWorker, test } from 'orca/testing'
import type { FetchLike } from './engines'
import * as main from './worker'
import { setWorkerDepsForTest } from './worker'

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

  // Launching Pi with a different model preserves the rest of the previously published Bot catalog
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
  const piAfterLaunch = JSON.parse(
    await fs.readFile(path.join(home, '.pi', 'agent', 'models.json'), 'utf8')
  ) as { providers?: Record<string, { models?: Array<{ id: string }> }> }
  const piModelIds = (piAfterLaunch.providers?.['local-omlx']?.models ?? []).map((m) => m.id)
  assert.ok(piModelIds.includes('mlx-community/Qwen3-Coder-30B'))
  assert.ok(piModelIds.includes('second-omlx-model'))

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

test('detects missing harnesses, installs per Repo/Worktree/Global scope, prepends PATH on launch, and uninstalls cleanly', async () => {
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
      // Simulate python venv pip install creating executable <venv>/bin/freehand
      if (args[0] === 'install' && args[1] === 'freehand-ai') {
        const binDir = path.dirname(file)
        await fs.mkdir(binDir, { recursive: true })
        const binPath = path.join(binDir, 'freehand')
        await fs.writeFile(binPath, '#!/bin/sh\n', 'utf8')
        await fs.chmod(binPath, 0o755)
      }
      // Simulate uv pip install --python <venv>/bin/python freehand-ai
      const pyIdx = args.indexOf('--python')
      if (pyIdx >= 0 && args[pyIdx + 1] && args.includes('freehand-ai')) {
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

  // 1. Install Pi at repo scope -> runs npm install --prefix <scopedDir> @mariozechner/pi-coding-agent
  const piInstall = await worker.request('harnesses.install', {
    harnessId: 'pi',
    scope: 'repo',
    repoId: 'repo-alpha'
  })
  assert.equal(piInstall.ok, true)
  assert.equal(piInstall.scope, 'repo')
  assert.equal(piInstall.status.repoInstalled, true)
  assert.equal(piInstall.status.resolvedScope, 'repo')
  assert.ok(piInstall.command.includes('--prefix'))
  assert.ok(piInstall.command.includes('@mariozechner/pi-coding-agent'))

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

  // 3. Install Freehand at worktree scope -> isolated venv under workspaces/wt-alpha-1/freehand/.venv
  const fhInstall = await worker.request('harnesses.install', {
    harnessId: 'freehand',
    scope: 'workspace',
    workspaceId: 'wt-alpha-1'
  })
  assert.equal(fhInstall.ok, true)
  assert.equal(fhInstall.scope, 'workspace')
  assert.equal(fhInstall.status.workspaceInstalled, true)
  assert.equal(fhInstall.status.resolvedScope, 'workspace')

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

  // 4. Uninstall repo-scoped Pi cleanly removes the scoped dir
  const piRemove = await worker.request('harnesses.uninstall', {
    harnessId: 'pi',
    scope: 'repo',
    repoId: 'repo-alpha'
  })
  assert.equal(piRemove.ok, true)
  assert.equal(piRemove.status.repoInstalled, false)

  // 5. Global uninstall invokes npm uninstall -g for npm harnesses and uv/pip uninstall for Python harnesses
  const piGlobalRemove = await worker.request('harnesses.uninstall', {
    harnessId: 'pi',
    scope: 'global'
  })
  assert.equal(piGlobalRemove.ok, true)
  assert.equal(piGlobalRemove.scope, 'global')
  assert.equal(piGlobalRemove.command, 'npm uninstall -g @mariozechner/pi-coding-agent')

  const fhGlobalRemove = await worker.request('harnesses.uninstall', {
    harnessId: 'freehand',
    scope: 'global'
  })
  assert.equal(fhGlobalRemove.ok, true)
  assert.equal(fhGlobalRemove.scope, 'global')
  assert.ok(
    fhGlobalRemove.command.includes('uninstall') && fhGlobalRemove.command.includes('freehand-ai')
  )
  assert.ok(ranCommands.length >= 4)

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

test('ignores directories and non-executable files in PATH, uses pipefail for script installs, and unlinks all user-home aliases on uninstall', async () => {
  const home = await makeTempHome()
  const localBin = path.join(home, '.local', 'bin')
  await fs.mkdir(localBin, { recursive: true })
  // Create a directory named `claude` and a non-executable file named `codex` — neither should count as installed
  await fs.mkdir(path.join(localBin, 'claude'), { recursive: true })
  await fs.writeFile(path.join(localBin, 'codex'), 'not executable', 'utf8')
  await fs.chmod(path.join(localBin, 'codex'), 0o644)

  // Create BOTH executable cursor aliases inside ~/.local/bin
  const cursorAgentPath = path.join(localBin, 'cursor-agent')
  const agentPath = path.join(localBin, 'agent')
  await fs.writeFile(cursorAgentPath, '#!/bin/sh\n', 'utf8')
  await fs.chmod(cursorAgentPath, 0o755)
  await fs.writeFile(agentPath, '#!/bin/sh\n', 'utf8')
  await fs.chmod(agentPath, 0o755)

  const ranScriptCmds: string[] = []
  setWorkerDepsForTest({
    fetchImpl: mockFetch,
    homeDir: home,
    pathEnv: localBin,
    runCommandImpl: async (file, args) => {
      if (file === '/bin/bash' && args[0] === '-c') {
        ranScriptCmds.push(args[1] ?? '')
      }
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

  // Script install uses set -o pipefail so curl failures never succeed silently
  await worker.request('harnesses.install', { harnessId: 'goose', scope: 'global' })
  assert.ok(ranScriptCmds[0]?.startsWith('set -o pipefail; curl -fsSL'))

  // Global uninstall of cursor removes BOTH cursor-agent and agent in ~/.local/bin
  const unRes = await worker.request('harnesses.uninstall', { harnessId: 'cursor', scope: 'global' })
  assert.equal(unRes.status.installed, false)
  assert.equal(unRes.status.globalInstalled, false)

  await fs.rm(localBin, { recursive: true, force: true }).catch(() => {})
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

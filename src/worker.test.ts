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

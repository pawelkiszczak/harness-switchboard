// Typed panel <-> worker RPC protocol. Shared by src/panel.tsx and src/worker.ts.
import type {
  ConfigFileStatus,
  EngineApiSupport,
  EngineKind,
  EngineStatus,
  FallbackPolicy,
  HarnessInstallStatus,
  HarnessRoute,
  PluginSnapshot,
  RouteScope
} from './types'

export interface SetRouteInput {
  harnessId: string
  scope: RouteScope
  repoId?: string
  workspaceId?: string
  route: HarnessRoute | null
}

export interface InstallHarnessInput {
  harnessId: string
  scope: RouteScope
  repoId?: string
  workspaceId?: string
}

export interface InstallHarnessResult {
  ok: boolean
  harnessId: string
  scope: RouteScope
  command: string
  message: string
  status: HarnessInstallStatus
  snapshot: PluginSnapshot
}

export interface UpsertEngineInput {
  id?: string
  name: string
  kind: EngineKind
  baseUrl: string
  apiSupport: EngineApiSupport
  apiKey?: string
  enabled?: boolean
}

export interface SyncResult {
  ok: boolean
  harnessId: string
  path: string
  action: 'synced' | 'restored' | 'cleared'
  message: string
  configFile: ConfigFileStatus
}

declare module 'orca' {
  interface PluginRequests {
    /** Return current engines, models, harness routes, and config file status. */
    'state.get': { input?: { probe?: boolean }; output: PluginSnapshot }
    /** Probe all enabled local inference servers now and return fresh snapshot. */
    'engines.probe': { output: PluginSnapshot }
    /** Discover models for a single provider (resolving local config credentials when available). */
    'engines.discover': { input: { engineId: string }; output: { status: EngineStatus; snapshot: PluginSnapshot } }
    /** Add or update an inference engine (built-in port/URL edit or custom endpoint). */
    'engines.upsert': { input: UpsertEngineInput; output: PluginSnapshot }
    /** Delete a custom inference engine or reset a built-in engine to defaults. */
    'engines.remove': { input: { id: string }; output: PluginSnapshot }
    /** Save or clear a harness route globally, for a repository, or for the focused workspace. */
    'routes.set': { input: SetRouteInput; output: PluginSnapshot }
    /** Clear all local routes back to Cloud / Default for the chosen scope. */
    'routes.resetAll': {
      input?: { scope?: RouteScope; repoId?: string; workspaceId?: string }
      output: PluginSnapshot
    }
    /** Update offline engine fallback behavior for agent.launch.before. */
    'fallback.set': { input: Partial<FallbackPolicy>; output: PluginSnapshot }
    /** Toggle favourite state for a harness, engine, or model (`${engineId}::${modelId}`). */
    'favorites.toggle': { input: { kind: 'harness' | 'engine' | 'model'; id: string }; output: PluginSnapshot }
    /** Hide or unhide an unused harness, engine, or model from active lists and dropdown menus. */
    'hidden.toggle': { input: { kind: 'harness' | 'engine' | 'model'; id: string }; output: PluginSnapshot }
    /** Write the harness's active local route to its hidden config file (creating a backup first). */
    'config.sync': {
      input: { harnessId: string; workspaceId?: string; repoId?: string }
      output: { result: SyncResult; snapshot: PluginSnapshot }
    }
    /** Restore a harness's hidden config file from its backup (or remove managed keys). */
    'config.restore': { input: { harnessId: string }; output: { result: SyncResult; snapshot: PluginSnapshot } }
    /** Sync all harnesses that currently have an active local route. */
    'config.syncAll': { output: { count: number; errors: string[]; snapshot: PluginSnapshot } }
    /** Restore backups for all harnesses that have one. */
    'config.restoreAll': { output: { count: number; errors: string[]; snapshot: PluginSnapshot } }
    /** Publish all discovered local engines & models into Bot/Native Chat provider registries without changing default cloud models. */
    'bots.publishCatalog': {
      input?: { harnessIds?: string[] }
      output: { harnesses: string[]; modelCount: number; errors: string[]; snapshot: PluginSnapshot }
    }
    /** Install a missing coding agent harness globally, for a repository, or for a worktree. */
    'harnesses.install': { input: InstallHarnessInput; output: InstallHarnessResult }
    /** Uninstall a coding agent harness globally, from a repository, or from a worktree. */
    'harnesses.uninstall': { input: InstallHarnessInput; output: InstallHarnessResult }
  }

  interface PluginPanelEvents {
    /** Pushed to open panels whenever state changes. */
    'state.changed': PluginSnapshot
  }
}

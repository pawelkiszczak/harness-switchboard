![Harness Switchboard](assets/cover.jpg)

# Harness Switchboard

**Route any local inference engine into any coding agent harness — directly from Orca's right sidebar.**

Stop hand-editing hidden JSON and TOML files (`~/.claude/settings.json`, `~/.codex/config.toml`, `~/.config/opencode/opencode.json`, `~/.pi/agent/models.json`, `~/.omp/agent/models.json`, etc.) every time you switch between local models and cloud providers.

---

## Screenshots

| Harnesses (Global & Per-Workspace Routing) | Engines & Live Model Discovery |
| :---: | :---: |
| ![Harnesses tab](assets/screenshots/harnesses.png) | ![Engines tab](assets/screenshots/engines.png) |
| Pick **Engine → Model → Context** per harness with official logos, favourites (`☆`), and collapsed unused harnesses. | Auto-probed **oMLX** (`Auto-auth`), official model family icons, context limits, `☆` favourite & `−` hide-from-menu controls. |

| Hidden Config File Sync & Backups | Built-in Features & Guide (`ⓘ`) |
| :---: | :---: |
| ![Configs tab](assets/screenshots/configs.png) | ![Overview page](assets/screenshots/overview.png) |
| Optional one-click sync to hidden JSON/TOML files with automatic `.switchboard.bak` backups and **Restore All**. | Press `ⓘ` in the header anytime for a built-in overview of features, ports, and commands right inside Orca. |

---

## Use Cases

### 1. Run Cloud & Local Agents Side-by-Side Across Repos & Worktrees
Keep **Claude Code** on Anthropic Cloud globally, pin an entire private repository to **oMLX** so every new Git worktree inherits it automatically (**This repo**), and override a single experiment worktree to **Ollama** (**This worktree**) — zero global config mutations. Harness Switchboard resolves routes in 3 tiers (`Worktree → Repo → Global`) via Orca's `agent.launch.before` hook.

### 2. Connect Local Models to Orca Bots & Native Chat
Orca Bots and Native Chat read harness provider files rather than terminal launch hooks. Click **Publish Models to Bots & Chat** in the **Configs** tab (or run `Harness Switchboard: Publish Local Models to Orca Bots & Native Chat` from the Command Palette) to export *all* discovered local engines and models into **Pi**, **OMP**, **OpenCode / OpenCode 2**, **Codex**, and **Hermes** without overwriting your default cloud model — so every local model shows up natively inside each Bot's and Native Chat's model picker.

### 3. Stay Unblocked With Health-Aware Offline Fallback
If your local oMLX or Ollama server is stopped when you launch an agent, enable **Offline Fallback** in the **Harnesses** tab (or plugin settings) to run a fast pre-flight reachability check (`450ms` default) and automatically fall back to **Cloud / Default** or a **Backup Engine** with a desktop notification.

### 4. Zero-Friction Apple Silicon Coding with oMLX
If you run [oMLX](https://github.com/jundot/omlx) with API-key authentication on `localhost:8000`, Harness Switchboard automatically fingerprints oMLX via `/health` (preventing `:8000` collisions with vLLM), reads your local key from `~/.omlx/settings.json` without storing secrets, discovers all available models with their exact context windows (`16K`–`1M`), and injects the credentials automatically when launching Claude Code, Codex, OpenCode, Pi, or OMP.

### 5. Keep Hidden Config Files Safe — Sync Only When Needed
Inside Orca, routing is **non-destructive by default** (env vars, CLI flags, and isolated `OPENCODE_CONFIG` overlays). When you also want the same local model in external terminals, Claude Bots, or IDE extensions like **Cline**, click **Sync File** (or **Sync All Active**). Harness Switchboard backs up your original file to `<file>.switchboard.bak` before the first write and lets you **Restore** in one click.

### 6. Keep Your Go-To Harnesses, Engines & Models at the Top
Pin your daily drivers with `☆` — e.g. **Claude Code + Codex CLI**, **oMLX**, and **`Qwen3.6-35B-A3B`** — so they stay pinned at the top of every list and dropdown menu across restarts.

### 7. Hide Utility Models (Embeddings, ASR, OCR) From Coding Menus
Local servers often host embedding, transcription, diarization, or docling models alongside coding LLMs. Click `−` on any non-coding model in the **Engines** tab to hide it from your **Model** dropdowns (recoverable anytime from the collapsed **Hidden models** drawer). Unused harnesses and offline engines also collapse automatically so the sidebar stays focused on what's actually running.

### 8. Connect a Remote GPU Box, Magnitude, `llama-swap`, or LiteLLM
Open **Engines → Add Custom Endpoint** to add any local or LAN OpenAI-/Anthropic-compatible server (e.g. a Mac Studio running vLLM-MLX, Magnitude on `:10100`, or `llama-swap`), probe its models with one click, and assign it to any harness.

---

## Highlights

| Feature | What it does |
| --- | --- |
| **3-Tier Launch Routing** | Intercepts terminal agent launches via Orca's `agent.launch.before` hook with `Worktree → Repo → Global` precedence — pin a repo once and every new worktree inherits it. |
| **Saved Presets & Launch Knobs** | Save and switch named multi-harness route profiles (bound to Command Palette slots `#1`–`#3`), and pass per-route reasoning effort (`low`/`medium`/`high`/`max`), extra CLI flags, and extra env vars. |
| **Engine Lifecycle, VRAM & Smoke-Tests** | View live VRAM usage, load or unload models directly on **Ollama**, **LM Studio**, and **oMLX**, and run a 1-token completion smoke-test to verify auth, latency, and OpenAI/Anthropic compatibility. |
| **Encrypted OS Keyring Secrets** | Stores LAN/remote engine API keys exclusively in Orca's OS keyring (`secrets:own` / `orca.secrets`) — never persisted in plain plugin storage and never echoed back to the UI. |
| **Opt-In Localhost Anthropic ↔ OpenAI Bridge** | Optional zero-dependency `127.0.0.1` loopback proxy (off by default) that translates Anthropic `/v1/messages` (including SSE streaming and `tool_use`/`tool_result`) to OpenAI `/v1/chat/completions` so Claude Code runs on OpenAI-only servers like **MLX-LM** or **vLLM**. |
| **Orca Bots & Native Chat Catalog** | Non-destructively exports all discovered local models into **Pi**, **OMP**, **OpenCode / OpenCode 2**, **Codex**, and **Hermes** without altering cloud defaults. |
| **Health-Aware Offline Fallback** | Optional bounded pre-flight check in `agent.launch.before` that falls back to **Cloud / Default** or a **Backup Engine** with a desktop notification when a local server is down. |
| **Pinned Scoped Harness Installer** | Detects missing CLIs across all 18 harnesses. Shows copyable official commands for global or script-only harnesses (never executes `curl \| bash` or global installs), and offers explicitly confirmed, version-pinned installs isolated under `~/.orca-switchboard/tools/` for **This repo** and **This worktree** with clean uninstall. |
| **Opt-In Safe Config File Sync** | Hidden agent config files are never written implicitly during launch unless you enable `autoSyncConfigFiles`. One-click **Sync File** writes local routes with automatic `.switchboard.bak` backups and one-click **Restore**. |
| **Smart Local Discovery & Clean UI** | Auto-probes localhost engines, fingerprints `:8000` (`oMLX` vs `vLLM`), reads `~/.omlx/settings.json` locally without storing secrets, supports `☆` favourites, `−` hide controls, official brand logos, and an in-panel guide (`ⓘ`). |

---

## Supported Local Inference Engines

| Engine | Default Endpoint | API Compatibility | Smart Discovery |
| --- | --- | --- | --- |
| **oMLX** | `http://127.0.0.1:8000` | OpenAI + Anthropic (`/v1/messages`) | Auto-reads `~/.omlx/settings.json` auth, `/health` fingerprinting, disk model fallback |
| **Ollama** | `http://127.0.0.1:11434` | OpenAI + Anthropic | `/api/tags` + `/api/ps` loaded-model detection |
| **LM Studio** | `http://127.0.0.1:1234` | OpenAI + Anthropic | `/api/v0/models` loaded state + context limits |
| **llama.cpp (`llama-server`)** | `http://127.0.0.1:8080` | OpenAI + Anthropic | `/v1/models` + `/props` fingerprinting |
| **vLLM / vLLM-MLX** | `http://127.0.0.1:8000` | OpenAI + Anthropic | `owned_by` + `/version` fingerprinting (no `:8000` collision with oMLX) |
| **MLX-LM** | `http://127.0.0.1:8081` | OpenAI (`/v1`) | `/v1/models` discovery |
| **Custom Endpoints** | Any local or LAN URL | OpenAI, Anthropic, or Both | Magnitude (`:10100`), `llama-swap`, LiteLLM, or remote GPU boxes |

---

## Supported Coding Agent Harnesses

Works with **18 Orca-supported CLI & Bot harnesses** — automatically floating installed/detected harnesses to the top and tucking unused ones into a collapsed drawer:

- **Core**: **Claude Code** (`~/.claude/settings.json`), **Codex CLI** (`~/.codex/config.toml`), **OpenCode** & **OpenCode 2** (`~/.config/opencode/opencode.json` + isolated `OPENCODE_CONFIG` overlay), **Gemini CLI** (`~/.gemini/settings.json`), **Pi** (`~/.pi/agent/models.json`), **oh-my-pi / OMP** (`~/.omp/agent/models.json`), **Cline** (`~/.cline/data/globalState.json`), **Freehand** ([`microsoft/FreeHand`](https://github.com/microsoft/FreeHand), `~/.freehand/config.json`)
- **Extended**: **Aider**, **Goose**, **Qwen Code**, **Cursor CLI**, **Amp**, **Factory Droid**, **Kilo Code**, **Kimi CLI**, **Hermes**

---

## Commands & Settings

### Command Palette
- `Harness Switchboard: Refresh Inference Engines` — Re-probe all enabled local servers
- `Harness Switchboard: Publish Local Models to Orca Bots & Native Chat` — Export all discovered local models into Bot/Chat harness registries without changing cloud defaults
- `Harness Switchboard: Sync Active Harnesses to Config Files` — Write active global local routes to disk (with `.switchboard.bak` backups)
- `Harness Switchboard: Switch All Harnesses to Cloud / Default` — Clear all global local overrides
- `Harness Switchboard: Apply Saved Preset 1` / `2` / `3` — One-click apply for your first three saved presets

### Plugin Settings (`Settings → Plugins → Harness Switchboard`)
- **Engine Probe Timeout (ms)** — Timeout per localhost server probe (default `1500ms`)
- **Default Context Window** — Default context limit for new local routes (default `65536`)
- **Auto-sync hidden config files on change** — Automatically mirror global route edits (and Pi/OMP launches) to hidden config files (default `false` — strictly opt-in)
- **Offline Engine Fallback** — `strict` (default), `cloud`, or `backup-engine` pre-flight fallback in `agent.launch.before`
- **Offline Pre-flight Check Timeout (ms)** — Fast reachability timeout before agent launch (default `450ms`)
- **Backup Fallback Engine ID / Model ID** — Secondary engine & optional model when using `backup-engine` fallback

---

## Security & Permissions

- **`secrets:own` (OS Keyring)**: Engine API keys are stored encrypted via `orca.secrets`, automatically migrating any legacy plaintext keys from `v0.1`/`v0.2` and stripping them from `orca.storage` and panel snapshots.
- **No remote shell scripts or global installs**: The plugin never runs `curl | bash`, `npm install -g`, or `pip install --user`. Scoped installs require explicit two-step confirmation with a pinned package version and write only inside `~/.orca-switchboard/tools/{repos,workspaces}/`.
- **Loopback-only authenticated opt-in bridge**: The Anthropic ↔ OpenAI compatibility bridge is disabled by default, binds strictly to `127.0.0.1` on an ephemeral port, generates a per-start random bearer token verified with `crypto.timingSafeEqual` (injected into Claude Code without exposing raw upstream secrets), rejects cross-origin requests, caps incoming request body size (`413` above 10 MiB), and stops automatically when disabled or when the plugin unloads.
- **Opt-in config file sync**: `agent.launch.before` never modifies `~/.claude/settings.json`, `~/.pi/agent/models.json`, `~/.omp/agent/models.json`, or other hidden agent files unless `autoSyncConfigFiles` is explicitly enabled or you click **Sync File** / **Publish to Bots & Chat**.

---

## Install & Development

### Install in Orca
```bash
orca plugin install https://github.com/pawelkiszczak/harness-switchboard.git
orca plugin open pawelkiszczak.harness-switchboard --panel harness-switchboard
```

### Local Development
```bash
orca plugin dev load /path/to/harness-switchboard
orca plugin test . --json
orca plugin check . --json
orca plugin validate . --json
```

---

## Credits & License

- Licensed under the [Apache License 2.0](LICENSE).
- Brand icons in `assets/icons/` are from [`@lobehub/icons`](https://github.com/lobehub/lobe-icons) (MIT License).

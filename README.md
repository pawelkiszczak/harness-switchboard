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
| **Orca Bots & Native Chat Catalog** | Non-destructively exports all discovered local models into **Pi**, **OMP**, **OpenCode / OpenCode 2**, **Codex**, and **Hermes** without altering cloud defaults. |
| **Health-Aware Offline Fallback** | Optional bounded pre-flight check in `agent.launch.before` that falls back to **Cloud / Default** or a **Backup Engine** with a desktop notification when a local server is down. |
| **Scoped Harness Installer** | Detects missing CLIs across all 18 harnesses and installs them at the active scope (**Global**, **This repo**, or **This worktree**). Isolated repo/worktree installs live under `~/.orca-switchboard/tools/` and are prepended to `PATH` automatically on launch without dirtying Git. |
| **Safe Config File Sync** | One-click **Sync File** writes local routes into each harness's hidden config file for external terminals or IDE extensions (like Cline) — automatically saving a `.switchboard.bak` backup with one-click **Restore**. |
| **Smart Local Discovery** | Auto-probes localhost engines, fingerprints shared ports (distinguishing **oMLX** from **vLLM / vLLM-MLX** on `:8000`), and reads `~/.omlx/settings.json` locally so auth-protected oMLX servers work out of the box. |
| **Per-Provider Model Discovery** | Click **Discover** on any engine to fetch live models, context windows (`16K` to `1M`), and loaded status — with disk-directory fallback when oMLX is stopped. |
| **Favourites & Decluttered Menus** | Pin **harnesses, engines, and models** (`☆`) to the top of every list and dropdown, and collapse or hide unused items (`−`). |
| **Official Brand Icons** | Theme-aware light & dark official brand logos across harnesses, inference engines, and model families. |
| **In-Panel Guide (`ⓘ`)** | Click the `ⓘ` icon in the top-right header anytime to view the built-in features overview and port reference right inside Orca. |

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

### Plugin Settings (`Settings → Plugins → Harness Switchboard`)
- **Engine Probe Timeout (ms)** — Timeout per localhost server probe (default `1500ms`)
- **Default Context Window** — Default context limit for new local routes (default `65536`)
- **Auto-sync hidden config files on change** — Automatically mirror global route edits to hidden config files (default `false`)
- **Offline Engine Fallback** — `strict` (default), `cloud`, or `backup-engine` pre-flight fallback in `agent.launch.before`
- **Offline Pre-flight Check Timeout (ms)** — Fast reachability timeout before agent launch (default `450ms`)
- **Backup Fallback Engine ID / Model ID** — Secondary engine & optional model when using `backup-engine` fallback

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

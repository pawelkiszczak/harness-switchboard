// Worker-side agent.launch.before adapter: translates a HarnessRoute + EngineConfig into
// non-destructive env vars, CLI flags, and optional isolated overlay config files.
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import {
  anthropicBaseUrl,
  findHarnessDefinition,
  openAiBaseUrl,
  type EngineConfig,
  type HarnessRoute
} from './types'

export interface LaunchPatch {
  command: string
  env: Record<string, string>
}

function shellQuote(value: string): string {
  if (/^[A-Za-z0-9_./:@+-]+$/.test(value)) return value
  return `'${value.replace(/'/g, "'\\''")}'`
}

function hasFlag(command: string, flagPattern: RegExp): boolean {
  return flagPattern.test(command)
}

function appendArgs(command: string, args: string[]): string {
  if (args.length === 0) return command
  return `${command.trim()} ${args.join(' ')}`
}

/** Tokenize user-provided extra CLI flags respecting single and double quotes (no shell eval). */
export function tokenizeExtraArgs(raw: string): string[] {
  const tokens: string[] = []
  let current = ''
  let quote: "'" | '"' | null = null
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]
    if (quote) {
      if (ch === quote) {
        quote = null
      } else if (ch === '\\' && quote === '"' && i + 1 < raw.length) {
        current += raw[++i]
      } else {
        current += ch
      }
    } else if (ch === "'" || ch === '"') {
      quote = ch
    } else if (/\s/.test(ch)) {
      if (current) {
        tokens.push(current)
        current = ''
      }
    } else {
      current += ch
    }
  }
  if (current) tokens.push(current)
  return tokens
}

async function writeOpenCodeOverlay(
  engine: EngineConfig,
  route: HarnessRoute,
  overlayDir: string
): Promise<string> {
  await fs.mkdir(overlayDir, { recursive: true })
  const safeId = engine.id.replace(/[^a-zA-Z0-9_-]/g, '_')
  const filePath = path.join(overlayDir, `opencode-${safeId}.json`)
  const providerId = `local-${safeId}`

  const overlay = {
    $schema: 'https://opencode.ai/config.json',
    provider: {
      [providerId]: {
        npm: '@ai-sdk/openai-compatible',
        name: `${engine.name} (Local)`,
        options: {
          baseURL: openAiBaseUrl(engine.baseUrl),
          apiKey: '{env:OPENAI_API_KEY}'
        },
        models: {
          [route.modelId]: {
            name: route.modelId,
            limit: {
              context: route.contextLength,
              output: Math.min(16384, Math.floor(route.contextLength / 2))
            }
          }
        }
      }
    },
    model: `${providerId}/${route.modelId}`
  }

  await fs.writeFile(filePath, `${JSON.stringify(overlay, null, 2)}\n`, {
    encoding: 'utf8',
    mode: 0o600
  })
  await fs.chmod(filePath, 0o600)
  return filePath
}

export async function applyLaunchRoute(
  agentId: string,
  command: string,
  env: Record<string, string>,
  engine: EngineConfig,
  route: HarnessRoute,
  options?: { overlayDir?: string }
): Promise<LaunchPatch> {
  const def = findHarnessDefinition(agentId)
  const canonicalId = def ? def.id : agentId.trim().toLowerCase()
  const nextEnv: Record<string, string> = { ...env }
  let nextCommand = command
  const v1Url = openAiBaseUrl(engine.baseUrl)
  const anthUrl = anthropicBaseUrl(engine.baseUrl)
  const token = engine.apiKey || engine.kind || 'local'
  const ctxStr = String(route.contextLength)

  switch (canonicalId) {
    case 'claude': {
      nextEnv.ANTHROPIC_BASE_URL = anthUrl
      nextEnv.ANTHROPIC_AUTH_TOKEN = token
      nextEnv.ANTHROPIC_API_KEY = token
      nextEnv.ANTHROPIC_MODEL = route.modelId
      nextEnv.ANTHROPIC_DEFAULT_SONNET_MODEL = route.modelId
      nextEnv.ANTHROPIC_DEFAULT_OPUS_MODEL = route.modelId
      nextEnv.ANTHROPIC_DEFAULT_HAIKU_MODEL = route.modelId
      nextEnv.CLAUDE_CODE_MAX_CONTEXT_TOKENS = ctxStr
      nextEnv.CLAUDE_CODE_ATTRIBUTION_HEADER = '0'
      if (route.reasoningEffort) {
        nextEnv.CLAUDE_CODE_EFFORT_LEVEL = route.reasoningEffort
      }
      if (!hasFlag(nextCommand, /(?:^|\s)(?:--model|-m)(?:\s|=)/)) {
        nextCommand = appendArgs(nextCommand, ['--model', shellQuote(route.modelId)])
      }
      break
    }

    case 'codex': {
      nextEnv.OPENAI_BASE_URL = v1Url
      nextEnv.OPENAI_API_KEY = token
      const providerKey = `local_${engine.id.replace(/[^a-zA-Z0-9_]/g, '_')}`
      const extraArgs: string[] = []
      if (!hasFlag(nextCommand, /(?:^|\s)-c\s+model_provider=/)) {
        extraArgs.push(
          '-c',
          shellQuote(`model_provider="${providerKey}"`),
          '-c',
          shellQuote(`model_providers.${providerKey}.name="${engine.name}"`),
          '-c',
          shellQuote(`model_providers.${providerKey}.base_url="${v1Url}"`),
          '-c',
          shellQuote(`model_providers.${providerKey}.env_key="OPENAI_API_KEY"`),
          '-c',
          shellQuote(`model_providers.${providerKey}.wire_api="chat"`)
        )
      }
      if (route.reasoningEffort && !hasFlag(nextCommand, /(?:^|\s)-c\s+model_reasoning_effort=/)) {
        extraArgs.push('-c', shellQuote(`model_reasoning_effort="${route.reasoningEffort}"`))
      }
      if (!hasFlag(nextCommand, /(?:^|\s)(?:--model|-m)(?:\s|=)/)) {
        extraArgs.push('-m', shellQuote(route.modelId))
      }
      nextCommand = appendArgs(nextCommand, extraArgs)
      break
    }

    case 'opencode':
    case 'opencode2': {
      const overlayDir = options?.overlayDir ?? path.join(os.tmpdir(), 'orca-switchboard')
      const overlayPath = await writeOpenCodeOverlay(engine, route, overlayDir)
      nextEnv.OPENCODE_CONFIG = overlayPath
      nextEnv.OPENAI_BASE_URL = v1Url
      nextEnv.OPENAI_API_KEY = token
      if (route.reasoningEffort) {
        nextEnv.OPENCODE_REASONING_EFFORT = route.reasoningEffort
      }
      break
    }

    case 'pi':
    case 'omp': {
      const providerId = `local-${engine.id.replace(/[^a-zA-Z0-9_-]/g, '-')}`
      nextEnv.OPENAI_BASE_URL = v1Url
      nextEnv.OPENAI_API_KEY = token
      const modelArg = `${providerId}/${route.modelId}`
      if (!hasFlag(nextCommand, /(?:^|\s)(?:--model|-m)(?:\s|=)/)) {
        nextCommand = appendArgs(nextCommand, ['--model', shellQuote(modelArg)])
      }
      if (route.reasoningEffort && !hasFlag(nextCommand, /(?:^|\s)--thinking(?:\s|=)/)) {
        nextCommand = appendArgs(nextCommand, ['--thinking', route.reasoningEffort])
      }
      break
    }

    case 'gemini': {
      nextEnv.OPENAI_BASE_URL = v1Url
      nextEnv.OPENAI_API_KEY = token
      nextEnv.GEMINI_MODEL = route.modelId
      if (!hasFlag(nextCommand, /(?:^|\s)(?:--model|-m)(?:\s|=)/)) {
        nextCommand = appendArgs(nextCommand, ['--model', shellQuote(route.modelId)])
      }
      break
    }

    case 'aider': {
      nextEnv.OPENAI_API_BASE = v1Url
      nextEnv.OPENAI_BASE_URL = v1Url
      nextEnv.OPENAI_API_KEY = token
      if (!hasFlag(nextCommand, /(?:^|\s)--model(?:\s|=)/)) {
        const modelArg =
          engine.kind === 'ollama' ? `ollama_chat/${route.modelId}` : `openai/${route.modelId}`
        nextCommand = appendArgs(nextCommand, ['--model', shellQuote(modelArg)])
      }
      break
    }

    case 'goose': {
      nextEnv.GOOSE_PROVIDER = engine.kind === 'ollama' ? 'ollama' : 'openai'
      nextEnv.GOOSE_MODEL = route.modelId
      nextEnv.OPENAI_HOST = anthUrl
      nextEnv.OPENAI_BASE_URL = v1Url
      nextEnv.OPENAI_API_KEY = token
      if (engine.kind === 'ollama') {
        nextEnv.OLLAMA_HOST = anthUrl
      }
      break
    }

    case 'cline': {
      nextEnv.OPENAI_BASE_URL = v1Url
      nextEnv.OPENAI_API_KEY = token
      nextEnv.CLINE_MODEL = route.modelId
      break
    }

    case 'freehand': {
      const useAnthropic = engine.apiSupport === 'anthropic'
      const provider = useAnthropic ? 'anthropic' : 'openai-chat'
      const apiBase = useAnthropic ? anthUrl : v1Url
      const apiKeyEnv = useAnthropic ? 'ANTHROPIC_API_KEY' : 'OPENAI_API_KEY'
      nextEnv[apiKeyEnv] = token
      nextEnv.OPENAI_BASE_URL = v1Url
      if (useAnthropic) {
        nextEnv.ANTHROPIC_BASE_URL = anthUrl
      }
      const extraArgs: string[] = []
      if (!hasFlag(nextCommand, /(?:^|\s)--provider(?:\s|=)/)) {
        extraArgs.push('--provider', provider)
      }
      if (!hasFlag(nextCommand, /(?:^|\s)--api-base(?:\s|=)/)) {
        extraArgs.push('--api-base', shellQuote(apiBase))
      }
      if (!hasFlag(nextCommand, /(?:^|\s)--api-key-env(?:\s|=)/)) {
        extraArgs.push('--api-key-env', apiKeyEnv)
      }
      if (!hasFlag(nextCommand, /(?:^|\s)(?:--model|-m)(?:\s|=)/)) {
        extraArgs.push('--model', shellQuote(route.modelId))
      }
      if (route.reasoningEffort && !hasFlag(nextCommand, /(?:^|\s)--effort(?:\s|=)/)) {
        extraArgs.push('--effort', route.reasoningEffort)
      }
      nextCommand = appendArgs(nextCommand, extraArgs)
      break
    }

    default: {
      // Covers qwen, cursor, amp, droid, kilo, kimi, hermes, and any other Orca-supported CLI agent.
      nextEnv.OPENAI_BASE_URL = v1Url
      nextEnv.OPENAI_API_BASE = v1Url
      nextEnv.OPENAI_API_KEY = token
      nextEnv.OPENAI_MODEL = route.modelId
      if (engine.apiSupport === 'both' || engine.apiSupport === 'anthropic') {
        nextEnv.ANTHROPIC_BASE_URL = anthUrl
        nextEnv.ANTHROPIC_AUTH_TOKEN = token
        nextEnv.ANTHROPIC_API_KEY = token
        nextEnv.ANTHROPIC_MODEL = route.modelId
      }
      if (engine.kind === 'ollama') {
        nextEnv.OLLAMA_HOST = anthUrl
      }
      if (!hasFlag(nextCommand, /(?:^|\s)(?:--model|-m)(?:\s|=)/)) {
        nextCommand = appendArgs(nextCommand, ['--model', shellQuote(route.modelId)])
      }
      break
    }
  }

  if (engine.kind === 'ollama' && route.contextLength > 0) {
    nextEnv.OLLAMA_NUM_CTX = ctxStr
  }

  // Apply optional per-route extra CLI flags and custom environment variables.
  if (route.extraArgs?.trim()) {
    const parsedArgs = tokenizeExtraArgs(route.extraArgs).map(shellQuote)
    nextCommand = appendArgs(nextCommand, parsedArgs)
  }
  if (route.extraEnv) {
    for (const [k, v] of Object.entries(route.extraEnv)) {
      const key = k.trim()
      if (key && /^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
        nextEnv[key] = v
      }
    }
  }

  return { command: nextCommand, env: nextEnv }
}

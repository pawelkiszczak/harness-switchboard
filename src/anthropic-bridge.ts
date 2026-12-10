// Opt-in localhost-only (127.0.0.1) Anthropic Messages <-> OpenAI Chat Completions bridge.
// Disabled by default (zero open sockets until explicitly enabled by the user).
// Authenticates every /messages request with a per-start random bearer token (timing-safe),
// rejects cross-origin requests, caps incoming body size, and translates text, system prompts,
// tool_use / tool_result blocks, and streaming SSE with optional request-level failover.
import * as crypto from 'node:crypto'
import * as http from 'node:http'
import { EMPTY_BRIDGE_STATUS, openAiBaseUrl, type BridgeStatus, type EngineConfig } from './types'

export interface BridgeUpstreamTarget {
  engine: EngineConfig
  apiKey?: string
  model?: string
}

interface AnthropicContentBlock {
  type: string
  text?: string
  id?: string
  name?: string
  input?: unknown
  tool_use_id?: string
  is_error?: boolean
  content?: unknown
}

interface AnthropicMessage {
  role: string
  content: string | AnthropicContentBlock[]
}

interface AnthropicToolDef {
  name: string
  description?: string
  input_schema?: unknown
}

interface AnthropicRequest {
  model?: string
  system?: string | AnthropicContentBlock[]
  messages?: AnthropicMessage[]
  max_tokens?: number
  temperature?: number
  top_p?: number
  stop_sequences?: string[]
  stream?: boolean
  tools?: AnthropicToolDef[]
  tool_choice?: unknown
}

interface OpenAiToolCall {
  id?: string
  index?: number
  type?: string
  function?: {
    name?: string
    arguments?: string
  }
}

export function convertAnthropicRequestToOpenAi(body: AnthropicRequest): Record<string, unknown> {
  const messages: Array<Record<string, unknown>> = []

  if (typeof body.system === 'string' && body.system.trim()) {
    messages.push({ role: 'system', content: body.system })
  } else if (Array.isArray(body.system)) {
    const sysText = body.system
      .filter((b) => b.type === 'text' && typeof b.text === 'string')
      .map((b) => b.text)
      .join('\n')
    if (sysText.trim()) {
      messages.push({ role: 'system', content: sysText })
    }
  }

  for (const msg of body.messages ?? []) {
    if (typeof msg.content === 'string') {
      messages.push({ role: msg.role, content: msg.content })
      continue
    }
    if (!Array.isArray(msg.content)) continue

    if (msg.role === 'assistant') {
      const textParts: string[] = []
      const toolCalls: Array<Record<string, unknown>> = []
      for (const block of msg.content) {
        if (block.type === 'text' && typeof block.text === 'string') {
          textParts.push(block.text)
        } else if (block.type === 'tool_use' && block.name) {
          toolCalls.push({
            id: block.id || `call_${toolCalls.length + 1}`,
            type: 'function',
            function: {
              name: block.name,
              arguments:
                typeof block.input === 'string'
                  ? block.input
                  : JSON.stringify(block.input ?? {})
            }
          })
        }
      }
      const out: Record<string, unknown> = {
        role: 'assistant',
        content:
          textParts.length > 0 ? textParts.join('\n') : toolCalls.length > 0 ? null : ''
      }
      if (toolCalls.length > 0) out.tool_calls = toolCalls
      messages.push(out)
      continue
    }

    // User messages may contain text and tool_result blocks.
    const userTexts: string[] = []
    for (const block of msg.content) {
      if (block.type === 'tool_result' && block.tool_use_id) {
        let resultText = ''
        if (typeof block.content === 'string') {
          resultText = block.content
        } else if (Array.isArray(block.content)) {
          resultText = block.content
            .map((c) => {
              if (c && typeof c === 'object') {
                const rec = c as Record<string, unknown>
                if (rec.type === 'text' && typeof rec.text === 'string') return rec.text
                return JSON.stringify(c)
              }
              return c == null ? '' : String(c)
            })
            .filter(Boolean)
            .join('\n')
        } else if (block.content !== undefined && block.content !== null) {
          resultText =
            typeof block.content === 'object'
              ? JSON.stringify(block.content)
              : String(block.content)
        }
        if (block.is_error && !resultText.startsWith('[Tool Error]')) {
          resultText = resultText ? `[Tool Error]\n${resultText}` : '[Tool Error]'
        }
        messages.push({
          role: 'tool',
          tool_call_id: block.tool_use_id,
          content: resultText
        })
      } else if (block.type === 'text' && typeof block.text === 'string') {
        userTexts.push(block.text)
      }
    }
    if (userTexts.length > 0) {
      messages.push({ role: 'user', content: userTexts.join('\n') })
    }
  }

  const out: Record<string, unknown> = {
    model: body.model ?? 'local',
    messages,
    stream: Boolean(body.stream)
  }
  if (typeof body.max_tokens === 'number') out.max_tokens = body.max_tokens
  if (typeof body.temperature === 'number') out.temperature = body.temperature
  if (typeof body.top_p === 'number') out.top_p = body.top_p
  if (Array.isArray(body.stop_sequences) && body.stop_sequences.length > 0) {
    out.stop = body.stop_sequences
  }
  if (Array.isArray(body.tools) && body.tools.length > 0) {
    out.tools = body.tools.map((t) => ({
      type: 'function',
      function: {
        name: t.name,
        ...(t.description ? { description: t.description } : {}),
        parameters: t.input_schema ?? { type: 'object', properties: {} }
      }
    }))
  }
  if (body.tool_choice && typeof body.tool_choice === 'object') {
    const tc = body.tool_choice as { type?: string; name?: string }
    if (tc.type === 'auto') out.tool_choice = 'auto'
    else if (tc.type === 'none') out.tool_choice = 'none'
    else if (tc.type === 'any') out.tool_choice = 'required'
    else if (tc.type === 'tool' && tc.name) {
      out.tool_choice = { type: 'function', function: { name: tc.name } }
    }
  }
  return out
}

function mapFinishReason(reason: string | null | undefined): string {
  switch (reason) {
    case 'tool_calls':
      return 'tool_use'
    case 'length':
      return 'max_tokens'
    default:
      return 'end_turn'
  }
}

export function convertOpenAiResponseToAnthropic(
  payload: Record<string, unknown>,
  requestedModel: string
): Record<string, unknown> {
  const choices = Array.isArray(payload.choices) ? payload.choices : []
  const first = (choices[0] ?? {}) as Record<string, unknown>
  const message = (first.message ?? {}) as Record<string, unknown>
  const contentBlocks: Array<Record<string, unknown>> = []

  if (typeof message.content === 'string' && message.content.length > 0) {
    contentBlocks.push({ type: 'text', text: message.content })
  }

  const toolCalls = Array.isArray(message.tool_calls) ? (message.tool_calls as OpenAiToolCall[]) : []
  for (let i = 0; i < toolCalls.length; i++) {
    const tc = toolCalls[i]
    const fnName = tc.function?.name ?? 'tool'
    let parsedInput: unknown = {}
    if (typeof tc.function?.arguments === 'string' && tc.function.arguments.trim()) {
      try {
        parsedInput = JSON.parse(tc.function.arguments)
      } catch {
        parsedInput = { raw: tc.function.arguments }
      }
    }
    contentBlocks.push({
      type: 'tool_use',
      id: tc.id || `toolu_${i + 1}`,
      name: fnName,
      input: parsedInput
    })
  }

  const usage = (payload.usage ?? {}) as Record<string, unknown>
  return {
    id: typeof payload.id === 'string' ? payload.id : `msg_${Date.now()}`,
    type: 'message',
    role: 'assistant',
    model: typeof payload.model === 'string' ? payload.model : requestedModel,
    content: contentBlocks,
    stop_reason: mapFinishReason(
      typeof first.finish_reason === 'string' ? first.finish_reason : undefined
    ),
    stop_sequence: null,
    usage: {
      input_tokens: typeof usage.prompt_tokens === 'number' ? usage.prompt_tokens : 0,
      output_tokens: typeof usage.completion_tokens === 'number' ? usage.completion_tokens : 0
    }
  }
}

export const DEFAULT_MAX_BODY_BYTES = 10 * 1024 * 1024

class PayloadTooLargeError extends Error {
  readonly statusCode = 413
  constructor(maxBytes: number) {
    super(`Request body exceeds maximum allowed size of ${maxBytes} bytes`)
    this.name = 'PayloadTooLargeError'
  }
}

function writeSseEvent(res: http.ServerResponse, event: string, data: unknown): void {
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
}

async function readRequestBody(req: http.IncomingMessage, maxBytes: number): Promise<string> {
  const rawContentLength = req.headers['content-length']
  const contentLengthStr = Array.isArray(rawContentLength) ? rawContentLength[0] : rawContentLength
  if (contentLengthStr) {
    const parsedLength = Number.parseInt(contentLengthStr, 10)
    if (Number.isFinite(parsedLength) && parsedLength > maxBytes) {
      req.resume?.()
      throw new PayloadTooLargeError(maxBytes)
    }
  }

  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let totalBytes = 0
    let exceeded = false

    req.on('data', (chunk) => {
      if (exceeded) return
      const buf = Buffer.isBuffer(chunk)
        ? chunk
        : typeof chunk === 'string'
          ? Buffer.from(chunk, 'utf8')
          : Buffer.from(chunk)
      totalBytes += buf.byteLength
      if (totalBytes > maxBytes) {
        exceeded = true
        chunks.length = 0
        req.resume?.()
        reject(new PayloadTooLargeError(maxBytes))
        return
      }
      chunks.push(buf)
    })
    req.on('end', () => {
      if (exceeded) return
      resolve(Buffer.concat(chunks).toString('utf8'))
    })
    req.on('error', (err) => {
      if (exceeded) return
      reject(err)
    })
  })
}

export interface AnthropicBridgeOptions {
  maxBodyBytes?: number
}

export class AnthropicOpenAiBridge {
  private server: http.Server | null = null
  private port: number | null = null
  private authToken: string | null = null
  private targets: BridgeUpstreamTarget[] = []
  private status: BridgeStatus = { ...EMPTY_BRIDGE_STATUS }
  private readonly maxBodyBytes: number

  constructor(options?: AnthropicBridgeOptions) {
    this.maxBodyBytes =
      typeof options?.maxBodyBytes === 'number' && options.maxBodyBytes > 0
        ? Math.floor(options.maxBodyBytes)
        : DEFAULT_MAX_BODY_BYTES
  }

  getStatus(): BridgeStatus {
    return { ...this.status }
  }

  /** Returns the per-start random bearer token kept strictly in worker memory (never serialized to panels). */
  getAuthToken(): string | null {
    return this.authToken
  }

  private verifyRequestAuth(req: http.IncomingMessage): boolean {
    if (!this.authToken) return false

    const rawXApiKey = req.headers['x-api-key']
    const xApiKey = (Array.isArray(rawXApiKey) ? rawXApiKey[0] : rawXApiKey)?.trim()

    let candidate = xApiKey || ''
    if (!candidate) {
      const rawAuth = req.headers.authorization
      const authHeader = (Array.isArray(rawAuth) ? rawAuth[0] : rawAuth)?.trim() ?? ''
      const bearerMatch = authHeader.match(/^Bearer\s+(.+)$/i)
      if (bearerMatch) {
        candidate = bearerMatch[1].trim()
      }
    }

    if (!candidate) return false

    const expectedBuf = Buffer.from(this.authToken, 'utf8')
    const providedBuf = Buffer.from(candidate, 'utf8')
    if (expectedBuf.byteLength !== providedBuf.byteLength) return false
    return crypto.timingSafeEqual(expectedBuf, providedBuf)
  }

  async start(targets: BridgeUpstreamTarget[]): Promise<BridgeStatus> {
    if (targets.length === 0) {
      throw new Error('At least one upstream OpenAI-compatible engine is required to start the bridge.')
    }
    this.targets = targets
    const primary = targets[0].engine

    if (this.server && this.port !== null) {
      this.status = {
        ...this.status,
        enabled: true,
        running: true,
        url: `http://127.0.0.1:${this.port}`,
        targetEngineId: primary.id,
        targetEngineName: primary.name,
        lastError: null
      }
      return this.getStatus()
    }

    const token = crypto.randomBytes(32).toString('hex')
    const server = http.createServer((req, res) => {
      void this.handleRequest(req, res)
    })

    await new Promise<void>((resolve, reject) => {
      server.on('error', reject)
      server.listen(0, '127.0.0.1', () => resolve())
    })

    const addr = server.address()
    if (!addr || typeof addr === 'string') {
      await new Promise<void>((resolve) => server.close(() => resolve()))
      throw new Error('Failed to bind local bridge port on 127.0.0.1.')
    }

    this.server = server
    this.port = addr.port
    this.authToken = token
    this.status = {
      enabled: true,
      running: true,
      url: `http://127.0.0.1:${addr.port}`,
      targetEngineId: primary.id,
      targetEngineName: primary.name,
      requestCount: this.status.requestCount,
      lastLatencyMs: this.status.lastLatencyMs,
      lastError: null
    }
    return this.getStatus()
  }

  async stop(): Promise<BridgeStatus> {
    const srv = this.server
    this.server = null
    this.port = null
    this.authToken = null
    this.targets = []
    if (srv) {
      await new Promise<void>((resolve) => {
        srv.close(() => resolve())
        srv.closeAllConnections?.()
      })
    }
    this.status = { ...EMPTY_BRIDGE_STATUS }
    return this.getStatus()
  }

  private async handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    try {
      const urlPath = (req.url ?? '/').split('?')[0]
      if (req.method === 'GET' && urlPath === '/health') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: true, bridge: this.getStatus() }))
        return
      }

      if (req.method !== 'POST' || !urlPath.endsWith('/messages')) {
        res.writeHead(404, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ type: 'error', error: { type: 'not_found_error', message: 'Not found' } }))
        return
      }

      // Reject cross-origin browser requests (e.g. text/plain CORS POST probes).
      if (req.headers.origin !== undefined) {
        res.writeHead(403, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify({
            type: 'error',
            error: { type: 'permission_error', message: 'Cross-origin requests are not allowed' }
          })
        )
        return
      }

      // Require the per-start random bearer token on every /messages request.
      if (!this.verifyRequestAuth(req)) {
        res.writeHead(401, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify({
            type: 'error',
            error: {
              type: 'authentication_error',
              message: 'Missing or invalid bridge authentication token'
            }
          })
        )
        return
      }

      const started = Date.now()
      let parsed: AnthropicRequest
      try {
        const raw = await readRequestBody(req, this.maxBodyBytes)
        const candidate = JSON.parse(raw) as unknown
        if (typeof candidate !== 'object' || candidate === null || Array.isArray(candidate)) {
          throw new Error('Request body must be a JSON object')
        }
        const rec = candidate as Record<string, unknown>
        if (rec.messages !== undefined) {
          if (
            !Array.isArray(rec.messages) ||
            rec.messages.some((m) => typeof m !== 'object' || m === null || Array.isArray(m))
          ) {
            throw new Error('messages must be an array of message objects')
          }
        }
        parsed = candidate as AnthropicRequest
      } catch (err) {
        if (err instanceof PayloadTooLargeError) {
          res.writeHead(413, { 'Content-Type': 'application/json' })
          res.end(
            JSON.stringify({
              type: 'error',
              error: { type: 'request_too_large', message: err.message }
            })
          )
          return
        }
        const message =
          err instanceof SyntaxError
            ? 'Invalid JSON body'
            : err instanceof Error && err.message
              ? err.message
              : 'Invalid JSON body'
        res.writeHead(400, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message } }))
        return
      }

      const openAiBody = convertAnthropicRequestToOpenAi(parsed)
      const requestedModel = typeof parsed.model === 'string' && parsed.model ? parsed.model : 'local'

      let upstreamRes: Response | null = null
      let lastErr = 'No upstream targets available'

      // Request-level failover across primary and optional backup OpenAI-compatible targets.
      // Never forward the internal bridge auth token to upstream servers — only attach configured upstream keys.
      for (const target of this.targets) {
        const endpoint = `${openAiBaseUrl(target.engine.baseUrl)}/chat/completions`
        const headers: Record<string, string> = {
          'Content-Type': 'application/json',
          Accept: parsed.stream ? 'text/event-stream' : 'application/json'
        }
        const configuredKey = target.apiKey || target.engine.apiKey
        if (configuredKey) {
          headers.Authorization = `Bearer ${configuredKey}`
        }

        const bodyForTarget = target.model ? { ...openAiBody, model: target.model } : openAiBody

        try {
          const candidate = await globalThis.fetch(endpoint, {
            method: 'POST',
            headers,
            body: JSON.stringify(bodyForTarget)
          })
          if (candidate.status >= 500) {
            lastErr = `${target.engine.name} returned HTTP ${candidate.status}`
            continue
          }
          upstreamRes = candidate
          break
        } catch (err) {
          lastErr = `${target.engine.name}: ${err instanceof Error ? err.message : String(err)}`
        }
      }

      if (!upstreamRes) {
        this.status.lastError = lastErr
        res.writeHead(502, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ type: 'error', error: { type: 'api_error', message: lastErr } }))
        return
      }

      if (!upstreamRes.ok) {
        const errText = await upstreamRes.text().catch(() => `HTTP ${upstreamRes!.status}`)
        this.status.lastError = `HTTP ${upstreamRes.status}`
        res.writeHead(upstreamRes.status, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ type: 'error', error: { type: 'api_error', message: errText } }))
        return
      }

      this.status.requestCount += 1
      this.status.lastError = null

      if (!parsed.stream) {
        try {
          const data = (await upstreamRes.json()) as Record<string, unknown>
          const anthropicPayload = convertOpenAiResponseToAnthropic(data, requestedModel)
          this.status.lastLatencyMs = Date.now() - started
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify(anthropicPayload))
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err)
          this.status.lastError = message
          if (!res.headersSent) {
            res.writeHead(502, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ type: 'error', error: { type: 'api_error', message } }))
          } else if (!res.writableEnded) {
            res.end()
          }
        }
        return
      }

      // Stream OpenAI SSE chunks -> Anthropic Messages SSE events.
      try {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive'
        })

        const msgId = `msg_${Date.now()}`
        writeSseEvent(res, 'message_start', {
          type: 'message_start',
          message: {
            id: msgId,
            type: 'message',
            role: 'assistant',
            model: requestedModel,
            content: [],
            stop_reason: null,
            stop_sequence: null,
            usage: { input_tokens: 0, output_tokens: 0 }
          }
        })

        let nextBlockIndex = 0
        let textBlockIndex: number | null = null
        const toolBlockIndexByCall = new Map<number, number>()
        let finishReason: string | undefined
        let inputTokens = 0
        let outputTokens = 0

        const processSseLine = (rawLine: string): void => {
          const line = rawLine.trim()
          if (!line.startsWith('data:')) return
          const dataStr = line.slice(5).trim()
          if (!dataStr || dataStr === '[DONE]') return

          let chunk: Record<string, unknown>
          try {
            chunk = JSON.parse(dataStr) as Record<string, unknown>
          } catch {
            return
          }

          if (chunk.usage && typeof chunk.usage === 'object') {
            const u = chunk.usage as Record<string, unknown>
            if (typeof u.prompt_tokens === 'number') inputTokens = u.prompt_tokens
            if (typeof u.completion_tokens === 'number') outputTokens = u.completion_tokens
          }

          const choices = Array.isArray(chunk.choices) ? chunk.choices : []
          const choice = (choices[0] ?? {}) as Record<string, unknown>
          if (typeof choice.finish_reason === 'string') {
            finishReason = choice.finish_reason
          }
          const delta = (choice.delta ?? {}) as Record<string, unknown>

          if (typeof delta.content === 'string' && delta.content.length > 0) {
            if (textBlockIndex === null) {
              textBlockIndex = nextBlockIndex++
              writeSseEvent(res, 'content_block_start', {
                type: 'content_block_start',
                index: textBlockIndex,
                content_block: { type: 'text', text: '' }
              })
            }
            writeSseEvent(res, 'content_block_delta', {
              type: 'content_block_delta',
              index: textBlockIndex,
              delta: { type: 'text_delta', text: delta.content }
            })
          }

          const toolDeltas = Array.isArray(delta.tool_calls)
            ? (delta.tool_calls as OpenAiToolCall[])
            : []
          for (const tc of toolDeltas) {
            const callIdx = typeof tc.index === 'number' ? tc.index : 0
            let blockIdx = toolBlockIndexByCall.get(callIdx)
            if (blockIdx === undefined) {
              if (textBlockIndex !== null) {
                writeSseEvent(res, 'content_block_stop', {
                  type: 'content_block_stop',
                  index: textBlockIndex
                })
                textBlockIndex = null
              }
              blockIdx = nextBlockIndex++
              toolBlockIndexByCall.set(callIdx, blockIdx)
              writeSseEvent(res, 'content_block_start', {
                type: 'content_block_start',
                index: blockIdx,
                content_block: {
                  type: 'tool_use',
                  id: tc.id || `toolu_${callIdx + 1}`,
                  name: tc.function?.name || 'tool',
                  input: {}
                }
              })
            }
            if (typeof tc.function?.arguments === 'string' && tc.function.arguments.length > 0) {
              writeSseEvent(res, 'content_block_delta', {
                type: 'content_block_delta',
                index: blockIdx,
                delta: { type: 'input_json_delta', partial_json: tc.function.arguments }
              })
            }
          }
        }

        const reader = upstreamRes.body?.getReader()
        const decoder = new TextDecoder()
        let buffer = ''

        if (reader) {
          while (true) {
            const { done, value } = await reader.read()
            if (done) break
            buffer += decoder.decode(value, { stream: true })
            const lines = buffer.split('\n')
            buffer = lines.pop() ?? ''

            for (const rawLine of lines) {
              processSseLine(rawLine)
            }
          }
        }
        buffer += decoder.decode()
        if (buffer.trim()) {
          for (const rawLine of buffer.split('\n')) {
            processSseLine(rawLine)
          }
        }

        if (textBlockIndex !== null) {
          writeSseEvent(res, 'content_block_stop', { type: 'content_block_stop', index: textBlockIndex })
          textBlockIndex = null
        }
        for (const blockIdx of toolBlockIndexByCall.values()) {
          writeSseEvent(res, 'content_block_stop', { type: 'content_block_stop', index: blockIdx })
        }
        toolBlockIndexByCall.clear()
        writeSseEvent(res, 'message_delta', {
          type: 'message_delta',
          delta: { stop_reason: mapFinishReason(finishReason), stop_sequence: null },
          usage: { input_tokens: inputTokens, output_tokens: outputTokens }
        })
        writeSseEvent(res, 'message_stop', { type: 'message_stop' })
        this.status.lastLatencyMs = Date.now() - started
        res.end()
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        this.status.lastError = message
        if (!res.headersSent) {
          res.writeHead(502, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ type: 'error', error: { type: 'api_error', message } }))
        } else if (!res.writableEnded) {
          writeSseEvent(res, 'error', {
            type: 'error',
            error: { type: 'api_error', message }
          })
          res.end()
        }
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      this.status.lastError = message
      if (!res.headersSent) {
        res.writeHead(502, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ type: 'error', error: { type: 'api_error', message } }))
      } else if (!res.writableEnded) {
        res.end()
      }
    }
  }
}

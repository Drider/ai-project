export const OBSERVER_MODEL_ID = 'deepseek/deepseek-v4.1-flash-1214'

export type ObserverMessage = {
  role: 'system' | 'user' | 'assistant' | 'tool'
  content: string | null
  tool_call_id?: string
  name?: string
  tool_calls?: Array<{
    id: string
    type: 'function'
    function: { name: string; arguments: string }
  }>
}

export type ObserverToolDefinition = {
  type: 'function'
  function: {
    name: string
    description: string
    parameters: Record<string, unknown>
  }
}

export class ObserverModelError extends Error {
  readonly code: string
  constructor(code: string) {
    super(code)
    this.name = 'ObserverModelError'
    this.code = code
  }
}

async function providerErrorCode(response: Response): Promise<string> {
  let detail = ''
  try {
    const payload = await response.json() as { error?: { code?: unknown; type?: unknown; message?: unknown } }
    const error = payload?.error
    detail = [error?.code, error?.type, error?.message]
      .filter((value): value is string => typeof value === 'string')
      .join(' ')
      .slice(0, 1000)
  } catch {
    // Error bodies are provider-controlled; never forward or log them.
  }
  if (/(?:context[_ -]length[_ -]exceeded|context.{0,40}(?:length|window|limit)|(?:length|window|limit).{0,40}context)/iu.test(detail)) {
    return 'provider_context_length_exceeded'
  }
  return `provider_http_${response.status}`
}

type Usage = { inputTokens: number | null; outputTokens: number | null; costRub: number | null }
type CompleteResult = { message: ObserverMessage; finishReason: string | null; usage: Usage; model: string }

export function createObserverModel(options: {
  baseURL: string
  apiKey: string
  model?: string
  fetch?: typeof globalThis.fetch
}) {
  const model = options.model ?? OBSERVER_MODEL_ID
  if (model !== OBSERVER_MODEL_ID) throw new ObserverModelError('observer_model_not_supported')
  if (!options.baseURL || !options.apiKey) throw new ObserverModelError('observer_model_config_missing')
  const fetcher = options.fetch ?? globalThis.fetch
  const endpoint = `${options.baseURL.replace(/\/$/u, '')}/chat/completions`

  async function complete(input: {
    messages: ObserverMessage[]
    tools: ObserverToolDefinition[]
    maxTokens?: number
    signal?: AbortSignal
  }): Promise<CompleteResult> {
    let response: Response
    try {
      response = await fetcher(endpoint, {
        method: 'POST',
        headers: { authorization: `Bearer ${options.apiKey}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          model,
          temperature: 0.1,
          ...(input.maxTokens ? { max_tokens: input.maxTokens } : {}),
          messages: input.messages,
          ...(input.tools.length ? { tools: input.tools, tool_choice: 'auto', parallel_tool_calls: false } : {}),
        }),
        signal: input.signal ?? AbortSignal.timeout(30000),
      })
    } catch (error) {
      const code = error instanceof Error && error.name === 'AbortError' ? 'provider_timeout' : 'provider_network_error'
      throw new ObserverModelError(code)
    }

    if (!response.ok) throw new ObserverModelError(await providerErrorCode(response))
    let payload: {
      model?: unknown
      choices?: Array<{ finish_reason?: unknown; message?: unknown }>
      usage?: { prompt_tokens?: unknown; completion_tokens?: unknown; cost_rub?: unknown }
    }
    try {
      payload = await response.json() as typeof payload
    } catch {
      throw new ObserverModelError('provider_invalid_json')
    }
    const choice = payload.choices?.[0]
    if (!choice || !choice.message || typeof choice.message !== 'object') throw new ObserverModelError('provider_invalid_response')
    const message = choice.message as ObserverMessage
    if (message.role !== 'assistant' || (message.content !== null && typeof message.content !== 'string') || (message.tool_calls !== undefined && !Array.isArray(message.tool_calls))) {
      throw new ObserverModelError('provider_invalid_message')
    }
    const usageNumber = (value: unknown) => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null
    return {
      message,
      finishReason: typeof choice.finish_reason === 'string' ? choice.finish_reason : null,
      usage: {
        inputTokens: usageNumber(payload.usage?.prompt_tokens),
        outputTokens: usageNumber(payload.usage?.completion_tokens),
        costRub: usageNumber(payload.usage?.cost_rub),
      },
      model: typeof payload.model === 'string' ? payload.model : model,
    }
  }

  return { model, complete }
}

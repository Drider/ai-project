import { describe, expect, it, vi } from 'vitest'
import { OBSERVER_MODEL_ID, createObserverModel } from './model.ts'

describe('observer model', () => {
  it('uses the pinned DeepSeek model and returns OpenAI tool calls with usage', async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify({
      model: OBSERVER_MODEL_ID,
      choices: [{ finish_reason: 'tool_calls', message: { role: 'assistant', content: null, tool_calls: [{ id: 'call-1', type: 'function', function: { name: 'get_summary', arguments: '{"period":"day"}' } }] } }],
      usage: { prompt_tokens: 31, completion_tokens: 9, cost_rub: 0.002 },
    }), { status: 200, headers: { 'content-type': 'application/json' } }))
    const model = createObserverModel({ baseURL: 'https://llm.example/v1', apiKey: 'secret', fetch: fetcher })

    const result = await model.complete({ messages: [{ role: 'user', content: 'Покажи сводку' }], tools: [{ type: 'function', function: { name: 'get_summary', description: 'Read summary', parameters: { type: 'object' } } }], maxTokens: 4096 })

    expect(fetcher).toHaveBeenCalledOnce()
    const request = JSON.parse(String(fetcher.mock.calls[0]?.[1]?.body))
    expect(request.model).toBe('deepseek/deepseek-v4.1-flash-1214')
    expect(request.tool_choice).toBe('auto')
    expect(request.max_tokens).toBe(4096)
    expect(result.message.tool_calls?.[0]?.function.name).toBe('get_summary')
    expect(result.usage).toEqual({ inputTokens: 31, outputTokens: 9, costRub: 0.002 })
  })

  it('fails closed when the provider returns an error', async () => {
    const model = createObserverModel({ baseURL: 'https://llm.example/v1', apiKey: 'secret', fetch: vi.fn<typeof fetch>().mockResolvedValue(new Response('{}', { status: 503 })) })
    await expect(model.complete({ messages: [{ role: 'user', content: 'status' }], tools: [] })).rejects.toMatchObject({ code: 'provider_http_503' })
  })

  it('identifies provider context-window rejection without exposing the provider message', async () => {
    const model = createObserverModel({ baseURL: 'https://llm.example/v1', apiKey: 'secret', fetch: vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify({ error: { code: 'context_length_exceeded', message: 'request exceeded the maximum context length' } }), { status: 400 })) })
    await expect(model.complete({ messages: [{ role: 'user', content: 'status' }], tools: [] })).rejects.toMatchObject({ code: 'provider_context_length_exceeded', message: 'provider_context_length_exceeded' })
  })

  it('does not silently fall back to the product model', () => {
    expect(() => createObserverModel({ baseURL: 'https://llm.example/v1', apiKey: 'secret', model: 'product-model' })).toThrow('observer_model_not_supported')
  })
})

import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { MockLanguageModelV4 } from 'ai/test'
import { createAssistantModel } from './assistant-model.ts'

const usage = {
  inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 1, text: 1, reasoning: undefined },
}

describe('AssistantModel', () => {
  it('returns tool calls without executing them and accepts results on the next step', async () => {
    let generation = 0
    const model = new MockLanguageModelV4({ doGenerate: async () => {
      generation++
      if (generation === 1) return {
        content: [{ type: 'tool-call', toolCallId: 'call-search', toolName: 'search_inventory', input: JSON.stringify({ query: 'шестерня' }) }],
        finishReason: { unified: 'tool-calls', raw: undefined }, usage, warnings: [],
      }
      return {
        content: [{ type: 'tool-call', toolCallId: 'call-place', toolName: 'get_place', input: JSON.stringify({ placeId: 7 }) }],
        finishReason: { unified: 'tool-calls', raw: undefined }, usage, warnings: [],
      }
    } })
    let writes = 0
    const assistant = createAssistantModel(model, 'system')
    const tools = [{ name: 'search_inventory', description: 'Search', inputSchema: z.object({ query: z.string() }) }]
    const first = await assistant.next([{ role: 'user', text: 'Найди шестерню' }], tools, new AbortController().signal)
    expect(first.calls).toEqual([{ id: 'call-search', name: 'search_inventory', input: { query: 'шестерня' } }])
    expect(writes).toBe(0)
    const second = await assistant.next([
      { role: 'user', text: 'Найди шестерню' },
      { role: 'calls', calls: first.calls },
      { role: 'results', results: [{ id: 'call-search', name: 'search_inventory', output: { placeId: 7 } }] },
    ], [...tools, { name: 'get_place', description: 'Get place', inputSchema: z.object({ placeId: z.number() }) }], new AbortController().signal)
    expect(second.calls).toEqual([{ id: 'call-place', name: 'get_place', input: { placeId: 7 } }])
    expect(writes).toBe(0)
  })
})

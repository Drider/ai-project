import { generateText, tool } from 'ai'
import type { LanguageModel, ModelMessage, ToolSet } from 'ai'
import type { ZodType } from 'zod'
import { toLlmError } from './errors.ts'

export type ModelExchange =
  | { role: 'user'; text: string }
  | { role: 'assistant'; text: string }
  | { role: 'calls'; calls: { id: string; name: string; input: unknown }[] }
  | { role: 'results'; results: { id: string; name: string; output: unknown }[] }

export interface ModelToolDefinition {
  name: string
  description: string
  inputSchema: ZodType
}

export interface ModelStep {
  calls: { id: string; name: string; input: unknown }[]
  reply: unknown | null
}

export interface AssistantModel {
  next(history: ModelExchange[], tools: ModelToolDefinition[], signal: AbortSignal): Promise<ModelStep>
}

function toModelMessages(history: ModelExchange[]): ModelMessage[] {
  const messages: ModelMessage[] = []
  for (const exchange of history) {
    if (exchange.role === 'user') messages.push({ role: 'user', content: exchange.text })
    else if (exchange.role === 'assistant') messages.push({ role: 'assistant', content: exchange.text })
    else if (exchange.role === 'calls') messages.push({
      role: 'assistant',
      content: exchange.calls.map((call) => ({ type: 'tool-call' as const, toolCallId: call.id, toolName: call.name, input: call.input })),
    })
    else messages.push({
      role: 'tool',
      content: exchange.results.map((result) => ({ type: 'tool-result' as const, toolCallId: result.id, toolName: result.name, output: { type: 'text' as const, value: JSON.stringify(result.output) } })),
    })
  }
  return messages
}

export function createAssistantModel(model: LanguageModel, system: string): AssistantModel {
  return {
    async next(history, definitions, signal) {
      const tools = Object.fromEntries(definitions.map((definition) => [definition.name, tool({
        description: definition.description,
        inputSchema: definition.inputSchema,
      })])) as ToolSet
      try {
        const result = await generateText({
          model,
          system,
          messages: toModelMessages(history),
          tools,
          maxRetries: 0,
          abortSignal: signal,
        })
        const calls = (await result.toolCalls).map((call) => ({ id: call.toolCallId, name: call.toolName, input: call.input }))
        return { calls, reply: calls.length > 0 ? null : result.text }
      } catch (error) {
        throw toLlmError(error)
      }
    },
  }
}

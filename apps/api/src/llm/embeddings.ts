import { embedMany } from 'ai'
import type { EmbeddingModel } from 'ai'
import { createOpenAI } from '@ai-sdk/openai'
import { LlmError, toLlmError } from './errors.ts'
import { recordEmbeddingMetrics } from '../telemetry/metrics.ts'

export interface EmbeddingClient {
  embed(texts: string[], signal: AbortSignal, modelId?: string): Promise<number[][]>
}

export function createEmbeddingClient(config: { baseURL: string; apiKey: string; modelId: string }): EmbeddingClient
export function createEmbeddingClient(config: { model: EmbeddingModel }): EmbeddingClient
export function createEmbeddingClient(config: { baseURL?: string; apiKey?: string; modelId?: string; model?: EmbeddingModel }): EmbeddingClient {
  const provider = config.model ? null : createOpenAI({ baseURL: config.baseURL!, apiKey: config.apiKey! })

  return {
    async embed(texts, signal, modelId) {
      if (texts.length === 0 || texts.some((text) => !text.trim())) throw new LlmError('failed', new Error('Invalid embedding input'))
      const configuredModelId = typeof config.model === 'string' ? config.model : config.model?.modelId
      const model = modelId ?? configuredModelId ?? config.modelId ?? 'unknown'
      const started = performance.now()
      try {
        const { embeddings, usage, providerMetadata } = await embedMany({
          model: config.model ?? provider!.embedding(modelId ?? config.modelId!),
          values: texts,
          maxRetries: 0,
          abortSignal: signal,
        })
        const dimensions = embeddings[0]?.length
        if (embeddings.length !== texts.length || !dimensions) throw new Error('Invalid embedding count')
        for (const vector of embeddings) {
          if (vector.length !== dimensions || vector.some((value) => !Number.isFinite(value)) || vector.every((value) => value === 0)) {
            throw new Error('Invalid embedding vector')
          }
        }
        const cost = Object.values(providerMetadata ?? {}).flatMap((metadata) => Object.entries(metadata)).find(([name]) => /^(cost_rub|costRub)$/iu.test(name))?.[1]
        recordEmbeddingMetrics(model, 'success', (performance.now() - started) / 1000, usage.tokens, typeof cost === 'number' ? cost : undefined)
        return embeddings
      } catch (error) {
        recordEmbeddingMetrics(model, 'error', (performance.now() - started) / 1000)
        throw toLlmError(error)
      }
    },
  }
}

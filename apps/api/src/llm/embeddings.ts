import { embedMany } from 'ai'
import type { EmbeddingModel } from 'ai'
import { createOpenAI } from '@ai-sdk/openai'
import { LlmError, toLlmError } from './errors.ts'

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
      try {
        const { embeddings } = await embedMany({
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
        return embeddings
      } catch (error) {
        throw toLlmError(error)
      }
    },
  }
}

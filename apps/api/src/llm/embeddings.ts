import { embedMany } from 'ai'
import type { EmbeddingModel } from 'ai'
import { createOpenAI } from '@ai-sdk/openai'
import { LlmError, toLlmError } from './errors.ts'
import { recordEmbeddingMetrics } from '../telemetry/metrics.ts'
import type { createAiAdmission } from './admission.ts'
import { estimateCostRub, estimateTextTokens } from './pricing.ts'
import { createHash } from 'node:crypto'

export interface EmbeddingClient {
  embed(texts: string[], signal: AbortSignal, modelId?: string): Promise<number[][]>
}

type AiAdmission = ReturnType<typeof createAiAdmission>

export function createEmbeddingClient(config: { baseURL: string; apiKey: string; modelId: string; admission?: AiAdmission }): EmbeddingClient
export function createEmbeddingClient(config: { model: EmbeddingModel; admission?: AiAdmission }): EmbeddingClient
export function createEmbeddingClient(config: { baseURL?: string; apiKey?: string; modelId?: string; model?: EmbeddingModel; admission?: AiAdmission }): EmbeddingClient {
  const provider = config.model ? null : createOpenAI({ baseURL: config.baseURL!, apiKey: config.apiKey! })

  return {
    async embed(texts, signal, modelId) {
      if (texts.length === 0 || texts.some((text) => !text.trim())) throw new LlmError('failed', new Error('Invalid embedding input'))
      const configuredModelId = typeof config.model === 'string' ? config.model : config.model?.modelId
      const model = modelId ?? configuredModelId ?? config.modelId ?? 'unknown'
      const started = performance.now()
      try {
        const clientModel = config.model ?? provider!.embedding(modelId ?? config.modelId!)
        const cacheKey = `embedding:${createHash('sha256').update(JSON.stringify([model, texts])).digest('hex')}`
        const load = async () => {
          const run = async (abortSignal: AbortSignal) => await embedMany({
            model: clientModel,
            values: texts,
            maxRetries: 0,
            abortSignal,
          })
          if (!config.admission) return await run(signal)
          const inputTokens = texts.reduce((total, text) => total + estimateTextTokens(text), 0)
          const maxCost = estimateCostRub(model, inputTokens, 0)
          if (maxCost === undefined) throw new LlmError('failed', new Error(`Unknown Polza.ai tariff for model ${model}`))
          return await config.admission.execute({
                operation: 'embedding', modelId: model, estimatedCostMicroRub: Math.max(1, Math.ceil(maxCost * 1_000_000)),
                signal, timeoutMs: 3_000, maxRetries: 1,
                estimateCost: (result) => estimateCostRub(model, result.usage.tokens, 0),
                run,
              })
        }
        const { embeddings, usage, providerMetadata } = config.admission
          ? (await config.admission.getOrLoad(cacheKey, load, signal)).value
          : await load()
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

import { describe, expect, it } from 'vitest'
import { MockEmbeddingModelV4 } from 'ai/test'
import { createEmbeddingClient } from './embeddings.ts'
import { LlmError } from './errors.ts'

const signal = new AbortController().signal

function model(values: number[][]) {
  return new MockEmbeddingModelV4({ doEmbed: async ({ values: input }) => ({ embeddings: input.map((text) => text === 'провод' ? values[0] ?? [] : values[1] ?? values[0] ?? []), usage: { tokens: 2 }, rawResponse: { headers: {} }, warnings: [] }) })
}

describe('EmbeddingClient', () => {
  it('keeps embedding order and returns finite non-zero vectors', async () => {
    const client = createEmbeddingClient({ model: model([[1, 0], [0, 1]]) })
    await expect(client.embed(['провод', 'шестерня'], signal)).resolves.toEqual([[1, 0], [0, 1]])
  })

  it.each([
    { vectors: [[1, Number.NaN], [1, 0]] },
    { vectors: [[1, Number.POSITIVE_INFINITY], [1, 0]] },
    { vectors: [[0, 0], [1, 0]] },
    { vectors: [[1], [1, 0]] },
    { vectors: [[], []] },
  ])('rejects invalid embedding response $vectors', async ({ vectors }) => {
    const client = createEmbeddingClient({ model: model(vectors) })
    await expect(client.embed(['провод', 'шестерня'], signal)).rejects.toBeInstanceOf(LlmError)
  })

  it('turns provider failures into a safe LLM error', async () => {
    const broken = new MockEmbeddingModelV4({ doEmbed: async () => { throw new Error('private provider detail') } })
    await expect(createEmbeddingClient({ model: broken }).embed(['вещь'], signal)).rejects.toBeInstanceOf(LlmError)
  })
})

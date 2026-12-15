import { describe, expect, it } from 'vitest'
import { MockLanguageModelV4 } from 'ai/test'
import { recognizeItems } from './recognize.ts'

const request = {
  photos: [{ data: new Uint8Array([1, 2, 3]), mediaType: 'image/jpeg' }],
  placeName: 'Коробка RC',
  hint: null,
  existingNames: [],
}

function modelReturning(value: unknown) {
  return new MockLanguageModelV4({
    doGenerate: async () => ({
      content: [{ type: 'text', text: JSON.stringify(value) }],
      finishReason: { unified: 'stop', raw: undefined },
      usage: {
        inputTokens: { total: 10, noCache: 10, cacheRead: undefined, cacheWrite: undefined },
        outputTokens: { total: 20, text: 20, reasoning: undefined },
      },
      warnings: [],
    }),
  })
}

const hangingModel = new MockLanguageModelV4({
  doGenerate: async ({ abortSignal }) => new Promise((_resolve, reject) => {
    abortSignal?.addEventListener('abort', () => reject(abortSignal.reason), { once: true })
  }),
})

describe('recognizeItems', () => {
  it('убирает повторы и уже сохранённые вещи', async () => {
    const model = modelReturning({
      items: [
        { name: 'Шестерня 18T', details: null },
        { name: ' шестерня 18t ', details: null },
        { name: 'Сервомашинка', details: 'MG90S' },
        { name: '  ', details: null },
      ],
    })
    const items = await recognizeItems(model, { ...request, existingNames: ['сервомашинка'] })
    expect(items).toEqual([{ name: 'Шестерня 18T', details: null }])
  })

  it('сообщает о неверном формате ответа', async () => {
    await expect(recognizeItems(modelReturning({ foo: 1 }), request)).rejects.toMatchObject({ kind: 'failed' })
  })

  it('сообщает о таймауте', async () => {
    await expect(recognizeItems(hangingModel, request, 20)).rejects.toMatchObject({ kind: 'timeout' })
  })
})

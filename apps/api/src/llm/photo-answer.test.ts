import { MockLanguageModelV4 } from 'ai/test'
import { expect, it } from 'vitest'
import { answerPhotoQuestion } from './photo-answer.ts'

it('передаёт модели ID и уверенность проверенных совпадений', async () => {
  const model = new MockLanguageModelV4({ doGenerate: async () => ({
    content: [{ type: 'text', text: 'Есть похожая запись.' }],
    finishReason: { unified: 'stop', raw: undefined },
    usage: { inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined }, outputTokens: { total: 1, text: 1, reasoning: undefined } }, warnings: [],
  }) })
  await answerPhotoQuestion(model, 'Где такой приёмник?', { id: 'candidate-id', name: 'Приёмник', details: 'P10F', photoIndexes: [0] }, [{
    place: { id: 8, name: 'Мастерская', location: 'Верхняя полка' }, photoIds: [],
    items: [{ id: 21, placeId: 8, name: 'Приёмник', details: 'P10F' }], confidence: 'possible',
  }], new AbortController().signal)
  const prompt = JSON.stringify(model.doGenerateCalls[0]?.prompt)
  expect(prompt).toContain('candidate-id')
  expect(prompt).toContain('itemId')
  expect(prompt).toContain('possible')
})

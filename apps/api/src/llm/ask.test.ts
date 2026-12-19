import { describe, expect, it } from 'vitest'
import { MockLanguageModelV4 } from 'ai/test'
import type { Item } from '@gde/contracts'
import { exactNameCandidate, filterMatches, findPlaces } from './ask.ts'

const inventory = [
  { id: 1, name: 'Первая коробка', location: 'шкаф', hint: null, items: [{ id: 10, placeId: 1, name: 'Шестерня', details: null }] },
  { id: 2, name: 'Вторая коробка', location: 'полка', hint: null, items: [{ id: 20, placeId: 2, name: 'Провод', details: null }] },
  { id: 3, name: 'Третья коробка', location: 'антресоль', hint: null, items: [] },
  { id: 4, name: 'Четвёртая коробка', location: 'кладовка', hint: null, items: [] },
]

describe('filterMatches', () => {
  it('отбрасывает чужие и несуществующие id', () => {
    expect(filterMatches([
      { placeId: 1, itemIds: [10, 20, 999], confidence: 'exact' },
      { placeId: 77, itemIds: [10], confidence: 'exact' },
    ], inventory)).toEqual([{ placeId: 1, itemIds: [10], confidence: 'exact' }])
  })

  it('понижает уверенность, если ни одна вещь не подтвердилась', () => {
    expect(filterMatches([{ placeId: 1, itemIds: [999], confidence: 'exact' }], inventory))
      .toEqual([{ placeId: 1, itemIds: [], confidence: 'possible' }])
  })

  it('объединяет повторы коробки и оставляет не больше трёх разных коробок', () => {
    expect(filterMatches([
      { placeId: 1, itemIds: [10], confidence: 'exact' },
      { placeId: 1, itemIds: [10, 999], confidence: 'possible' },
      { placeId: 2, itemIds: [20], confidence: 'possible' },
      { placeId: 3, itemIds: [], confidence: 'possible' },
      { placeId: 4, itemIds: [], confidence: 'possible' },
    ], inventory)).toEqual([
      { placeId: 1, itemIds: [10], confidence: 'exact' },
      { placeId: 2, itemIds: [20], confidence: 'possible' },
      { placeId: 3, itemIds: [], confidence: 'possible' },
    ])
  })
})

function modelReturning(value: unknown) {
  return new MockLanguageModelV4({
    doGenerate: async () => ({
      content: [{ type: 'text', text: JSON.stringify(value) }],
      finishReason: { unified: 'stop', raw: undefined },
      usage: { inputTokens: { total: 10, noCache: 10, cacheRead: undefined, cacheWrite: undefined }, outputTokens: { total: 20, text: 20, reasoning: undefined } },
      warnings: [],
    }),
  })
}

describe('cheap exact-name route', () => {
  it('only admits one unambiguous exact inventory name', () => {
    expect(exactNameCandidate('Где лежит Шестерня?', inventory)).toEqual({ placeId: 1, itemId: 10 })
    expect(exactNameCandidate('Где шестерня и провод?', inventory)).toBeUndefined()
    expect(exactNameCandidate('Где переходник?', inventory)).toBeUndefined()
    expect(exactNameCandidate('Где шестерня?', [...inventory, { ...inventory[0]!, id: 5, items: [{ id: 50, placeId: 5, name: 'Шестерня', details: null }] }])).toBeUndefined()
  })

  it('uses the economy model for an exact name and returns only the verified item', async () => {
    const primary = modelReturning({ matches: [] })
    const economy = modelReturning({ matches: [{ placeId: 1, itemIds: [10], confidence: 'exact' }, { placeId: 2, itemIds: [20], confidence: 'exact' }] })
    await expect(findPlaces(primary, 'Где шестерня?', inventory, undefined, economy)).resolves.toEqual([
      { placeId: 1, itemIds: [10], confidence: 'exact' },
    ])
    expect(economy.doGenerateCalls).toHaveLength(1)
    expect(primary.doGenerateCalls).toHaveLength(0)
  })

  it('falls back to the primary model when the economy answer misses the exact candidate', async () => {
    const primary = modelReturning({ matches: [{ placeId: 1, itemIds: [10], confidence: 'exact' }] })
    const economy = modelReturning({ matches: [] })
    await expect(findPlaces(primary, 'Где шестерня?', inventory, undefined, economy)).resolves.toEqual([
      { placeId: 1, itemIds: [10], confidence: 'exact' },
    ])
    expect(economy.doGenerateCalls).toHaveLength(1)
    expect(primary.doGenerateCalls).toHaveLength(1)
  })

  it('does not continue to the primary model after the overall request deadline aborts', async () => {
    const primary = modelReturning({ matches: [{ placeId: 1, itemIds: [10], confidence: 'exact' }] })
    const economy = modelReturning({ matches: [] })
    const signal = AbortSignal.abort(new DOMException('request deadline exceeded', 'TimeoutError'))

    await expect(findPlaces(primary, 'Где шестерня?', inventory, undefined, economy, signal))
      .rejects.toMatchObject({ kind: 'timeout' })
    expect(economy.doGenerateCalls).toHaveLength(0)
    expect(primary.doGenerateCalls).toHaveLength(0)
  })
})

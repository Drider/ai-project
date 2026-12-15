import { describe, expect, it } from 'vitest'
import type { Item } from '@gde/contracts'
import { filterMatches } from './ask.ts'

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

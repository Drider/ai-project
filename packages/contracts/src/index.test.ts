import { describe, expect, it } from 'vitest'
import { itemPatch, placeInput, placePatch, recognizeInput, storageStatus } from './index.ts'

describe('API contracts', () => {
  it('обрезает пробелы и не принимает пустое название', () => {
    expect(placeInput.parse({ name: ' Коробка RC ', location: 'шкаф', hint: null }).name).toBe('Коробка RC')
    expect(placeInput.safeParse({ name: '   ', location: 'шкаф', hint: null }).success).toBe(false)
  })

  it('не принимает пустую правку', () => {
    expect(itemPatch.safeParse({}).success).toBe(false)
    expect(placePatch.safeParse({}).success).toBe(false)
  })

  it('проверяет статус занятого места фотографиями', () => {
    expect(storageStatus.safeParse({ usedBytes: 12, warningAtBytes: 10, warning: true }).success).toBe(true)
  })

  it('ограничивает распознавание шестью фото', () => {
    expect(recognizeInput.safeParse({ photoIds: [1, 2, 3, 4, 5, 6, 7] }).success).toBe(false)
  })
})

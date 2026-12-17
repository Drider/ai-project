import { describe, expect, it } from 'vitest'
import { itemPatch, placeInput, placePatch, recognizeInput, storageStatus } from './index.ts'
import { assistantReply, conversationListPage, decideActionInput, pageQuery, sendMessageInput, toolInputSchemas, toolOutputSchemas } from './assistant.ts'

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

  it('не принимает аргументы изменения в решении по карточке', () => {
    expect(decideActionInput.safeParse({ decision: 'confirm', input: { name: 'Подмена' } }).success).toBe(false)
  })

  it('ограничивает сообщение и запрещает перенос через update_item', () => {
    expect(sendMessageInput.safeParse({ clientRequestId: '4a22cb40-7e08-4b9e-933b-31fefbb54a1c', text: 'x'.repeat(2000) }).success).toBe(true)
    expect(sendMessageInput.safeParse({ clientRequestId: '4a22cb40-7e08-4b9e-933b-31fefbb54a1c', text: 'x'.repeat(2001) }).success).toBe(false)
    expect(toolInputSchemas.update_item.safeParse({ itemId: 1, patch: { placeId: 2 } }).success).toBe(false)
  })

  it('проверяет лимиты списков, страниц и непустые patches', () => {
    const item = { name: 'Шестерня', details: null }
    expect(toolInputSchemas.add_items.safeParse({ placeId: 1, items: Array.from({ length: 100 }, () => item) }).success).toBe(true)
    expect(toolInputSchemas.add_items.safeParse({ placeId: 1, items: Array.from({ length: 101 }, () => item) }).success).toBe(false)
    expect(pageQuery.safeParse({ limit: 100 }).success).toBe(true)
    expect(pageQuery.safeParse({ limit: 101 }).success).toBe(false)
    expect(toolInputSchemas.update_place.safeParse({ placeId: 1, patch: {} }).success).toBe(false)
  })

  it('сохраняет cursor при чтении содержимого коробки', () => {
    expect(toolOutputSchemas.get_place.safeParse({
      place: { id: 1, name: 'Коробка', location: 'шкаф', hint: null, photoIds: [] },
      items: [{ id: 2, placeId: 1, name: 'Шестерня', details: null }],
      nextCursor: '2',
    }).success).toBe(true)
  })

  it('проверяет ответ списка диалогов', () => {
    expect(conversationListPage.safeParse({ items: [], nextCursor: null }).success).toBe(true)
  })

  it('ограничивает отказ от ответа: он не содержит ссылок на инвентарь', () => {
    expect(assistantReply.safeParse({ kind: 'unsupported', text: 'Не могу ответить.', sources: [] }).success).toBe(true)
    expect(assistantReply.safeParse({ kind: 'unsupported', text: 'Не могу ответить.', sources: [{ toolCallId: 'x', entity: 'item', entityId: 1, placeId: 1, match: 'direct' }] }).success).toBe(false)
  })
})

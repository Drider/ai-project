import { randomUUID } from 'node:crypto'
import { mountSuspended } from '@nuxt/test-utils/runtime'
import { useNuxtApp } from '#app'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises } from '@vue/test-utils'
import type { AskMatch, PhotoItemActionView } from '@gde/contracts'
import PhotoItemPreview from './PhotoItemPreview.vue'

const candidateId = randomUUID()
const photoIds = [randomUUID(), randomUUID()]
const searchId = randomUUID()
const image = new Blob(['image'], { type: 'image/jpeg' })

function pendingAction(): PhotoItemActionView {
  return {
    id: randomUUID(), type: 'create_photo_item', status: 'pending', createdAt: '2026-12-20T09:00:00.000Z', expiresAt: '2026-12-20T09:30:00.000Z',
    preview: { operation: 'create_photo_item', searchId, candidate: { id: candidateId, name: 'Приёмник', details: 'P10F' }, place: { id: 8, name: 'Мастерская', location: 'Шкаф' }, name: 'Приёмник', details: 'P10F', photoIds: [photoIds[0]] },
  }
}

describe('PhotoItemPreview', () => {
  beforeEach(() => {
    const { $api } = useNuxtApp()
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:item-photo-preview')
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined)
    vi.spyOn($api, 'listPlaces').mockResolvedValue([{ id: 8, name: 'Мастерская', location: 'Шкаф', hint: null, itemCount: 0, photoIds: [] }])
    vi.spyOn($api, 'loadPhotoSearchPhoto').mockResolvedValue(image)
    vi.spyOn($api, 'preparePhotoItemAction').mockResolvedValue(pendingAction())
  })

  afterEach(() => vi.restoreAllMocks())

  it('starts with no item photos selected and prepares only the photo the user checks', async () => {
    const { $api } = useNuxtApp()
    const wrapper = await mountSuspended(PhotoItemPreview, {
      props: {
        searchId,
        candidate: { id: candidateId, name: 'Приёмник', details: 'P10F', photoIndexes: [0, 1] },
        photoIds,
      },
    })
    await flushPromises()
    const choices = wrapper.findAll('input[type="checkbox"]')
    expect(choices).toHaveLength(2)
    expect(choices.every((choice) => !(choice.element as HTMLInputElement).checked)).toBe(true)

    await wrapper.get('select').setValue('8')
    await choices[0]!.setValue(true)
    await wrapper.get('button.photo-item-preview__primary').trigger('click')
    await flushPromises()

    expect($api.preparePhotoItemAction).toHaveBeenCalledWith(searchId, {
      candidateId, placeId: 8, name: 'Приёмник', details: 'P10F', photoIds: [photoIds[0]], clientRequestId: expect.any(String),
    }, undefined)
    expect(wrapper.text()).toContain('Каталог изменится только после подтверждения.')
    wrapper.unmount()
  })

  it('shows only the chat session confirmation after preparing a local preview', async () => {
    const wrapper = await mountSuspended(PhotoItemPreview, {
      props: {
        searchId, conversationId: 'conversation-1',
        candidate: { id: candidateId, name: 'Приёмник', details: 'P10F', photoIndexes: [0] },
        photoIds: [photoIds[0]!],
      },
    })
    await flushPromises()
    await wrapper.get('select').setValue('8')
    await wrapper.get('button.photo-item-preview__primary').trigger('click')
    await flushPromises()

    expect(wrapper.text()).toContain('Предпросмотр добавлен в диалог')
    expect(wrapper.text()).not.toContain('Каталог изменится только после подтверждения.')
    expect(wrapper.emitted('prepared')).toHaveLength(1)
    wrapper.unmount()
  })

  it('prepares an update for a selected existing result and keeps the previous note in the submitted text', async () => {
    const { $api } = useNuxtApp()
    vi.spyOn($api, 'loadItemPhoto').mockResolvedValue(image)
    const updateAction = pendingAction()
    updateAction.type = 'update_photo_item'
    updateAction.preview = {
      operation: 'update_photo_item', searchId,
      candidate: { id: candidateId, name: 'Приёмник', details: 'P10F', photoIndexes: [0] },
      place: { id: 8, name: 'Мастерская', location: 'Шкаф' },
      item: { id: 17, placeId: 8, name: 'Приёмник', details: 'Найдено в коробке', photoIds: [9] },
      changes: { details: 'Найдено в коробке; маркировка P10F' },
      after: { name: 'Приёмник', details: 'Найдено в коробке; маркировка P10F', photoCount: 2 },
      photoIds: [photoIds[0]], alreadyAttachedPhotoIds: [],
    }
    vi.mocked($api.preparePhotoItemAction).mockResolvedValue(updateAction)
    const matches: AskMatch[] = [{
      place: { id: 8, name: 'Мастерская', location: 'Шкаф' }, photoIds: [], confidence: 'exact',
      items: [{ id: 17, placeId: 8, name: 'Приёмник', details: 'Найдено в коробке', photoIds: [9] }],
    }]
    const wrapper = await mountSuspended(PhotoItemPreview, {
      props: { searchId, candidate: { id: candidateId, name: 'Приёмник', details: 'P10F', photoIndexes: [0] }, photoIds: [photoIds[0]!], matches },
    })
    await flushPromises()

    await wrapper.get('.photo-item-preview__link').trigger('click')
    await wrapper.get('select').setValue('17')
    await wrapper.get('button').trigger('click')
    await flushPromises()
    await wrapper.get('textarea').setValue('Найдено в коробке; маркировка P10F')
    await wrapper.get('input[type="checkbox"]').setValue(true)
    await wrapper.get('button.photo-item-preview__primary').trigger('click')
    await flushPromises()

    expect($api.preparePhotoItemAction).toHaveBeenCalledWith(searchId, {
      mode: 'update', candidateId, itemId: 17, details: 'Найдено в коробке; маркировка P10F', photoIds: [photoIds[0]], clientRequestId: expect.any(String),
    }, undefined)
    expect(wrapper.text()).toContain('Было: Найдено в коробке')
    expect(wrapper.text()).toContain('Станет: Найдено в коробке; маркировка P10F')
    wrapper.unmount()
  })

  it('lets a conflicted action retry with its previous name, details, and selected photo', async () => {
    const { $api } = useNuxtApp()
    vi.spyOn($api, 'getPhotoSearch').mockResolvedValue({ photoIds, candidates: [], selectedId: null } as never)
    const action = pendingAction()
    action.status = 'conflict'
    action.error = { code: 'action_conflict', message: 'Коробка изменилась.' }
    action.preview = {
      ...action.preview,
      candidate: { id: candidateId, name: 'Приёмник', details: 'P10F', photoIndexes: [0, 1] },
      photoIds: [photoIds[1]],
    }
    const wrapper = await mountSuspended(PhotoItemPreview, { props: { action } })
    await flushPromises()
    await wrapper.get('button.photo-item-preview__primary').trigger('click')
    await flushPromises()

    expect((wrapper.get('input').element as HTMLInputElement).value).toBe('Приёмник')
    expect((wrapper.findAll('input[type="checkbox"]')[1]!.element as HTMLInputElement).checked).toBe(true)
    expect((wrapper.get('textarea').element as HTMLTextAreaElement).value).toBe('P10F')
    expect((wrapper.get('select').element as HTMLSelectElement).value).toBe('8')
    wrapper.unmount()
  })

  it('shows the fresh moved record after an update conflict and keeps the fresh note on retry', async () => {
    const { $api } = useNuxtApp()
    vi.spyOn($api, 'getPhotoSearch').mockResolvedValue({ photoIds, candidates: [], selectedId: null } as never)
    vi.spyOn($api, 'loadItemPhoto').mockResolvedValue(image)
    const action = pendingAction()
    action.type = 'update_photo_item'
    action.status = 'conflict'
    action.preview = {
      operation: 'update_photo_item', searchId,
      candidate: { id: candidateId, name: 'Приёмник', details: 'P10F', photoIndexes: [0] },
      place: { id: 8, name: 'Старая коробка', location: 'Шкаф' },
      item: { id: 17, placeId: 8, name: 'Приёмник', details: 'Старая заметка', photoIds: [9] },
      changes: { name: 'Приёмник P10F' },
      after: { name: 'Приёмник P10F', details: 'Старая заметка', photoCount: 2 },
      photoIds: [photoIds[0]],
    }
    action.error = {
      code: 'action_conflict', message: 'Вещь перемещена.',
      current: { item: { id: 17, placeId: 9, name: 'Приёмник', details: 'Свежая заметка', photoIds: [10] }, place: { id: 9, name: 'Новая коробка', location: 'Полка' } },
    }
    const wrapper = await mountSuspended(PhotoItemPreview, { props: { action } })
    await flushPromises()

    expect(wrapper.text()).toContain('Новая коробка · Полка')
    expect(wrapper.text()).toContain('Было: Свежая заметка')
    await wrapper.get('button.photo-item-preview__primary').trigger('click')
    await flushPromises()

    expect((wrapper.findAll('textarea')[0]!.element as HTMLTextAreaElement).value).toBe('Свежая заметка')
    expect((wrapper.findAll('input')[0]!.element as HTMLInputElement).value).toBe('Приёмник P10F')
    await wrapper.get('button.photo-item-preview__primary').trigger('click')
    await flushPromises()
    expect($api.preparePhotoItemAction).toHaveBeenCalledWith(searchId, {
      mode: 'update', candidateId, itemId: 17, name: 'Приёмник P10F', photoIds: [photoIds[0]], clientRequestId: expect.any(String),
    }, undefined)
    wrapper.unmount()
  })

  it('does not retry a deleted item id and preserves the draft while choosing a fresh match', async () => {
    const { $api } = useNuxtApp()
    const freshSearch = {
      id: searchId, expiresAt: '2026-12-20T09:30:00.000Z', photoIds, candidates: [{ id: candidateId, name: 'Приёмник', details: 'P10F', photoIndexes: [0] }],
      state: 'results' as const, selectedId: candidateId, query: 'Приёмник P10F', question: null, answer: null, answerNeedsRefresh: false, answerSources: [],
      matches: [{ place: { id: 9, name: 'Актуальная коробка', location: 'Нижняя полка' }, photoIds: [], confidence: 'exact' as const, items: [{ id: 23, placeId: 9, name: 'Приёмник', details: 'Свежая заметка', photoIds: [] }] }],
    }
    vi.spyOn($api, 'getPhotoSearch').mockResolvedValue(freshSearch)
    const selectPhotoCandidate = vi.spyOn($api, 'selectPhotoCandidate').mockResolvedValue(freshSearch)
    const action = pendingAction()
    action.type = 'update_photo_item'
    action.status = 'conflict'
    action.preview = {
      operation: 'update_photo_item', searchId,
      candidate: { id: candidateId, name: 'Приёмник', details: 'P10F', photoIndexes: [0, 1] },
      place: { id: 8, name: 'Старая коробка', location: 'Шкаф' },
      item: { id: 17, placeId: 8, name: 'Приёмник', details: 'Старая заметка', photoIds: [] },
      changes: { name: 'Приёмник P10F', details: 'Черновик: маркировка P10F' },
      after: { name: 'Приёмник P10F', details: 'Черновик: маркировка P10F', photoCount: 1 }, photoIds: [photoIds[0]],
    }
    action.error = { code: 'action_conflict', message: 'Вещь удалена.', current: { item: null, place: null } }
    const wrapper = await mountSuspended(PhotoItemPreview, { props: { action } })
    await flushPromises()
    expect(wrapper.text()).toContain('Исходная вещь удалена')
    expect(wrapper.text()).not.toContain('Приёмник →')

    await wrapper.findAll('button').find((button) => button.text() === 'Исправить и подготовить заново')!.trigger('click')
    await flushPromises()
    expect(selectPhotoCandidate).toHaveBeenCalledWith(searchId, { candidateId, query: 'Приёмник P10F' })
    expect(wrapper.text()).toContain('удалена')
    expect(wrapper.text()).not.toContain('Старая коробка · Шкаф')
    await wrapper.get('select').setValue('23')
    await wrapper.findAll('button').find((button) => button.text() === 'Продолжить')!.trigger('click')
    await flushPromises()
    expect((wrapper.get('input').element as HTMLInputElement).value).toBe('Приёмник P10F')
    expect((wrapper.get('textarea').element as HTMLTextAreaElement).value).toBe('Черновик: маркировка P10F')
    expect((wrapper.get('input[type="checkbox"]').element as HTMLInputElement).checked).toBe(true)
    await wrapper.get('button.photo-item-preview__primary').trigger('click')
    await flushPromises()
    expect($api.preparePhotoItemAction).toHaveBeenCalledWith(searchId, {
      mode: 'update', candidateId, itemId: 23, name: 'Приёмник P10F', details: 'Черновик: маркировка P10F', photoIds: [photoIds[0]], clientRequestId: expect.any(String),
    }, undefined)
    wrapper.unmount()
  })

  it('keeps pasted overlong update text and blocks preview with field errors', async () => {
    const matches: AskMatch[] = [{
      place: { id: 8, name: 'Мастерская', location: 'Шкаф' }, photoIds: [], confidence: 'exact',
      items: [{ id: 17, placeId: 8, name: 'Приёмник', details: 'P10F', photoIds: [] }],
    }]
    const wrapper = await mountSuspended(PhotoItemPreview, {
      props: { searchId, candidate: { id: candidateId, name: 'Приёмник', details: 'P10F', photoIndexes: [] }, photoIds: [], matches },
    })
    await flushPromises()
    await wrapper.get('.photo-item-preview__link').trigger('click')
    await wrapper.get('select').setValue('17')
    await wrapper.findAll('button').find((button) => button.text() === 'Продолжить')!.trigger('click')
    await flushPromises()
    const longName = 'Н'.repeat(201)
    const longDetails = 'Д'.repeat(301)
    await wrapper.get('input').setValue(longName)
    await wrapper.get('textarea').setValue(longDetails)

    expect((wrapper.get('input').element as HTMLInputElement).value).toBe(longName)
    expect((wrapper.get('textarea').element as HTMLTextAreaElement).value).toBe(longDetails)
    expect(wrapper.text()).toContain('Название: не более 200 символов')
    expect(wrapper.text()).toContain('Детали: не более 300 символов')
    expect(wrapper.get('button.photo-item-preview__primary').attributes('disabled')).toBeDefined()
    wrapper.unmount()
  })

  it('shows a failed decision request on the prepared action card', async () => {
    const { $api } = useNuxtApp()
    vi.spyOn($api, 'decidePhotoItemAction').mockRejectedValue(new Error('offline'))
    const wrapper = await mountSuspended(PhotoItemPreview, {
      props: { searchId, candidate: { id: candidateId, name: 'Приёмник', details: 'P10F', photoIndexes: [0] }, photoIds: [photoIds[0]!] },
    })
    await flushPromises()
    await wrapper.get('select').setValue('8')
    await wrapper.get('button.photo-item-preview__primary').trigger('click')
    await flushPromises()
    await wrapper.get('button').trigger('click')
    await flushPromises()

    expect(wrapper.get('[role="alert"]').text()).toContain('Не удалось сохранить решение')
    wrapper.unmount()
  })
})

import { randomUUID } from 'node:crypto'
import { mountSuspended } from '@nuxt/test-utils/runtime'
import { useNuxtApp } from '#app'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises } from '@vue/test-utils'
import type { PhotoItemActionView } from '@gde/contracts'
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

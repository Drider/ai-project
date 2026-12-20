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
})

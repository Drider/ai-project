import { randomUUID } from 'node:crypto'
import { mountSuspended } from '@nuxt/test-utils/runtime'
import { useNuxtApp } from '#app'
import { describe, expect, it, vi } from 'vitest'
import { flushPromises } from '@vue/test-utils'
import type { ActionView, PhotoItemActionView } from '@gde/contracts'
import AssistantActionCard from './AssistantActionCard.vue'

function action(status: ActionView['status']): ActionView {
  return { id: randomUUID(), conversationId: randomUUID(), type: 'update_place', status, createdAt: '2026-01-01T00:00:00.000Z', expiresAt: '2026-01-01T00:30:00.000Z', preview: { operation: 'update_place', place: { id: 2, name: 'Старая', location: 'шкаф' }, changes: { name: 'Новая' }, after: { id: 2, name: 'Новая', location: 'шкаф', hint: null } }, ...(status === 'committed' ? { receipt: { operation: 'update_place', affectedEntities: [{ entity: 'place', id: 2 }], after: { name: 'Новая' } } } : {}) }
}

describe('AssistantActionCard', () => {
  it('shows before and after values and emits the selected confirmation', async () => {
    const proposal = action('pending')
    const wrapper = await mountSuspended(AssistantActionCard, { props: { action: proposal } })
    expect(wrapper.text()).toContain('Старая')
    expect(wrapper.text()).toContain('Новая')
    await wrapper.get('button.assistant-button--primary').trigger('click')
    expect(wrapper.emitted('decide')).toEqual([[proposal.id, 'confirm']])
    expect(wrapper.text()).toContain('Ждёт подтверждения')
  })

  it('shows receipt only after commit and offers no actions for terminal states', async () => {
    const committed = await mountSuspended(AssistantActionCard, { props: { action: action('committed') } })
    expect(committed.text()).toContain('Выполнено')
    expect(committed.text()).toContain('Сведения о месте хранения обновлены')
    expect(committed.findAll('button')).toHaveLength(0)
    for (const status of ['rejected', 'expired', 'conflict', 'failed'] as const) {
      const terminal = await mountSuspended(AssistantActionCard, { props: { action: action(status) } })
      expect(terminal.text()).not.toContain('Выполнено')
      expect(terminal.findAll('button')).toHaveLength(0)
    }
  })

  it('forwards a prepared photo update so the conversation can reload the new action', async () => {
    const { $api } = useNuxtApp()
    const photoId = randomUUID()
    const conversationId = randomUUID()
    const failed: PhotoItemActionView = {
      id: randomUUID(), conversationId, type: 'update_photo_item', status: 'conflict',
      createdAt: '2026-01-01T00:00:00.000Z', expiresAt: '2026-01-01T00:30:00.000Z',
      preview: {
        operation: 'update_photo_item', searchId: 'search', candidate: { id: 'candidate', name: 'Приёмник', details: 'P10F', photoIndexes: [0] },
        place: { id: 2, name: 'Коробка', location: 'Шкаф' },
        item: { id: 17, placeId: 2, name: 'Приёмник', details: null, photoIds: [] },
        changes: { name: 'Приёмник P10F' }, after: { name: 'Приёмник P10F', details: null, photoCount: 0 }, photoIds: [],
      },
      error: { code: 'action_conflict', message: 'Запись перемещена.', current: { item: { id: 17, placeId: 3, name: 'Приёмник', details: null, photoIds: [] }, place: { id: 3, name: 'Другая коробка', location: 'Полка' } } },
    }
    const prepared: PhotoItemActionView = {
      ...failed, id: randomUUID(), status: 'pending', error: undefined,
      preview: { ...failed.preview, place: { id: 3, name: 'Другая коробка', location: 'Полка' }, item: { id: 17, placeId: 3, name: 'Приёмник', details: null, photoIds: [] } },
    }
    vi.spyOn($api, 'getPhotoSearch').mockResolvedValue({ photoIds: [photoId] } as never)
    vi.spyOn($api, 'loadPhotoSearchPhoto').mockResolvedValue(new Blob(['image']))
    vi.spyOn($api, 'preparePhotoItemAction').mockResolvedValue(prepared)
    const wrapper = await mountSuspended(AssistantActionCard, { props: { action: failed } })

    await wrapper.findAll('button').find((button) => button.text() === 'Исправить и подготовить заново')!.trigger('click')
    await flushPromises()
    await wrapper.get('button.photo-item-preview__primary').trigger('click')
    await flushPromises()

    expect($api.preparePhotoItemAction).toHaveBeenCalledWith('search', {
      mode: 'update', candidateId: 'candidate', itemId: 17, name: 'Приёмник P10F', photoIds: [], clientRequestId: expect.any(String),
    }, conversationId)
    expect(wrapper.emitted('prepared')).toHaveLength(1)
    wrapper.unmount()
  })
})

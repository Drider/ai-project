import { randomUUID } from 'node:crypto'
import { mountSuspended } from '@nuxt/test-utils/runtime'
import { describe, expect, it } from 'vitest'
import type { ActionView } from '@gde/contracts'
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
})

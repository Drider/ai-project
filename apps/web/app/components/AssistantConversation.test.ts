import { randomUUID } from 'node:crypto'
import { mountSuspended } from '@nuxt/test-utils/runtime'
import { describe, expect, it } from 'vitest'
import type { AssistantSessionState } from '@gde/api-client'
import type { AssistantEvent, ActionView } from '@gde/contracts'
import AssistantConversation from './AssistantConversation.vue'

const id = randomUUID()
const action: ActionView = { id, conversationId: randomUUID(), type: 'create_place', status: 'pending', createdAt: '2026-01-01T00:00:00.000Z', expiresAt: '2026-01-01T00:30:00.000Z', preview: { operation: 'create_place', name: 'Стеллаж', location: 'гараж', hint: null } }
function state(): AssistantSessionState {
  const conversationId = randomUUID()
  const events: AssistantEvent[] = [
    { id: randomUUID(), sequence: 1, conversationId, createdAt: '2026-01-01T00:00:00.000Z', part: { type: 'assistant_reply', reply: { kind: 'answer', text: 'Возможно, шестерня лежит в мастерской.', sources: [{ toolCallId: 'search-1', entity: 'item', entityId: 7, placeId: 2, match: 'possible' }] } } },
    { id: randomUUID(), sequence: 2, conversationId, turnId: randomUUID(), createdAt: '2026-01-01T00:00:00.000Z', part: { type: 'action', actionId: action.id, state: action } },
  ]
  return { conversation: { id: conversationId, title: 'Проверка', createdAt: '', updatedAt: '', activeTurnId: null, pendingActionId: action.id }, events, earlierCursor: null, activeTurn: null, pendingAction: action, loading: false, loadingEarlier: false, sending: false, decidingActionId: null, error: null, optimisticMessage: null, selectingPhotoTurnId: null, acceptedPhotoMessageId: null }
}

describe('AssistantConversation', () => {
  it('shows possible source links and locks sending while confirmation is pending', async () => {
    const data = state()
    data.events.push(
      { id: randomUUID(), sequence: 3, conversationId: data.conversation!.id, turnId: randomUUID(), createdAt: '2026-01-01T00:00:00.000Z', part: { type: 'tool_result', toolCallId: 'search-1', outcome: { status: 'ok', data: { coverage: 'lexical_only', warnings: ['semantic_search_unavailable'] } } } },
      { id: randomUUID(), sequence: 4, conversationId: data.conversation!.id, turnId: randomUUID(), createdAt: '2026-01-01T00:00:00.000Z', part: { type: 'tool_result', toolCallId: 'read-1', outcome: { status: 'error', error: { code: 'not_found', message: 'Запись не найдена.', retryable: false } } } },
    )
    const wrapper = await mountSuspended(AssistantConversation, { props: { state: data } })
    expect(wrapper.text()).toContain('Возможное совпадение')
    expect(wrapper.find('a[href="/places/2"]').exists()).toBe(true)
    expect(wrapper.find('textarea').attributes('disabled')).toBeDefined()
    expect(wrapper.text()).toContain('Данные изменятся только после подтверждения.')
    expect(wrapper.text()).toContain('Результат основан на совпадении слов')
    expect(wrapper.text()).toContain('Запись не найдена.')
  })

  it('emits decisions without changing the server-owned action state', async () => {
    const wrapper = await mountSuspended(AssistantConversation, { props: { state: state() } })
    await wrapper.get('.assistant-action--pending button.assistant-button--primary').trigger('click')
    expect(wrapper.emitted('decide')).toEqual([[action.id, 'confirm']])
    expect(wrapper.find('.assistant-action--pending').exists()).toBe(true)
  })

  it('can send photos without text and rejects a fourth frame', async () => {
    const data = state()
    data.pendingAction = null
    data.conversation = { ...data.conversation!, pendingActionId: null }
    const wrapper = await mountSuspended(AssistantConversation, { props: { state: data } })
    const input = wrapper.get('input[type="file"]')
    const first = new File(['one'], 'one.jpg', { type: 'image/jpeg' })
    Object.defineProperty(input.element, 'files', { configurable: true, value: [first] })
    await input.trigger('change')
    await wrapper.get('form').trigger('submit')
    expect(wrapper.emitted('sendPhotos')).toEqual([['', [first]]])

    Object.defineProperty(input.element, 'files', { configurable: true, value: [first, first, first, first] })
    await input.trigger('change')
    expect(wrapper.text()).toContain('Можно отправить не более трёх снимков.')
  })

  it('lets the user choose a recognized target from the source turn', async () => {
    const data = state()
    data.pendingAction = null
    data.conversation = { ...data.conversation!, pendingActionId: null }
    const turnId = randomUUID()
    const candidateId = randomUUID()
    data.events = [{ id: randomUUID(), sequence: 1, conversationId: data.conversation!.id, turnId, createdAt: '', part: {
      type: 'photo_search', searchId: randomUUID(), photoIds: [], candidates: [{ id: candidateId, name: 'Приёмник P10F', details: null, photoIndexes: [0] }], state: 'choose', selectedId: null, query: null, question: null, answer: null, matches: [],
    } }]
    const wrapper = await mountSuspended(AssistantConversation, { props: { state: data } })
    await wrapper.get('.assistant-photo-search__choices button').trigger('click')
    expect(wrapper.emitted('selectPhotoCandidate')).toEqual([[turnId, candidateId]])
  })

  it('keeps the composer unchanged when camera capture is cancelled', async () => {
    const data = state()
    data.pendingAction = null
    data.conversation = { ...data.conversation!, pendingActionId: null }
    const wrapper = await mountSuspended(AssistantConversation, { props: { state: data, takePhoto: async () => null } })
    const camera = wrapper.findAll('button').find((button) => button.text() === 'Камера')
    expect(camera).toBeDefined()
    await camera!.trigger('click')
    expect(wrapper.find('.assistant-composer__photos img').exists()).toBe(false)
    expect(wrapper.emitted('sendPhotos')).toBeUndefined()
  })

  it('offers camera capture separately from multiple gallery selection', async () => {
    const data = state()
    data.pendingAction = null
    data.conversation = { ...data.conversation!, pendingActionId: null }
    const wrapper = await mountSuspended(AssistantConversation, { props: { state: data } })

    expect(wrapper.find('input[type="file"][multiple]').exists()).toBe(true)
    expect(wrapper.find('input[type="file"][capture="environment"]').exists()).toBe(true)
    expect(wrapper.text()).toContain('Камера')
  })

  it('offers retry for an interrupted photo message', async () => {
    const data = state()
    data.pendingAction = null
    data.conversation = { ...data.conversation!, pendingActionId: null }
    const turnId = randomUUID()
    data.events = [
      { id: randomUUID(), sequence: 1, conversationId: data.conversation.id, turnId, createdAt: '', part: { type: 'photo_message', searchId: randomUUID(), photoIds: [randomUUID()], text: 'Найди похожее', clientRequestId: randomUUID() } },
      { id: randomUUID(), sequence: 2, conversationId: data.conversation.id, turnId, createdAt: '', part: { type: 'notice', code: 'turn_interrupted', text: 'Сервер перезапустился.' } },
    ]
    const wrapper = await mountSuspended(AssistantConversation, { props: { state: data } })

    expect(wrapper.text()).toContain('Продолжить запрос')
  })
})

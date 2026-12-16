import { createAssistantSession } from '@gde/api-client'
import type { AssistantSessionState } from '@gde/api-client'

export function useAssistant(conversationId: string) {
  const { $api } = useNuxtApp()
  const state = shallowRef<AssistantSessionState | null>(null)
  const session = createAssistantSession($api)
  const unsubscribe = session.subscribe((next) => { state.value = next })
  let removeVisibility: (() => void) | null = null

  onMounted(() => {
    void session.open(conversationId)
    const updateVisibility = () => session.setActive(!document.hidden)
    document.addEventListener('visibilitychange', updateVisibility)
    removeVisibility = () => document.removeEventListener('visibilitychange', updateVisibility)
    updateVisibility()
  })
  onBeforeUnmount(() => { removeVisibility?.(); unsubscribe(); session.dispose() })

  return {
    state,
    refresh: () => session.refresh(),
    loadEarlier: () => session.loadEarlier(),
    send: (text: string) => session.send(text),
    decide: (actionId: string, decision: 'confirm' | 'reject') => session.decide(actionId, decision),
    retryInterrupted: () => session.retryInterrupted(),
  }
}

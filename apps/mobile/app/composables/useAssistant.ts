import { App } from '@capacitor/app'
import { Capacitor, type PluginListenerHandle } from '@capacitor/core'
import { createAssistantSession } from '@gde/api-client'
import type { AssistantSessionState } from '@gde/api-client'

export function useAssistant(conversationId: string) {
  const { $api } = useNuxtApp()
  const state = shallowRef<AssistantSessionState | null>(null)
  const session = createAssistantSession($api)
  const unsubscribe = session.subscribe((next) => { state.value = next })
  let appListener: PluginListenerHandle | null = null
  let removeVisibility: (() => void) | null = null
  let disposed = false

  onMounted(async () => {
    void session.open(conversationId)
    const updateVisibility = () => session.setActive(!document.hidden)
    document.addEventListener('visibilitychange', updateVisibility)
    removeVisibility = () => document.removeEventListener('visibilitychange', updateVisibility)
    updateVisibility()
    if (Capacitor.isNativePlatform()) {
      try {
        const listener = await App.addListener('appStateChange', ({ isActive }) => session.setActive(isActive))
        if (disposed) await listener.remove()
        else appListener = listener
      }
      catch { /* The listener is available only in the native Capacitor runtime. */ }
    }
  })
  onBeforeUnmount(() => { disposed = true; removeVisibility?.(); unsubscribe(); session.dispose(); void appListener?.remove() })

  return {
    state,
    refresh: () => session.refresh(),
    loadEarlier: () => session.loadEarlier(),
    send: (text: string) => session.send(text),
    sendPhotos: (text: string, photos: Blob[]) => session.sendPhotos(text, photos),
    selectPhotoCandidate: (sourceTurnId: string, candidateId: string) => session.selectPhotoCandidate(sourceTurnId, candidateId),
    decide: (actionId: string, decision: 'confirm' | 'reject') => session.decide(actionId, decision),
    retryInterrupted: () => session.retryInterrupted(),
  }
}

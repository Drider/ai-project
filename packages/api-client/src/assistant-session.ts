import type { AssistantActionView, AssistantEvent, ConversationPage, ConversationSummary, TurnView } from '@gde/contracts'
import type { ApiClient, ApiRequestError } from './index.ts'

export interface AssistantSessionState {
  conversation: ConversationSummary | null
  events: AssistantEvent[]
  earlierCursor: string | null
  activeTurn: TurnView | null
  pendingAction: AssistantActionView | null
  loading: boolean
  loadingEarlier: boolean
  sending: boolean
  decidingActionId: string | null
  error: string | null
  optimisticMessage: { clientRequestId: string; text: string } | null
  selectingPhotoTurnId: string | null
  acceptedPhotoMessageId: string | null
}

export interface AssistantScheduler {
  setTimeout(callback: () => void, delayMs: number): unknown
  clearTimeout(handle: unknown): void
}
export interface AssistantSessionOptions {
  uuid?: () => string
  scheduler?: AssistantScheduler
  pollIntervalMs?: number
}
export interface AssistantSession {
  readonly state: AssistantSessionState
  open(id: string): Promise<void>
  refresh(): Promise<void>
  loadEarlier(): Promise<void>
  send(text: string): Promise<void>
  sendPhotos(text: string, photos: Blob[]): Promise<void>
  selectPhotoCandidate(sourceTurnId: string, candidateId: string): Promise<void>
  decide(actionId: string, decision: 'confirm' | 'reject'): Promise<void>
  retryInterrupted(): Promise<void>
  setActive(active: boolean): void
  subscribe(listener: (state: AssistantSessionState) => void): () => void
  dispose(): void
}

const defaultScheduler: AssistantScheduler = {
  setTimeout: (callback, delayMs) => globalThis.setTimeout(callback, delayMs),
  clearTimeout: (handle) => globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>),
}
const emptyState = (): AssistantSessionState => ({ conversation: null, events: [], earlierCursor: null, activeTurn: null, pendingAction: null, loading: false, loadingEarlier: false, sending: false, decidingActionId: null, error: null, optimisticMessage: null, selectingPhotoTurnId: null, acceptedPhotoMessageId: null })

function mergeEvents(current: AssistantEvent[], incoming: AssistantEvent[]): AssistantEvent[] {
  const byId = new Map(current.map((event) => [event.id, event]))
  for (const event of incoming) byId.set(event.id, event)
  return [...byId.values()].sort((a, b) => a.sequence - b.sequence || a.id.localeCompare(b.id))
}
function messageOf(error: unknown): string { return error instanceof Error ? error.message : 'Не удалось обновить диалог.' }
function isNetworkError(error: unknown): boolean { return (error as ApiRequestError | undefined)?.code === 'network' }
function retryableTurn(turn: TurnView | null): boolean { return turn?.status === 'queued' || turn?.status === 'running' }

export function createAssistantSession(client: ApiClient, options: AssistantSessionOptions = {}): AssistantSession {
  const scheduler = options.scheduler ?? defaultScheduler
  const pollIntervalMs = options.pollIntervalMs ?? 2_000
  const uuid = options.uuid ?? (() => globalThis.crypto.randomUUID())
  let state = emptyState()
  let generation = 0
  let active = true
  let disposed = false
  let pollHandle: unknown = null
  let pendingSend: { clientRequestId: string; text: string } | null = null
  let pendingPhotoSend: { clientRequestId: string; text: string; photos: Blob[] } | null = null
  let pendingInterruptedPhotoSend: { conversationId: string; sourceTurnId: string; clientRequestId: string; text: string } | null = null
  let interruptedPhotoRetryInFlight = false
  let pendingPhotoSelection: { clientRequestId: string; sourceTurnId: string; candidateId: string } | null = null
  let photoSelectionInFlightTurnId: string | null = null
  const listeners = new Set<(state: AssistantSessionState) => void>()

  const emit = () => { for (const listener of listeners) listener(state) }
  const update = (patch: Partial<AssistantSessionState>) => { state = { ...state, ...patch }; emit() }
  const clearPoll = () => { if (pollHandle !== null) scheduler.clearTimeout(pollHandle); pollHandle = null }
  const turnAndActionState = () => ({ activeTurnId: state.activeTurn?.id ?? null, pendingActionId: state.pendingAction?.id ?? null })
  const schedulePoll = () => {
    clearPoll()
    if (!active || disposed || !state.conversation || !retryableTurn(state.activeTurn)) return
    pollHandle = scheduler.setTimeout(() => { pollHandle = null; void refresh() }, pollIntervalMs)
  }

  async function loadConversation(id: string, token: number): Promise<void> {
    const page = await client.getConversation(id, { limit: 100 })
    if (disposed || token !== generation) return
    state = { ...state, conversation: page.conversation, events: mergeEvents([], page.events), earlierCursor: page.nextCursor, activeTurn: page.activeTurn, pendingAction: page.pendingAction, loading: false, error: null }
    emit()
    if (retryableTurn(page.activeTurn)) schedulePoll()
  }

  async function refresh(): Promise<void> {
    const conversationId = state.conversation?.id
    if (!conversationId || disposed) return
    const token = generation
    const afterSequence = state.events.at(-1)?.sequence ?? 0
    update({ loading: true, error: null })
    try {
      let page = await client.getConversation(conversationId, { afterSequence, limit: 100 })
      if (token !== generation || disposed) return
      let incoming = [...page.events]
      let cursor = page.nextCursor
      while (cursor) {
        const next = await client.getConversation(conversationId, { cursor, limit: 100 })
        if (token !== generation || disposed) return
        incoming.push(...next.events)
        page = next
        cursor = next.nextCursor
      }
      const merged = mergeEvents(state.events, incoming)
      let optimisticMessage = state.optimisticMessage
      if (optimisticMessage && merged.some((event) => event.part.type === 'user_message' && event.part.clientRequestId === optimisticMessage!.clientRequestId)) optimisticMessage = null
      let acceptedPhotoMessageId = state.acceptedPhotoMessageId
      if (pendingPhotoSend && merged.some((event) => event.part.type === 'photo_message' && event.part.clientRequestId === pendingPhotoSend!.clientRequestId)) {
        acceptedPhotoMessageId = pendingPhotoSend.clientRequestId
        if (pendingInterruptedPhotoSend?.clientRequestId === pendingPhotoSend.clientRequestId) pendingInterruptedPhotoSend = null
        pendingPhotoSend = null
      }
      if (pendingPhotoSelection && merged.some((event) => event.part.type === 'photo_selection' && event.part.clientRequestId === pendingPhotoSelection!.clientRequestId)) pendingPhotoSelection = null
      state = { ...state, events: merged, activeTurn: page.activeTurn, pendingAction: page.pendingAction, optimisticMessage, selectingPhotoTurnId: photoSelectionInFlightTurnId, acceptedPhotoMessageId, loading: false, error: null }
      emit()
      schedulePoll()
    } catch (error) {
      if (token !== generation || disposed) return
      update({ loading: false, error: messageOf(error) })
      schedulePoll()
    }
  }

  return {
    get state() { return state },
    async open(id) {
      if (disposed) return
      generation++
      const token = generation
      clearPoll()
      pendingSend = null
      pendingPhotoSend = null
      pendingInterruptedPhotoSend = null
      pendingPhotoSelection = null
      photoSelectionInFlightTurnId = null
      state = { ...emptyState(), loading: true }
      emit()
      try { await loadConversation(id, token) }
      catch (error) { if (token === generation && !disposed) update({ loading: false, error: messageOf(error) }) }
    },
    refresh,
    async loadEarlier() {
      const conversationId = state.conversation?.id
      const cursor = state.earlierCursor
      if (!conversationId || !cursor || state.loadingEarlier || disposed) return
      const token = generation
      update({ loadingEarlier: true, error: null })
      try {
        const page = await client.getConversation(conversationId, { cursor, limit: 100 })
        if (token !== generation || disposed) return
        update({ events: mergeEvents(state.events, page.events), earlierCursor: page.nextCursor, loadingEarlier: false })
      } catch (error) { if (token === generation && !disposed) update({ loadingEarlier: false, error: messageOf(error) }) }
    },
    async send(rawText) {
      const text = rawText.trim()
      const conversationId = state.conversation?.id
      if (!conversationId || !text || disposed || state.sending) return
      if (state.pendingAction) { update({ error: 'Сначала подтвердите или отклоните подготовленное изменение.' }); return }
      if (retryableTurn(state.activeTurn)) { update({ error: 'Предыдущий запрос ещё обрабатывается.' }); return }
      const request = pendingSend?.text === text ? pendingSend : { clientRequestId: uuid(), text }
      pendingSend = request
      const token = generation
      update({ sending: true, error: null, optimisticMessage: { ...request } })
      try {
        const turn = await client.sendMessage(conversationId, request)
        if (token !== generation || disposed) return
        pendingSend = null
        update({ activeTurn: retryableTurn(turn) ? turn : state.activeTurn, sending: false })
        await refresh()
      } catch (error) {
        if (token !== generation || disposed) return
        if (!isNetworkError(error)) { pendingSend = null; update({ optimisticMessage: null }) }
        update({ sending: false, error: messageOf(error) })
      }
    },
    async sendPhotos(rawText, photos) {
      const text = rawText.trim()
      const conversationId = state.conversation?.id
      if (!conversationId || photos.length < 1 || photos.length > 3 || disposed || state.sending) return
      if (state.pendingAction) { update({ error: 'Сначала подтвердите или отклоните подготовленное изменение.' }); return }
      if (retryableTurn(state.activeTurn)) { update({ error: 'Предыдущий запрос ещё обрабатывается.' }); return }
      const samePhotos = pendingPhotoSend?.photos.length === photos.length && pendingPhotoSend.photos.every((photo, index) => photo === photos[index])
      const request = pendingPhotoSend && pendingPhotoSend.text === text && samePhotos
        ? pendingPhotoSend
        : { clientRequestId: uuid(), text, photos: [...photos] }
      pendingPhotoSend = request
      const token = generation
      update({ sending: true, error: null, optimisticMessage: null, acceptedPhotoMessageId: null })
      try {
        const turn = await client.sendPhotoMessage(conversationId, request)
        if (token !== generation || disposed) return
        if (pendingInterruptedPhotoSend?.clientRequestId === request.clientRequestId) pendingInterruptedPhotoSend = null
        pendingPhotoSend = null
        update({ activeTurn: retryableTurn(turn) ? turn : state.activeTurn, sending: false, acceptedPhotoMessageId: request.clientRequestId })
        await refresh()
      } catch (error) {
        if (token !== generation || disposed) return
        if (!isNetworkError(error)) pendingPhotoSend = null
        update({ sending: false, error: messageOf(error) })
        if (isNetworkError(error)) await refresh()
      }
    },
    async selectPhotoCandidate(sourceTurnId, candidateId) {
      const conversationId = state.conversation?.id
      const sameSelection = pendingPhotoSelection?.sourceTurnId === sourceTurnId && pendingPhotoSelection.candidateId === candidateId
      if (!conversationId || disposed || state.sending || photoSelectionInFlightTurnId || retryableTurn(state.activeTurn) || state.pendingAction) return
      const request = sameSelection ? pendingPhotoSelection! : { clientRequestId: uuid(), sourceTurnId, candidateId }
      pendingPhotoSelection = request
      const token = generation
      photoSelectionInFlightTurnId = sourceTurnId
      update({ selectingPhotoTurnId: sourceTurnId, error: null })
      try {
        const turn = await client.selectAssistantPhotoCandidate(conversationId, sourceTurnId, { clientRequestId: request.clientRequestId, candidateId })
        if (token !== generation || disposed) return
        pendingPhotoSelection = null
        update({ selectingPhotoTurnId: null, activeTurn: retryableTurn(turn) ? turn : state.activeTurn })
        await refresh()
      } catch (error) {
        if (token !== generation || disposed) return
        if (!isNetworkError(error)) pendingPhotoSelection = null
        update({ error: messageOf(error) })
      } finally {
        if (token === generation && !disposed) {
          photoSelectionInFlightTurnId = null
          update({ selectingPhotoTurnId: null })
        }
      }
    },
    async decide(actionId, decision) {
      const conversationId = state.conversation?.id
      if (!conversationId || disposed || state.decidingActionId || state.pendingAction?.id !== actionId || state.pendingAction.status !== 'pending') return
      const token = generation
      update({ decidingActionId: actionId, error: null })
      try {
        const action = await client.decideAction(conversationId, actionId, decision)
        if (token !== generation || disposed) return
        update({ pendingAction: action.status === 'pending' ? action : null, decidingActionId: null })
        await refresh()
      } catch (error) {
        if (token !== generation || disposed) return
        if (isNetworkError(error)) {
          try {
            const latest = await client.getAction(conversationId, actionId)
            if (token === generation && !disposed) {
              update({ pendingAction: latest.status === 'pending' ? latest : null })
              await refresh()
            }
          } catch { /* Keep the last server-confirmed state and surface the transport error. */ }
        }
        update({ decidingActionId: null, error: messageOf(error) })
      }
    },
    async retryInterrupted() {
      const conversationId = state.conversation?.id
      const stateAtStart = turnAndActionState()
      if (!conversationId || disposed || state.sending || state.pendingAction || retryableTurn(state.activeTurn) || interruptedPhotoRetryInFlight) return
      const interrupted = [...state.events].reverse().find((event) => event.part.type === 'notice' && event.part.code === 'turn_interrupted')
      if (!interrupted?.turnId) return
      const original = state.events.find((event) => event.turnId === interrupted.turnId && (event.part.type === 'user_message' || event.part.type === 'photo_message'))
      if (!original) return
      pendingSend = null
      if (original.part.type === 'user_message') {
        pendingPhotoSend = null
        pendingInterruptedPhotoSend = null
        await this.send(original.part.text)
      }
      else if (original.part.type === 'photo_message') {
        interruptedPhotoRetryInFlight = true
        const retry = pendingInterruptedPhotoSend?.conversationId === conversationId && pendingInterruptedPhotoSend.sourceTurnId === interrupted.turnId
          ? pendingInterruptedPhotoSend
          : (() => {
              const nextId = uuid()
              const clientRequestId = nextId === original.part.clientRequestId
                ? `${nextId.slice(0, -1)}${nextId.endsWith('0') ? '1' : '0'}`
                : nextId
              return { conversationId, sourceTurnId: interrupted.turnId!, clientRequestId, text: original.part.text }
            })()
        pendingInterruptedPhotoSend = retry
        const token = generation
        const lastSequence = state.events.at(-1)?.sequence ?? 0
        let photos: Blob[]
        try {
          try { photos = await Promise.all(original.part.photoIds.map((photoId) => client.loadConversationPhoto(original.conversationId, photoId))) }
          catch {
            if (token === generation && !disposed) update({ error: 'Не удалось загрузить исходные снимки. Проверьте вложения и повторите отправку.' })
            return
          }
          if (token !== generation || disposed) return
          const currentState = turnAndActionState()
          if (state.conversation?.id !== conversationId || (state.events.at(-1)?.sequence ?? 0) !== lastSequence
            || currentState.activeTurnId !== stateAtStart.activeTurnId || currentState.pendingActionId !== stateAtStart.pendingActionId
            || !state.events.some((event) => event.id === original.id)) {
            update({ error: 'Диалог изменился во время загрузки снимков. Обновите его и проверьте последний ход.' })
            return
          }
          pendingPhotoSend = { clientRequestId: retry.clientRequestId, text: retry.text, photos }
          await this.sendPhotos(original.part.text, photos)
        } finally {
          interruptedPhotoRetryInFlight = false
        }
      }
    },
    setActive(value) {
      if (disposed || active === value) return
      active = value
      if (!active) clearPoll()
      else void refresh()
    },
    subscribe(listener) { listeners.add(listener); listener(state); return () => listeners.delete(listener) },
    dispose() { if (disposed) return; disposed = true; generation++; clearPoll(); listeners.clear(); pendingSend = null; pendingPhotoSend = null; pendingInterruptedPhotoSend = null; pendingPhotoSelection = null; photoSelectionInFlightTurnId = null },
  }
}

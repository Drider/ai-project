import { hc } from 'hono/client'
import { apiError } from '@gde/contracts'
import type {
  ApiError,
  AskMatch,
  AppearanceSettings,
  Item,
  ItemInput,
  ItemPatch,
  ItemInput as RecognizeItemInput,
  PlaceDetails,
  PlaceInput,
  PlacePatch,
  PlaceSummary,
  StorageStatus,
  Theme,
  ConversationListPage,
  ConversationPage,
  ConversationSummary,
  TurnView,
  AssistantActionView,
  PhotoItemActionView,
  AssistantStatus,
  SendMessageInput,
  AssistantPhotoSelectionInput,
  PhotoSearchSelection,
  PhotoSearchView,
  PhotoSearchContinueResult,
  PhotoItemActionInput,
} from '@gde/contracts'
import { appearanceSettings, assistantActionView, assistantStatus, conversationListPage, conversationPage, conversationSummary, photoItemActionView, photoSearchContinueResult, photoSearchView, turnView } from '@gde/contracts'
import type { AppType } from '@gde/api/app'

export { removeItemById, removePhotoFromItemById, replaceItemById } from './item-state.ts'
export { selectRecentPhotoIds } from './photo-selection.ts'
export { createAssistantSession } from './assistant-session.ts'
export type { AssistantSession, AssistantSessionOptions, AssistantSessionState, AssistantScheduler } from './assistant-session.ts'
export { createThemeSession } from './theme-session.ts'
export type { ThemeSession, ThemeState } from './theme-session.ts'

export interface ApiClientOptions {
  baseUrl: string
  getToken: () => string | null
  onUnauthorized: () => void
  fetch?: typeof fetch
}

export class ApiRequestError extends Error {
  readonly code: ApiError['error'] | 'network'

  constructor(code: ApiError['error'] | 'network', message: string, cause?: unknown) {
    super(message, { cause })
    this.name = 'ApiRequestError'
    this.code = code
  }
}

export interface ApiClient {
  getAppearance(): Promise<AppearanceSettings>
  setAppearance(theme: Theme): Promise<AppearanceSettings>
  listPlaces(): Promise<PlaceSummary[]>
  getStorageStatus(): Promise<StorageStatus>
  getPlace(id: number): Promise<PlaceDetails>
  createPlace(input: PlaceInput): Promise<PlaceDetails>
  updatePlace(id: number, patch: PlacePatch): Promise<PlaceDetails>
  deletePlace(id: number): Promise<void>
  uploadPhoto(placeId: number, photo: Blob): Promise<number>
  loadPhoto(id: number): Promise<Blob>
  deletePhoto(id: number): Promise<void>
  recognize(placeId: number, photoIds: number[]): Promise<RecognizeItemInput[]>
  addItems(placeId: number, items: ItemInput[]): Promise<Item[]>
  updateItem(id: number, patch: ItemPatch): Promise<Item>
  deleteItem(id: number): Promise<void>
  ask(question: string): Promise<AskMatch[]>
  startPhotoSearch(clientRequestId: string, photos: Blob[], question?: string): Promise<PhotoSearchView>
  getPhotoSearch(id: string): Promise<PhotoSearchView>
  selectPhotoCandidate(id: string, input: PhotoSearchSelection): Promise<PhotoSearchView>
  loadPhotoSearchPhoto(id: string, photoId: string): Promise<Blob>
  continuePhotoSearch(id: string): Promise<PhotoSearchContinueResult>
  getAssistantStatus(): Promise<AssistantStatus>
  createConversation(): Promise<ConversationSummary>
  deleteConversation(id: string): Promise<void>
  listConversations(page?: { cursor?: string; limit?: number }): Promise<ConversationListPage>
  getConversation(id: string, page?: { cursor?: string; limit?: number; afterSequence?: number }): Promise<ConversationPage>
  loadConversationPhoto(conversationId: string, photoId: string): Promise<Blob>
  sendMessage(id: string, input: SendMessageInput): Promise<TurnView>
  sendPhotoMessage(id: string, input: { clientRequestId: string; text: string; photos: Blob[] }): Promise<TurnView>
  selectAssistantPhotoCandidate(id: string, sourceTurnId: string, input: AssistantPhotoSelectionInput): Promise<TurnView>
  getTurn(conversationId: string, turnId: string): Promise<TurnView>
  getAction(conversationId: string, actionId: string): Promise<AssistantActionView>
  decideAction(conversationId: string, actionId: string, decision: 'confirm' | 'reject'): Promise<AssistantActionView>
  preparePhotoItemAction(searchId: string, input: PhotoItemActionInput, conversationId?: string): Promise<PhotoItemActionView>
  decidePhotoItemAction(actionId: string, decision: 'confirm' | 'reject', conversationId?: string): Promise<PhotoItemActionView>
  getPhotoItemAction(actionId: string, conversationId?: string): Promise<PhotoItemActionView>
  loadItemPhoto(itemId: number, photoId: number): Promise<Blob>
  uploadItemPhoto(itemId: number, photo: Blob): Promise<Item>
  deleteItemPhoto(itemId: number, photoId: number): Promise<void>
}

export function createApiClient(options: ApiClientOptions): ApiClient {
  const fetcher = options.fetch ?? globalThis.fetch
  const baseUrl = options.baseUrl.replace(/\/+$/u, '')

  const authorizedFetch: typeof fetch = (input, init) => {
    const headers = new Headers(init?.headers)
    headers.set('Authorization', `Bearer ${options.getToken() ?? ''}`)
    return fetcher(input, { ...init, headers })
  }
  const rpc = hc<AppType>(baseUrl, { fetch: authorizedFetch })

  async function responseFrom(run: () => Promise<Response>): Promise<Response> {
    try {
      return await run()
    } catch (cause) {
      throw new ApiRequestError('network', 'Нет связи с сервером. Проверьте интернет.', cause)
    }
  }

  async function responseError(response: Response): Promise<ApiRequestError> {
    let payload: unknown
    try {
      payload = await response.json()
    } catch {
      payload = null
    }

    const parsed = apiError.safeParse(payload)
    if (parsed.success) {
      if (parsed.data.error === 'unauthorized') options.onUnauthorized()
      return new ApiRequestError(parsed.data.error, parsed.data.message)
    }

    if (response.status === 401) options.onUnauthorized()
    return new ApiRequestError('internal', 'Не удалось обработать ответ сервера.')
  }

  async function json<T>(run: () => Promise<Response>): Promise<T> {
    const response = await responseFrom(run)
    if (!response.ok) throw await responseError(response)
    try {
      return await response.json() as T
    } catch (cause) {
      throw new ApiRequestError('internal', 'Не удалось обработать ответ сервера.', cause)
    }
  }

  async function validated<T>(run: () => Promise<Response>, schema: { safeParse(value: unknown): { success: true; data: T } | { success: false } }): Promise<T> {
    const value = await json<unknown>(run)
    const parsed = schema.safeParse(value)
    if (!parsed.success) throw new ApiRequestError('internal', 'Не удалось обработать ответ сервера.')
    return parsed.data
  }

  function queryString(values?: Record<string, string | number | undefined>): string {
    const params = new URLSearchParams()
    for (const [key, value] of Object.entries(values ?? {})) if (value !== undefined) params.set(key, String(value))
    const query = params.toString()
    return query ? `?${query}` : ''
  }

  async function empty(run: () => Promise<Response>): Promise<void> {
    const response = await responseFrom(run)
    if (!response.ok) throw await responseError(response)
  }

  async function blob(run: () => Promise<Response>): Promise<Blob> {
    const response = await responseFrom(run)
    if (!response.ok) throw await responseError(response)
    try {
      return await response.blob()
    } catch (cause) {
      throw new ApiRequestError('internal', 'Не удалось обработать ответ сервера.', cause)
    }
  }

  return {
    getAppearance: () => validated(() => authorizedFetch(`${baseUrl}/api/settings/appearance`, { cache: 'no-store' }), appearanceSettings),

    setAppearance: (theme) => validated(() => authorizedFetch(`${baseUrl}/api/settings/appearance`, {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ theme }), cache: 'no-store',
    }), appearanceSettings),

    listPlaces: () => json(() => rpc.api.places.$get()),

    getStorageStatus: () => json(() => rpc.api.storage.$get()),

    getPlace: (id) => json(() => rpc.api.places[':id'].$get({ param: { id: String(id) } })),

    createPlace: (input) => json(() => rpc.api.places.$post({ json: input })),

    updatePlace: (id, patch) => json(() => rpc.api.places[':id'].$patch({
      param: { id: String(id) },
      json: patch,
    })),

    deletePlace: (id) => empty(() => rpc.api.places[':id'].$delete({ param: { id: String(id) } })),

    async uploadPhoto(placeId, photo) {
      const form = new FormData()
      form.set('file', photo)
      const response = await json<{ id: number }>(() => authorizedFetch(`${baseUrl}/api/places/${placeId}/photos`, {
        method: 'POST',
        body: form,
      }))
      return response.id
    },

    loadPhoto: (id) => blob(() => authorizedFetch(`${baseUrl}/api/photos/${id}/file`)),

    deletePhoto: (id) => empty(() => rpc.api.photos[':id'].$delete({ param: { id: String(id) } })),

    recognize: async (placeId, photoIds) => (await json<{ items: RecognizeItemInput[] }>(() => rpc.api.places[':id'].recognize.$post({
      param: { id: String(placeId) },
      json: { photoIds },
    }))).items,

    addItems: (placeId, items) => json(() => rpc.api.places[':id'].items.$post({
      param: { id: String(placeId) },
      json: { items },
    })),

    updateItem: (id, patch) => json(() => rpc.api.items[':id'].$patch({
      param: { id: String(id) },
      json: patch,
    })),

    deleteItem: (id) => empty(() => rpc.api.items[':id'].$delete({ param: { id: String(id) } })),

    ask: async (question) => (await json<{ matches: AskMatch[] }>(() => rpc.api.ask.$post({ json: { question } }))).matches,

    startPhotoSearch(clientRequestId, photos, question) {
      const form = new FormData()
      form.set('clientRequestId', clientRequestId)
      photos.forEach((photo) => form.append('photos', photo))
      if (question?.trim()) form.set('question', question.trim())
      return validated(() => authorizedFetch(`${baseUrl}/api/photo-searches`, { method: 'POST', body: form, cache: 'no-store' }), photoSearchView)
    },

    getPhotoSearch: (id) => validated(() => authorizedFetch(`${baseUrl}/api/photo-searches/${encodeURIComponent(id)}`, { cache: 'no-store' }), photoSearchView),

    selectPhotoCandidate: (id, input) => validated(() => authorizedFetch(`${baseUrl}/api/photo-searches/${encodeURIComponent(id)}/select`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input), cache: 'no-store',
    }), photoSearchView),

    loadPhotoSearchPhoto: (id, photoId) => blob(() => authorizedFetch(`${baseUrl}/api/photo-searches/${encodeURIComponent(id)}/photos/${encodeURIComponent(photoId)}`, { cache: 'no-store' })),

    continuePhotoSearch: (id) => validated(() => authorizedFetch(`${baseUrl}/api/photo-searches/${encodeURIComponent(id)}/continue`, { method: 'POST', cache: 'no-store' }), photoSearchContinueResult),

    getAssistantStatus: () => validated(() => authorizedFetch(`${baseUrl}/api/assistant/status`, { cache: 'no-store' }), assistantStatus),

    createConversation: () => validated(() => authorizedFetch(`${baseUrl}/api/assistant/conversations`, { method: 'POST' }), conversationSummary),

    deleteConversation: (id) => empty(() => authorizedFetch(`${baseUrl}/api/assistant/conversations/${encodeURIComponent(id)}`, { method: 'DELETE' })),

    listConversations: (page) => validated(() => authorizedFetch(`${baseUrl}/api/assistant/conversations${queryString(page)}`), conversationListPage),

    getConversation: (id, page) => validated(() => authorizedFetch(`${baseUrl}/api/assistant/conversations/${encodeURIComponent(id)}${queryString(page)}`), conversationPage),

    loadConversationPhoto: (conversationId, photoId) => blob(() => authorizedFetch(`${baseUrl}/api/assistant/conversations/${encodeURIComponent(conversationId)}/photos/${encodeURIComponent(photoId)}`, { cache: 'no-store' })),

    sendMessage: (id, input) => validated(() => authorizedFetch(`${baseUrl}/api/assistant/conversations/${encodeURIComponent(id)}/messages`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input),
    }), turnView),

    sendPhotoMessage: (id, input) => {
      const form = new FormData()
      form.set('clientRequestId', input.clientRequestId)
      if (input.text.trim()) form.set('text', input.text.trim())
      input.photos.forEach((photo, index) => form.append('photos', photo, `photo-${index + 1}.jpg`))
      return validated(() => authorizedFetch(`${baseUrl}/api/assistant/conversations/${encodeURIComponent(id)}/photo-messages`, {
        method: 'POST', body: form,
      }), turnView)
    },

    selectAssistantPhotoCandidate: (id, sourceTurnId, input) => validated(() => authorizedFetch(`${baseUrl}/api/assistant/conversations/${encodeURIComponent(id)}/turns/${encodeURIComponent(sourceTurnId)}/photo-selection`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input),
    }), turnView),

    getTurn: (conversationId, turnId) => validated(() => authorizedFetch(`${baseUrl}/api/assistant/conversations/${encodeURIComponent(conversationId)}/turns/${encodeURIComponent(turnId)}`), turnView),

    getAction: (conversationId, actionId) => validated(() => authorizedFetch(`${baseUrl}/api/assistant/conversations/${encodeURIComponent(conversationId)}/actions/${encodeURIComponent(actionId)}`), assistantActionView),

    decideAction: (conversationId, actionId, decision) => validated(() => authorizedFetch(`${baseUrl}/api/assistant/conversations/${encodeURIComponent(conversationId)}/actions/${encodeURIComponent(actionId)}/decision`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ decision }),
    }), assistantActionView),

    preparePhotoItemAction(searchId, input, conversationId) {
      const path = conversationId
        ? `${baseUrl}/api/assistant/conversations/${encodeURIComponent(conversationId)}/photo-actions`
        : `${baseUrl}/api/photo-searches/${encodeURIComponent(searchId)}/photo-actions`
      const body = conversationId ? { ...input, searchId } : input
      return validated(() => authorizedFetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), cache: 'no-store' }), photoItemActionView)
    },

    decidePhotoItemAction(actionId, decision, conversationId) {
      const path = conversationId
        ? `${baseUrl}/api/assistant/conversations/${encodeURIComponent(conversationId)}/photo-actions/${encodeURIComponent(actionId)}/decision`
        : `${baseUrl}/api/photo-item-actions/${encodeURIComponent(actionId)}/decision`
      return validated(() => authorizedFetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ decision }), cache: 'no-store' }), photoItemActionView)
    },

    getPhotoItemAction(actionId, conversationId) {
      const path = conversationId
        ? `${baseUrl}/api/assistant/conversations/${encodeURIComponent(conversationId)}/photo-actions/${encodeURIComponent(actionId)}`
        : `${baseUrl}/api/photo-item-actions/${encodeURIComponent(actionId)}`
      return validated(() => authorizedFetch(path, { cache: 'no-store' }), photoItemActionView)
    },

    loadItemPhoto: (itemId, photoId) => blob(() => authorizedFetch(`${baseUrl}/api/items/${itemId}/photos/${photoId}/file`, { cache: 'no-store' })),

    async uploadItemPhoto(itemId, photo) {
      const form = new FormData()
      form.set('file', photo)
      return json(() => authorizedFetch(`${baseUrl}/api/items/${itemId}/photos`, { method: 'POST', body: form }))
    },

    deleteItemPhoto: (itemId, photoId) => empty(() => authorizedFetch(`${baseUrl}/api/items/${itemId}/photos/${photoId}`, { method: 'DELETE' })),
  }
}

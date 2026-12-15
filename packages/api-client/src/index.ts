import { hc } from 'hono/client'
import { apiError } from '@gde/contracts'
import type {
  ApiError,
  AskMatch,
  Item,
  ItemInput,
  ItemPatch,
  ItemInput as RecognizeItemInput,
  PlaceDetails,
  PlaceInput,
  PlacePatch,
  PlaceSummary,
  StorageStatus,
} from '@gde/contracts'
import type { AppType } from '@gde/api/app'

export { removeItemById, replaceItemById } from './item-state.ts'
export { selectRecentPhotoIds } from './photo-selection.ts'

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
  }
}

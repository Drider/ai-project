import { createHash, randomUUID } from 'node:crypto'
import type { PhotoCandidate, PhotoSearchSelection, PhotoSearchView } from '@gde/contracts'
import { describePhoto, type PhotoDescription } from '../llm/describe-photo.ts'
import { answerPhotoQuestion } from '../llm/photo-answer.ts'
import { LlmError } from '../llm/errors.ts'
import type { createAiAdmission } from '../llm/admission.ts'
import type { Models } from '../llm/models.ts'
import { resolveInventoryMatches, type createInventoryLookup } from '../llm/search-inventory.ts'
import type { ImageType, PhotoStorage } from '../photos.ts'
import type { Store } from '../store.ts'
import { recordAiRequest, withTelemetryTrace } from '../telemetry/metrics.ts'
import type { PhotoSearchRepository, StoredAnswer, StoredDescription, StoredPhotoSearch, StoredSelection } from './repository.ts'

const PHOTO_SEARCH_TTL_MS = 30 * 60_000
const PHOTO_SEARCH_DEADLINE_MS = 120_000

type PhotoSearchErrorCode = 'not_found' | 'photo_search_expired' | 'invalid_request' | 'idempotency_conflict' | 'request_limit'

export class PhotoSearchError extends Error {
  readonly code: PhotoSearchErrorCode
  readonly resetAt?: string

  constructor(code: PhotoSearchErrorCode, message: string, resetAt?: string) {
    super(message)
    this.code = code
    this.resetAt = resetAt
  }
}

interface PhotoSearchDeps {
  repository: PhotoSearchRepository
  photos: PhotoStorage
  store: Store
  models: Models
  searchInventory: ReturnType<typeof createInventoryLookup>
  admission?: ReturnType<typeof createAiAdmission>
  now?: () => number
}

function makeCandidates(output: PhotoDescription, photoCount: number): StoredDescription {
  const indexed = output.candidates.slice(0, 12).flatMap(({ name, details, photoIndexes }, index) => {
    const cleanName = name.trim().slice(0, 200)
    const indexes = [...new Set(photoIndexes.filter((n) => n >= 0 && n < photoCount))].sort((a, b) => a - b)
    if (!cleanName || !indexes.length) return []
    return [{ index, candidate: { id: randomUUID(), name: cleanName, details: details?.trim().slice(0, 299) || null, photoIndexes: indexes } }]
  })
  const primary = indexed.length === 1 ? indexed[0] : indexed.find(({ index }) => index === output.primaryIndex)
  return { candidates: indexed.map(({ candidate }) => candidate), primaryId: primary?.candidate.id ?? null }
}

export function createPhotoSearchService({ repository, photos, store, models, searchInventory, admission, now = Date.now }: PhotoSearchDeps) {
  const pending = new Map<string, { key: string; promise: Promise<PhotoSearchView> }>()

  function active(search: StoredPhotoSearch | undefined): StoredPhotoSearch {
    if (!search) throw new PhotoSearchError('not_found', 'Поиск по фото не найден.')
    if (search.expiresAt <= now()) {
      throw new PhotoSearchError('photo_search_expired', 'Срок поиска истёк. Загрузите снимок ещё раз.')
    }
    return search
  }

  function get(id: string) {
    return active(repository.findById(id))
  }

  function view({ id, expiresAt, description, selection, question, answer }: StoredPhotoSearch): PhotoSearchView {
    if (!description) throw new LlmError('busy', undefined)
    const matches = selection ? resolveInventoryMatches(store, selection.matches).filter((match) => match.items.length > 0) : []
    const candidate = selection ? description.candidates.find((entry) => entry.id === selection.candidateId) : undefined
    const answerIsCurrent = !!answer && !!candidate && answer.contextFingerprint === answerFingerprint(question, candidate, selection!.query, matches)
    return {
      id,
      expiresAt: new Date(expiresAt).toISOString(),
      photoIds: repository.photos(id).map((photo) => photo.id),
      candidates: description.candidates,
      selectedId: selection?.candidateId ?? null,
      query: selection?.query ?? null,
      question,
      answer: answerIsCurrent ? answer.text : null,
      answerSources: answerIsCurrent ? matches : [],
      state: selection ? 'results' : description.candidates.length > 0 ? 'choose' : 'unreadable',
      matches,
    }
  }

  function answerFingerprint(question: string | null, candidate: PhotoCandidate, query: string, matches: ReturnType<typeof resolveInventoryMatches>) {
    return createHash('sha256').update(JSON.stringify({ question, candidate: { id: candidate.id, name: candidate.name, details: candidate.details }, query, inventory: store.inventory(), matches })).digest('hex')
  }

  function answerIsCurrent(search: StoredPhotoSearch, candidate: PhotoCandidate) {
    if (!search.answer || !search.question || !search.selection) return false
    const matches = resolveInventoryMatches(store, search.selection.matches).filter((match) => match.items.length > 0)
    return search.answer.contextFingerprint === answerFingerprint(search.question, candidate, search.selection.query, matches)
  }

  function run(search: StoredPhotoSearch, key: string, work: (signal: AbortSignal) => Promise<PhotoSearchView>, requestSignal?: AbortSignal) {
    const current = pending.get(search.id)
    if (current?.key === key) return current.promise
    if (current) throw new LlmError('busy', undefined)
    const timeout = Math.min(PHOTO_SEARCH_DEADLINE_MS, Math.max(1, search.expiresAt - now()))
    const signal = requestSignal ? AbortSignal.any([AbortSignal.timeout(timeout), requestSignal]) : AbortSignal.timeout(timeout)
    const promise = withTelemetryTrace(search.id, () => work(signal), { omitContent: true })
      .catch((error: unknown) => {
        get(search.id)
        if (signal.aborted) throw new LlmError('timeout', error)
        throw error
      })
      .finally(() => pending.delete(search.id))
    pending.set(search.id, { key, promise })
    return promise
  }

  async function find(search: StoredPhotoSearch, candidate: PhotoCandidate, query: string, signal: AbortSignal) {
    const matches = await searchInventory(query, signal)
    get(search.id)
    if (signal.aborted) throw new LlmError('timeout', signal.reason)
    const selection: StoredSelection = {
      candidateId: candidate.id,
      query,
      matches: matches.filter((match) => match.items.length > 0).map((match) => ({
        placeId: match.place.id,
        itemIds: match.items.map((item) => item.id),
        confidence: match.confidence,
      })),
    }
    repository.select(search.id, selection)
    const selected = { ...search, selection }
    if (search.question) return generateAnswer(selected, candidate, signal)
    return view(selected)
  }

  async function generateAnswer(search: StoredPhotoSearch, candidate: PhotoCandidate, signal: AbortSignal) {
    const result = view(search)
    if (!search.question || answerIsCurrent(search, candidate)) return result
    const text = await answerPhotoQuestion(models.assistant ?? models.text, search.question, candidate, result.matches, signal)
    get(search.id)
    const answer: StoredAnswer = { text, contextFingerprint: answerFingerprint(search.question, candidate, search.selection!.query, result.matches) }
    repository.answer(search.id, answer)
    return view({ ...search, answer })
  }

  function admit() {
    const quota = admission?.consumeRequest('owner')
    if (quota && !quota.allowed) throw new PhotoSearchError('request_limit', 'Лимит AI-запросов исчерпан.', quota.resetAt)
  }

  function suggestedQuery(candidate: PhotoCandidate) {
    return [candidate.name, candidate.details].filter(Boolean).join(' ')
  }

  return {
    async create(clientRequestId: string, input: { bytes: Uint8Array; mediaType: ImageType }[], question: string | null = null, requestSignal?: AbortSignal): Promise<PhotoSearchView> {
      const started = performance.now()
      let outcome: 'success' | 'error' | 'rejected' | 'replayed' = 'success'
      try {
        const digest = createHash('sha256').update(JSON.stringify({ photos: input.map(({ bytes, mediaType }) => [mediaType, createHash('sha256').update(bytes).digest('hex')]), question })).digest('hex')
        const known = repository.findByRequest(clientRequestId)
        if (known && known.digest !== digest) {
          throw new PhotoSearchError('idempotency_conflict', 'Этот идентификатор уже использован для другого запроса.')
        }
        const search: StoredPhotoSearch = known ? active(known) : repository.create({
          id: randomUUID(), clientRequestId, digest, question, expiresAt: now() + PHOTO_SEARCH_TTL_MS,
        }, admit)
        if (known) outcome = 'replayed'
        if (search.selection) {
          const candidate = search.description?.candidates.find((entry) => entry.id === search.selection?.candidateId)
          if (question && candidate && !answerIsCurrent(search, candidate)) {
            return await run(search, `answer:${candidate.id}`, (signal) => search.answer ? find(search, candidate, search.selection!.query, signal) : generateAnswer(search, candidate, signal), requestSignal)
          }
          return view(search)
        }
        return await run(search, 'create', async (signal) => {
          if (!search.description) {
            const stored = repository.photos(search.id)
            if (!stored.length) await repository.savePhotos(search.id, photos, input)
            try {
              const result = await describePhoto(models.vision, input.map(({ bytes, mediaType }) => ({ data: bytes, mediaType })), signal, question)
              get(search.id)
              search.description = makeCandidates(result, input.length)
              repository.describe(search.id, search.description)
            } catch (error) {
              throw error
            }
          }
          const primary = search.description.candidates.find((candidate) => candidate.id === search.description?.primaryId)
          return primary ? find(search, primary, [suggestedQuery(primary), question].filter(Boolean).join(' '), signal) : view(search)
        }, requestSignal)
      } catch (error) {
        outcome = error instanceof PhotoSearchError || (error instanceof LlmError && error.kind !== 'failed' && error.kind !== 'timeout') ? 'rejected' : 'error'
        throw error
      } finally {
        recordAiRequest('photo_search', outcome, (performance.now() - started) / 1000)
      }
    },
    get: (id: string) => view(get(id)),
    async select(id: string, input: PhotoSearchSelection): Promise<PhotoSearchView> {
      const search = get(id)
      const candidate = search.description?.candidates.find((entry) => entry.id === input.candidateId)
      if (!candidate) throw new PhotoSearchError('invalid_request', 'Выберите предмет из этого поиска.')
      const query = input.query ?? suggestedQuery(candidate)
      if (!pending.has(id) && search.selection?.candidateId === candidate.id && search.selection.query === query) {
        if (search.question && !answerIsCurrent(search, candidate)) {
          return run(search, `answer:${candidate.id}`, (signal) => search.answer ? find(search, candidate, query, signal) : generateAnswer(search, candidate, signal))
        }
        return view(search)
      }
      return run(search, JSON.stringify([candidate.id, query]), (signal) => find(search, candidate, query, signal))
    },
    async readPhoto(id: string, photoId: string) {
      get(id)
      const photo = repository.photos(id).find((entry) => entry.id === photoId)
      if (!photo) throw new PhotoSearchError('not_found', 'Фото не найдено.')
      try {
        const file = await photos.read(photo.fileName)
        get(id)
        return file
      } catch (error) {
        get(id)
        throw error
      }
    },
  }
}

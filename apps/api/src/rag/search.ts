import type Database from 'better-sqlite3'
import type { SearchResult, ToolInputMap } from '@gde/contracts'
import type { EmbeddingClient } from '../llm/embeddings.ts'
import type { InventoryQueries } from '../inventory/queries.ts'
import type { RagIndexStore, RagStatus } from './index-store.ts'

const RRF_OFFSET = 60
const CANDIDATE_LIMIT = 256
const EMBEDDING_BATCH_SIZE = 256
const DEFAULT_SEMANTIC_THRESHOLD = 0.32
const normalizedDatabases = new WeakSet<object>()

export interface Candidate {
  documentId: number
  rank: number
  match: 'direct' | 'possible'
}

interface RankedCandidate extends Candidate { score: number }
interface RetrievedDocument extends Candidate {
  textHash: string; documentText: string; normalizedText: string; entityType: 'item' | 'place'
  title: string; placeId: number; sourceRevision: number; placeRevision: number
}
interface LexicalRow { id: number; entity_type: 'item' | 'place'; title: string; place_id: number; normalized_text: string; document_text: string; text_hash: string; source_revision: number; place_revision: number }
interface SemanticRow { id: number; entity_type: 'item' | 'place'; title: string; place_id: number; normalized_text: string; document_text: string; text_hash: string; source_revision: number; place_revision: number; vector: Buffer; dimensions: number }
interface SearchDependencies {
  db: Database.Database
  index: RagIndexStore
  embeddings: EmbeddingClient
  queries: InventoryQueries
  timeoutMs?: number
  semanticThreshold?: number
}
export type InventorySearchInput = Omit<ToolInputMap['search_inventory'], 'limit'> & { limit?: number }

export function normalizeSearchText(text: string): string {
  return text.normalize('NFKC').replace(/ё/giu, 'е').replace(/(\p{N})x(?=\p{N})/giu, '$1×')
    .replace(/\s+/gu, ' ').trim().toLocaleLowerCase('ru-RU')
}

function escapeLike(value: string): string { return `%${value.replace(/[!%_]/gu, '!$&')}%` }

function ftsTerms(query: string): string[] {
  return [...new Set(query.match(/[\p{L}\p{N}]+/gu) ?? [])]
}

function identifierTokens(text: string): string[] {
  return [...new Set(text.match(/[\p{L}\p{N}]+(?:[×.+_-][\p{L}\p{N}]+)*/gu) ?? [])]
    .filter((token) => token.length >= 3 && /\p{L}/u.test(token) && /\p{N}/u.test(token))
}

function ftsExpression(terms: string[]): string {
  return terms.map((term) => `"${term.replace(/"/gu, '""')}"`).join(' OR ')
}

function directMatch(normalizedTitle: string, query: string): boolean {
  if (!query) return false
  if (normalizedTitle === query || normalizedTitle.includes(query)) return true
  const identifiers = identifierTokens(query)
  const nameIdentifiers = new Set(identifierTokens(normalizedTitle))
  return identifiers.length > 0 && identifiers.every((identifier) => nameIdentifiers.has(identifier))
}

export function rankCandidates(lexical: Candidate[], semantic: Candidate[], limit: number): Candidate[] {
  const scores = new Map<number, RankedCandidate>()
  for (const candidates of [lexical, semantic]) {
    for (const candidate of candidates) {
      const current = scores.get(candidate.documentId)
      const score = 1 / (RRF_OFFSET + candidate.rank)
      if (current) {
        current.score += score
        if (candidate.match === 'direct') current.match = 'direct'
      } else {
        scores.set(candidate.documentId, { ...candidate, score })
      }
    }
  }
  return [...scores.values()]
    .sort((a, b) => Number(b.match === 'direct') - Number(a.match === 'direct') || b.score - a.score || a.documentId - b.documentId)
    .slice(0, Math.max(0, limit))
    .map(({ documentId, match }, index) => ({ documentId, match, rank: index + 1 }))
}

function cosine(a: number[], b: Float32Array): number {
  if (a.length !== b.length || a.length === 0) return -1
  let dot = 0
  let normA = 0
  let normB = 0
  for (let index = 0; index < a.length; index++) {
    const left = a[index]!
    const right = b[index]!
    dot += left * right
    normA += left * left
    normB += right * right
  }
  if (normA === 0 || normB === 0) return -1
  return dot / Math.sqrt(normA * normB)
}

function decodeVector(blob: Buffer, dimensions: number): Float32Array | null {
  if (blob.byteLength !== dimensions * Float32Array.BYTES_PER_ELEMENT || blob.byteLength % 4 !== 0) return null
  const copy = blob.buffer.slice(blob.byteOffset, blob.byteOffset + blob.byteLength)
  return new Float32Array(copy)
}

function abortError(): Error {
  const error = new Error('aborted')
  error.name = 'AbortError'
  return error
}

async function yieldToEventLoop(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve))
}

function filters(input: InventorySearchInput, values: unknown[], alias = 'd'): string[] {
  const where: string[] = []
  if (input.entity) { where.push(`${alias}.entity_type = ?`); values.push(input.entity) }
  if (input.placeId !== undefined) { where.push(`${alias}.place_id = ?`); values.push(input.placeId) }
  if (input.locationContains) {
    where.push('instr(rag_normalize(p.location), ?) > 0')
    values.push(normalizeSearchText(input.locationContains))
  }
  return where
}

export function createInventorySearch(options: SearchDependencies) {
  const semanticThreshold = options.semanticThreshold ?? DEFAULT_SEMANTIC_THRESHOLD
  if (!normalizedDatabases.has(options.db)) {
    options.db.function('rag_normalize', normalizeSearchText)
    normalizedDatabases.add(options.db)
  }

  return {
    async search(input: InventorySearchInput, signal: AbortSignal): Promise<SearchResult> {
      if (signal.aborted) throw abortError()
      const query = normalizeSearchText(input.query)
      const limit = Math.min(20, Math.max(1, input.limit ?? 10))
      const lexicalCandidates: Candidate[] = []
      const lexicalSnapshots = new Map<number, RetrievedDocument>()

      if (query) {
        const values: unknown[] = []
        const where = filters(input, values)
        const like = escapeLike(query)
        const terms = ftsTerms(query)
        const ftsAvailable = options.index.isFtsAvailable()
        const fts = ftsAvailable && terms.length > 0
        if (!fts) {
          where.push("d.normalized_text LIKE ? ESCAPE '!'")
          values.push(like)
        }
        const rows = options.db.prepare(`SELECT d.id, d.entity_type, CASE WHEN d.entity_type='item' THEN i.name ELSE p.name END AS title,
            d.place_id, d.normalized_text, d.document_text, d.text_hash, d.source_revision, d.place_revision,
            CASE WHEN d.normalized_text LIKE ? ESCAPE '!' THEN 0 ELSE 1 END AS exact_score, ${fts ? 'f.rank' : '0'} AS fts_rank
          FROM rag_documents d JOIN places p ON p.id=d.place_id LEFT JOIN items i ON d.entity_type='item' AND i.id=d.entity_id
          ${fts ? 'JOIN (SELECT rowid, bm25(rag_documents_fts) AS rank FROM rag_documents_fts WHERE rag_documents_fts MATCH ?) f ON f.rowid=d.id' : ''}
          WHERE ${where.length ? where.join(' AND ') : '1=1'}
          ORDER BY exact_score ASC, fts_rank ASC, d.id ASC LIMIT ?`)
          .all(...(fts ? [like, ftsExpression(terms)] : [like]), ...values, CANDIDATE_LIMIT) as (LexicalRow & { exact_score: number })[]
        rows.forEach((row, index) => {
          const candidate = { documentId: row.id, rank: index + 1, match: directMatch(normalizeSearchText(row.title), query) ? 'direct' as const : 'possible' as const }
          lexicalCandidates.push(candidate)
          lexicalSnapshots.set(row.id, {
            ...candidate, textHash: row.text_hash, documentText: row.document_text, normalizedText: row.normalized_text,
            entityType: row.entity_type, title: row.title, placeId: row.place_id, sourceRevision: row.source_revision, placeRevision: row.place_revision,
          })
        })
      }

      const status: RagStatus = options.index.getStatus()
      const semanticCandidates: Candidate[] = []
      const semanticSnapshots = new Map<number, RetrievedDocument>()
      let semanticFailed = false
      if (query && status.generation && status.modelId && status.ready > 0) {
        const controller = new AbortController()
        let rejectCallerAbort: (reason: Error) => void = () => undefined
        const callerAborted = new Promise<never>((_resolve, reject) => { rejectCallerAbort = reject })
        const abortFromCaller = () => {
          controller.abort(signal.reason)
          rejectCallerAbort(abortError())
        }
        signal.addEventListener('abort', abortFromCaller, { once: true })
        if (signal.aborted) abortFromCaller()
        let timeoutId: ReturnType<typeof setTimeout> | undefined
        try {
          const timeout = new Promise<never>((_resolve, reject) => {
            timeoutId = setTimeout(() => {
              controller.abort(new Error('embedding_timeout'))
              reject(new Error('embedding_timeout'))
            }, options.timeoutMs ?? 20_000)
          })
          const [queryVector] = await Promise.race([
            options.embeddings.embed([input.query], controller.signal, status.modelId),
            timeout,
            callerAborted,
          ])
          if (!queryVector?.length || queryVector.some((value) => !Number.isFinite(value)) || queryVector.every((value) => value === 0) || signal.aborted) {
            throw signal.aborted ? abortError() : new Error('embedding_missing')
          }
          const values: unknown[] = [status.generation, queryVector.length]
          const where = ['e.generation = ?', 'e.dimensions = ?', 'e.text_hash = d.text_hash']
          where.push(...filters(input, values))
          const similarities: Array<{ row: SemanticRow; score: number }> = []
          for (let offset = 0; ; offset += EMBEDDING_BATCH_SIZE) {
            if (signal.aborted) throw abortError()
            const rows = options.db.prepare(`SELECT d.id, d.entity_type, CASE WHEN d.entity_type='item' THEN i.name ELSE p.name END AS title,
                d.place_id, d.normalized_text, d.document_text, d.text_hash, d.source_revision, d.place_revision, e.vector, e.dimensions
              FROM rag_embeddings e JOIN rag_documents d ON d.id=e.document_id JOIN places p ON p.id=d.place_id
              LEFT JOIN items i ON d.entity_type='item' AND i.id=d.entity_id
              WHERE ${where.join(' AND ')} ORDER BY d.id LIMIT ? OFFSET ?`)
              .all(...values, EMBEDDING_BATCH_SIZE, offset) as SemanticRow[]
            for (const row of rows) {
              const vector = decodeVector(row.vector, row.dimensions)
              if (!vector) continue
              const score = cosine(queryVector, vector)
              if (score >= semanticThreshold) similarities.push({ row, score })
            }
            if (rows.length < EMBEDDING_BATCH_SIZE) break
            await yieldToEventLoop()
          }
          similarities.sort((a, b) => b.score - a.score || a.row.id - b.row.id)
          similarities.slice(0, CANDIDATE_LIMIT).forEach(({ row }, index) => {
            const candidate = { documentId: row.id, rank: index + 1, match: directMatch(normalizeSearchText(row.title), query) ? 'direct' as const : 'possible' as const }
            semanticCandidates.push(candidate)
            semanticSnapshots.set(row.id, {
              ...candidate, textHash: row.text_hash, documentText: row.document_text, normalizedText: row.normalized_text,
              entityType: row.entity_type, title: row.title, placeId: row.place_id, sourceRevision: row.source_revision, placeRevision: row.place_revision,
            })
          })
        } catch (error) {
          if (signal.aborted) throw error
          semanticFailed = true
        } finally {
          if (timeoutId !== undefined) clearTimeout(timeoutId)
          signal.removeEventListener('abort', abortFromCaller)
        }
      }

      const inconsistent = new Set<number>()
      for (const [id, snapshot] of semanticSnapshots) {
        const lexical = lexicalSnapshots.get(id)
        if (lexical && lexical.textHash !== snapshot.textHash) inconsistent.add(id)
        else if (!lexical) lexicalSnapshots.set(id, snapshot)
      }
      for (const id of inconsistent) lexicalSnapshots.delete(id)
      const candidates = rankCandidates(
        lexicalCandidates.filter(({ documentId }) => !inconsistent.has(documentId)),
        semanticCandidates.filter(({ documentId }) => !inconsistent.has(documentId)),
        CANDIDATE_LIMIT,
      )
      const requiredIdentifiers = identifierTokens(query)
      const verifiedCandidates = requiredIdentifiers.length === 0 ? candidates : candidates.filter((candidate) => {
        const snapshot = lexicalSnapshots.get(candidate.documentId)
        if (!snapshot) return false
        const identifiers = new Set(identifierTokens(snapshot.normalizedText))
        return requiredIdentifiers.every((identifier) => identifiers.has(identifier))
      })
      const truncated = verifiedCandidates.length > limit
      const hits: SearchResult['hits'] = []
      for (const candidate of verifiedCandidates.slice(0, limit)) {
        const snapshot = lexicalSnapshots.get(candidate.documentId)
        if (!snapshot) continue
        const hydrated = hydrate(options.db, options.queries, snapshot, input)
        if (!hydrated) continue
        hits.push({
          reference: { entity: snapshot.entityType, entityId: hydrated.entityId, placeId: hydrated.placeId, match: candidate.match },
          entity: hydrated.entity,
          excerpt: snapshot.documentText.slice(0, 320),
          photoIds: hydrated.photoIds,
        })
      }
      const warnings: string[] = []
      let coverage: SearchResult['coverage']
      if (semanticFailed) {
        coverage = 'lexical_only'
        warnings.push('semantic_search_unavailable')
      } else if (!status.generation || !status.modelId) {
        coverage = 'lexical_only'
        warnings.push('semantic_index_unavailable')
      } else if (status.mode !== 'ready') {
        coverage = 'partial'
        warnings.push('semantic_index_building')
      } else {
        coverage = 'full'
      }
      return { hits, coverage, warnings, truncated }
    },
  }
}

function hydrate(db: Database.Database, queries: InventoryQueries, snapshot: RetrievedDocument, input: InventorySearchInput): { entityId: number; placeId: number; entity: Record<string, unknown>; photoIds: number[] } | null {
  const current = db.prepare(`SELECT d.entity_type, d.entity_id, d.place_id, d.text_hash, d.source_revision, d.place_revision,
      i.revision AS item_revision, i.place_id AS item_place_id, p.revision AS current_place_revision, p.location
    FROM rag_documents d
    JOIN places p ON p.id=d.place_id
    LEFT JOIN items i ON d.entity_type='item' AND i.id=d.entity_id
    WHERE d.id=?`).get(snapshot.documentId) as {
      entity_type: 'item' | 'place'; entity_id: number; place_id: number; text_hash: string; source_revision: number; place_revision: number;
      item_revision: number | null; item_place_id: number | null; current_place_revision: number; location: string
    } | undefined
  if (!current || current.text_hash !== snapshot.textHash || current.entity_type !== snapshot.entityType || current.place_id !== snapshot.placeId ||
    current.source_revision !== snapshot.sourceRevision || current.place_revision !== snapshot.placeRevision ||
    current.place_revision !== current.current_place_revision || (input.entity && input.entity !== current.entity_type) ||
    (input.placeId !== undefined && input.placeId !== current.place_id) ||
    (input.locationContains && !normalizeSearchText(current.location).includes(normalizeSearchText(input.locationContains)))) return null
  if (current.entity_type === 'item') {
    if (current.item_revision === null || current.item_revision !== current.source_revision || current.item_place_id !== current.place_id) return null
    const found = queries.getItem(current.entity_id)
    if (!found || found.item.placeId !== current.place_id) return null
    return {
      entityId: found.item.id,
      placeId: found.item.placeId,
      entity: { ...found.item, place: { id: found.place.id, name: found.place.name, location: found.place.location, hint: found.place.hint } },
      photoIds: found.place.photoIds,
    }
  }
  if (current.source_revision !== current.current_place_revision) return null
  const found = queries.getPlacePage({ placeId: current.entity_id, limit: 1 })
  if (!found) return null
  return {
    entityId: found.place.id,
    placeId: found.place.id,
    entity: { ...found.place },
    photoIds: found.place.photoIds,
  }
}

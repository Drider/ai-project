import { randomUUID } from 'node:crypto'
import type Database from 'better-sqlite3'
import type { AskModelOutput, PhotoCandidate } from '@gde/contracts'
import type { ImageType, PhotoStorage } from '../photos.ts'

export interface StoredDescription {
  candidates: PhotoCandidate[]
  primaryId: string | null
}

export interface StoredSelection {
  candidateId: string
  query: string
  matches: AskModelOutput['matches']
}
export interface StoredAnswer { text: string; contextFingerprint: string }

type SearchIdentity = { id: string; clientRequestId: string; digest: string; expiresAt: number }
type SearchRow = SearchIdentity & { description: string | null; selection: string | null; question: string | null; answer: string | null; continuedConversationId: string | null }
export type StoredPhotoSearch = SearchIdentity & { description: StoredDescription | null; selection: StoredSelection | null; question: string | null; answer: StoredAnswer | null; continuedConversationId: string | null }
type StoredPhoto = { id: string; fileName: string }
const TOMBSTONE_MS = 24 * 60 * 60_000

export function createPhotoSearchRepository(db: Database.Database) {
  let uploads = 0
  const searchColumns = 'id, client_request_id AS clientRequestId, digest, expires_at AS expiresAt, description, selection, question, answer, continued_conversation_id AS continuedConversationId'
  const byRequest = db.prepare<[string], SearchRow>(`SELECT ${searchColumns} FROM photo_searches WHERE client_request_id = ?`)
  const byId = db.prepare<[string], SearchRow>(`SELECT ${searchColumns} FROM photo_searches WHERE id = ?`)
  const insert = db.prepare<SearchIdentity & { question?: string | null }>('INSERT INTO photo_searches (id, client_request_id, digest, expires_at, question) VALUES (@id, @clientRequestId, @digest, @expiresAt, @question)')
  const insertFile = db.prepare<[string, string]>('INSERT INTO photo_search_files (id, file_name) VALUES (?, ?)')
  const attachFile = db.prepare<[string, string, number]>('INSERT INTO photo_search_attachments (search_id, photo_id, position) VALUES (?, ?, ?)')
  const attach = db.transaction((searchId: string, photos: StoredPhoto[]) => {
    photos.forEach((photo, position) => {
      insertFile.run(photo.id, photo.fileName)
      attachFile.run(searchId, photo.id, position)
    })
  })
  const detachFile = db.prepare<[string, string]>('DELETE FROM photo_search_attachments WHERE search_id = ? AND photo_id = ?')
  const selectPhotos = db.prepare<[string, string], StoredPhoto>(`
    SELECT id, fileName FROM (
      SELECT f.id AS id, f.file_name AS fileName, a.position AS position FROM photo_search_attachments a
      JOIN photo_search_files f ON f.id = a.photo_id WHERE a.search_id = ?
      UNION ALL
      SELECT f.id AS id, f.file_name AS fileName, a.position AS position FROM photo_searches s
      JOIN assistant_conversation_photos a ON a.conversation_id = s.continued_conversation_id
      JOIN photo_search_files f ON f.id = a.photo_id WHERE s.id = ?
        AND NOT EXISTS (SELECT 1 FROM photo_search_attachments own WHERE own.search_id=s.id)
    ) ORDER BY position
  `)
  const updateDescription = db.prepare<[string, string]>('UPDATE photo_searches SET description = ? WHERE id = ?')
  const updateSelection = db.prepare<[string, string]>('UPDATE photo_searches SET selection = ?, answer = NULL WHERE id = ?')
  const updateAnswer = db.prepare<[string | null, string]>('UPDATE photo_searches SET answer = ? WHERE id = ?')
  const removeExpiredLinks = db.prepare<[number]>('DELETE FROM photo_search_attachments WHERE search_id IN (SELECT id FROM photo_searches WHERE expires_at <= ? AND continued_conversation_id IS NULL)')
  const clearExpiredResults = db.prepare<[number]>('UPDATE photo_searches SET description = NULL, selection = NULL, question = NULL, answer = NULL WHERE expires_at <= ? AND continued_conversation_id IS NULL AND (description IS NOT NULL OR selection IS NOT NULL OR question IS NOT NULL OR answer IS NOT NULL)')
  const removeTombstones = db.prepare<[number]>('DELETE FROM photo_searches WHERE expires_at <= ? AND continued_conversation_id IS NULL')
  const hasOwner = '(EXISTS (SELECT 1 FROM photo_search_attachments a WHERE a.photo_id = photo_search_files.id) OR EXISTS (SELECT 1 FROM assistant_conversation_photos a WHERE a.photo_id = photo_search_files.id))'
  const linkedFile = db.prepare<[string]>(`SELECT 1 FROM photo_search_files WHERE file_name = ? AND ${hasOwner}`)
  const linkedNames = db.prepare<[], { fileName: string }>(`SELECT file_name AS fileName FROM photo_search_files WHERE ${hasOwner}`)
  const unlinkedNames = db.prepare<[], { fileName: string }>(`SELECT file_name AS fileName FROM photo_search_files WHERE NOT ${hasOwner}`)
  const forgetFile = db.prepare<[string]>(`DELETE FROM photo_search_files WHERE file_name = ? AND NOT ${hasOwner}`)

  function decode(row: SearchRow | undefined): StoredPhotoSearch | undefined {
    if (!row) return undefined
    let answer: StoredAnswer | null = null
    if (row.answer !== null) {
      try { answer = JSON.parse(row.answer) as StoredAnswer }
      catch { answer = { text: row.answer, contextFingerprint: '' } }
    }
    return {
      ...row,
      description: row.description === null ? null : JSON.parse(row.description) as StoredDescription,
      selection: row.selection === null ? null : JSON.parse(row.selection) as StoredSelection,
      answer,
    }
  }

  return {
    findByRequest: (clientRequestId: string) => decode(byRequest.get(clientRequestId)),
    findById: (id: string) => decode(byId.get(id)),
    create: db.transaction((identity: SearchIdentity & { question?: string | null }, admit?: () => void) => {
      admit?.()
      insert.run({ ...identity, question: identity.question ?? null })
      return { ...identity, question: identity.question ?? null, description: null, selection: null, answer: null, continuedConversationId: null } satisfies StoredPhotoSearch
    }),
    createForConversation(identity: SearchIdentity & { question?: string | null }, conversationId: string, stored: StoredPhoto[]) {
      return db.transaction((): { search: StoredPhotoSearch; created: boolean } => {
        const existing = decode(byRequest.get(identity.clientRequestId))
        if (existing) {
          if (existing.digest !== identity.digest || existing.continuedConversationId !== conversationId) throw new Error('idempotency_conflict')
          return { search: existing, created: false }
        }
        insert.run({ ...identity, question: identity.question ?? null })
        db.prepare('UPDATE photo_searches SET continued_conversation_id=? WHERE id=?').run(conversationId, identity.id)
        const nextPosition = (db.prepare('SELECT COALESCE(MAX(position), -1) + 1 AS position FROM assistant_conversation_photos WHERE conversation_id=?')
          .get(conversationId) as { position: number }).position
        stored.forEach((photo, position) => {
          insertFile.run(photo.id, photo.fileName)
          attachFile.run(identity.id, photo.id, position)
          db.prepare('INSERT INTO assistant_conversation_photos (conversation_id, photo_id, position) VALUES (?, ?, ?)')
            .run(conversationId, photo.id, nextPosition + position)
        })
        return { search: { ...identity, question: identity.question ?? null, description: null, selection: null, answer: null, continuedConversationId: conversationId }, created: true }
      }).immediate()
    },
    discardSearch(id: string): string[] {
      return db.transaction(() => {
        const search = decode(byId.get(id))
        const owned = db.prepare('SELECT f.id, f.file_name AS fileName FROM photo_search_attachments a JOIN photo_search_files f ON f.id=a.photo_id WHERE a.search_id=?')
          .all(id) as { id: string; fileName: string }[]
        if (search?.continuedConversationId) {
          for (const photo of owned) db.prepare('DELETE FROM assistant_conversation_photos WHERE conversation_id=? AND photo_id=?')
            .run(search.continuedConversationId, photo.id)
        }
        db.prepare('DELETE FROM photo_searches WHERE id=?').run(id)
        return owned.filter(({ fileName }) => !linkedFile.get(fileName)).map(({ fileName }) => fileName)
      }).immediate()
    },
    photos: (id: string) => selectPhotos.all(id, id),
    continueSearch(id: string, now: number, createConversation: (search: StoredPhotoSearch, photos: StoredPhoto[]) => string) {
      return db.transaction((): { kind: 'created'; conversationId: string } | { kind: 'replayed'; conversationId: string } | { kind: 'not_found' } | { kind: 'expired' } => {
        const search = decode(byId.get(id))
        if (!search) return { kind: 'not_found' }
        if (search.continuedConversationId) return { kind: 'replayed', conversationId: search.continuedConversationId }
        if (search.expiresAt <= now) return { kind: 'expired' }
        const stored = selectPhotos.all(id, id)
        if (!stored.length) return { kind: 'not_found' }
        const conversationId = createConversation(search, stored)
        stored.forEach((photo, position) => {
          db.prepare('INSERT INTO assistant_conversation_photos (conversation_id, photo_id, position) VALUES (?, ?, ?)')
            .run(conversationId, photo.id, position)
        })
        db.prepare('DELETE FROM photo_search_attachments WHERE search_id=?').run(id)
        db.prepare('UPDATE photo_searches SET continued_conversation_id=? WHERE id=? AND continued_conversation_id IS NULL').run(conversationId, id)
        return { kind: 'created', conversationId }
      }).immediate()
    },
    async savePhotos(searchId: string, photos: PhotoStorage, input: { bytes: Uint8Array; mediaType: ImageType }[]): Promise<StoredPhoto[]> {
      uploads++
      const saved: StoredPhoto[] = []
      try {
        for (const { bytes, mediaType } of input) saved.push({ id: randomUUID(), fileName: await photos.save(bytes, mediaType) })
        attach(searchId, saved)
        return saved
      } catch (error) {
        await Promise.all(saved.map(({ fileName }) => photos.remove(fileName).catch(() => undefined)))
        throw error
      } finally {
        uploads--
      }
    },
    async discardPhoto(searchId: string, photo: StoredPhoto, photos: PhotoStorage) {
      detachFile.run(searchId, photo.id)
      if (linkedFile.get(photo.fileName)) return
      try { await photos.remove(photo.fileName) } catch { return }
      forgetFile.run(photo.fileName)
    },
    describe: (id: string, value: StoredDescription) => updateDescription.run(JSON.stringify(value), id),
    select: (id: string, value: StoredSelection) => updateSelection.run(JSON.stringify(value), id),
    answer: (id: string, value: StoredAnswer | null) => updateAnswer.run(value ? JSON.stringify(value) : null, id),
    expire: db.transaction((now: number) => {
      removeExpiredLinks.run(now)
      clearExpiredResults.run(now)
      removeTombstones.run(now - TOMBSTONE_MS)
    }),
    filesToRemove(diskNames: string[]): string[] {
      const unlinked = unlinkedNames.all().map(({ fileName }) => fileName)
      if (uploads > 0) return unlinked
      const linked = new Set(linkedNames.all().map(({ fileName }) => fileName))
      return [...new Set([...unlinked, ...diskNames.filter((name) => !linked.has(name))])]
    },
    fileIsLinked: (fileName: string) => Boolean(linkedFile.get(fileName)),
    fileRemoved: (fileName: string) => forgetFile.run(fileName),
  }
}

export type PhotoSearchRepository = ReturnType<typeof createPhotoSearchRepository>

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
type SearchRow = SearchIdentity & { description: string | null; selection: string | null; question: string | null; answer: string | null }
export type StoredPhotoSearch = SearchIdentity & { description: StoredDescription | null; selection: StoredSelection | null; question: string | null; answer: StoredAnswer | null }
type StoredPhoto = { id: string; fileName: string }
const TOMBSTONE_MS = 24 * 60 * 60_000

export function createPhotoSearchRepository(db: Database.Database) {
  let uploads = 0
  const searchColumns = 'id, client_request_id AS clientRequestId, digest, expires_at AS expiresAt, description, selection, question, answer'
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
  const selectPhotos = db.prepare<[string], StoredPhoto>(`
    SELECT f.id, f.file_name AS fileName FROM photo_search_attachments a
    JOIN photo_search_files f ON f.id = a.photo_id WHERE a.search_id = ? ORDER BY a.position
  `)
  const updateDescription = db.prepare<[string, string]>('UPDATE photo_searches SET description = ? WHERE id = ?')
  const updateSelection = db.prepare<[string, string]>('UPDATE photo_searches SET selection = ?, answer = NULL WHERE id = ?')
  const updateAnswer = db.prepare<[string | null, string]>('UPDATE photo_searches SET answer = ? WHERE id = ?')
  const removeExpiredLinks = db.prepare<[number]>('DELETE FROM photo_search_attachments WHERE search_id IN (SELECT id FROM photo_searches WHERE expires_at <= ?)')
  const clearExpiredResults = db.prepare<[number]>('UPDATE photo_searches SET description = NULL, selection = NULL, question = NULL, answer = NULL WHERE expires_at <= ? AND (description IS NOT NULL OR selection IS NOT NULL OR question IS NOT NULL OR answer IS NOT NULL)')
  const removeTombstones = db.prepare<[number]>('DELETE FROM photo_searches WHERE expires_at <= ?')
  const hasOwner = 'EXISTS (SELECT 1 FROM photo_search_attachments a WHERE a.photo_id = photo_search_files.id)'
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
      return { ...identity, question: identity.question ?? null, description: null, selection: null, answer: null } satisfies StoredPhotoSearch
    }),
    photos: (id: string) => selectPhotos.all(id),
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
    async savePhoto(searchId: string, photos: PhotoStorage, bytes: Uint8Array, mediaType: ImageType): Promise<StoredPhoto> {
      return (await this.savePhotos(searchId, photos, [{ bytes, mediaType }]))[0]!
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

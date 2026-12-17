import { randomUUID } from 'node:crypto'
import type Database from 'better-sqlite3'
import type { InventoryChange } from '../inventory/service.ts'
import { buildItemDocument, buildPlaceDocument, type InventoryDocument, type ItemSource, type PlaceSource } from './documents.ts'

export interface IndexJob { id: number; documentId: number; generation: string; expectedHash: string; modelId: string; text: string }
export interface RagStatus { generation: string | null; modelId: string | null; total: number; ready: number; failed: number; mode: 'ready' | 'building' | 'unavailable' }
export interface RagIndexStore {
  syncChanges(changes: InventoryChange[]): void
  syncAll(): void
  startGeneration(modelId: string): string
  claimJob(now: string): IndexJob | null
  completeJob(job: IndexJob, vector: number[]): boolean
  failJob(job: IndexJob, code: string, now: string): void
  recoverJobs(): number
  getStatus(): RagStatus
  isFtsAvailable(): boolean
}

interface PlaceDbRow extends PlaceSource {}
interface ItemDbRow extends ItemSource { place_id: number }
interface JobRow { id: number; document_id: number; generation: string; expected_hash: string; model_id: string; document_text: string }

export function createRagIndexStore(db: Database.Database): RagIndexStore {
  let ftsAvailable = false
  try {
    db.exec(`
      CREATE VIRTUAL TABLE IF NOT EXISTS rag_documents_fts USING fts5(
        normalized_text, content='rag_documents', content_rowid='id', tokenize='unicode61 remove_diacritics 0'
      );
      CREATE TRIGGER IF NOT EXISTS rag_documents_fts_insert AFTER INSERT ON rag_documents BEGIN
        INSERT INTO rag_documents_fts(rowid, normalized_text) VALUES (new.id, new.normalized_text);
      END;
      CREATE TRIGGER IF NOT EXISTS rag_documents_fts_delete AFTER DELETE ON rag_documents BEGIN
        INSERT INTO rag_documents_fts(rag_documents_fts, rowid, normalized_text) VALUES ('delete', old.id, old.normalized_text);
      END;
      CREATE TRIGGER IF NOT EXISTS rag_documents_fts_update AFTER UPDATE OF normalized_text ON rag_documents BEGIN
        INSERT INTO rag_documents_fts(rag_documents_fts, rowid, normalized_text) VALUES ('delete', old.id, old.normalized_text);
        INSERT INTO rag_documents_fts(rowid, normalized_text) VALUES (new.id, new.normalized_text);
      END;
    `)
    db.prepare("INSERT INTO rag_documents_fts(rag_documents_fts) VALUES ('rebuild')").run()
    ftsAvailable = true
  } catch {
    db.exec('DROP TRIGGER IF EXISTS rag_documents_fts_insert; DROP TRIGGER IF EXISTS rag_documents_fts_delete; DROP TRIGGER IF EXISTS rag_documents_fts_update;')
  }
  const activeGenerations = db.prepare("SELECT id, model_id FROM rag_generations WHERE state IN ('active', 'building')")
  const enqueue = db.prepare(`INSERT OR IGNORE INTO rag_jobs (document_id, generation, expected_hash, status, attempts, available_at)
    VALUES (?, ?, ?, 'queued', 0, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))`)

  function queueDocument(documentId: number, hash: string): void {
    const generations = activeGenerations.all() as { id: string; model_id: string }[]
    db.prepare("UPDATE rag_jobs SET status = 'superseded' WHERE document_id = ? AND status IN ('queued','running','failed') AND expected_hash <> ?").run(documentId, hash)
    for (const generation of generations) enqueue.run(documentId, generation.id, hash)
  }

  function upsertDocument(document: InventoryDocument): void {
    const current = db.prepare('SELECT id, text_hash FROM rag_documents WHERE entity_type = ? AND entity_id = ?')
      .get(document.entityType, document.entityId) as { id: number; text_hash: string } | undefined
    db.prepare(`INSERT INTO rag_documents (entity_type, entity_id, place_id, document_text, normalized_text, source_revision, place_revision, text_hash, document_format_version)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(entity_type, entity_id) DO UPDATE SET place_id=excluded.place_id, document_text=excluded.document_text,
      normalized_text=excluded.normalized_text, source_revision=excluded.source_revision, place_revision=excluded.place_revision,
      text_hash=excluded.text_hash, document_format_version=excluded.document_format_version`)
      .run(document.entityType, document.entityId, document.placeId, document.documentText, document.normalizedText, document.sourceRevision, document.placeRevision, document.textHash, document.documentFormatVersion)
    const row = db.prepare('SELECT id FROM rag_documents WHERE entity_type = ? AND entity_id = ?').get(document.entityType, document.entityId) as { id: number }
    if (!current || current.text_hash !== document.textHash) queueDocument(row.id, document.textHash)
  }

  function refreshPlace(placeId: number): void {
    const place = db.prepare('SELECT id, name, location, hint, revision FROM places WHERE id = ?').get(placeId) as PlaceDbRow | undefined
    if (!place) return
    upsertDocument(buildPlaceDocument(place))
    const items = db.prepare(`SELECT id, place_id AS placeId, name, details, revision FROM items WHERE place_id = ?`).all(placeId) as ItemDbRow[]
    for (const item of items) upsertDocument(buildItemDocument(item, place))
  }

  return {
    syncAll() {
      const placeIds = (db.prepare('SELECT id FROM places').all() as { id: number }[]).map((row) => row.id)
      for (const id of placeIds) refreshPlace(id)
    },
    syncChanges(changes) {
      const affected = new Set<number>()
      for (const change of changes) {
        if (change.entity === 'place' && change.deleted) {
          db.prepare("DELETE FROM rag_documents WHERE (entity_type = 'place' AND entity_id = ?) OR place_id = ?").run(change.id, change.id)
          continue
        }
        if (change.entity === 'item' && change.deleted) {
          db.prepare("DELETE FROM rag_documents WHERE entity_type = 'item' AND entity_id = ?").run(change.id)
        }
        for (const id of change.affectedPlaceIds) affected.add(id)
      }
      for (const id of affected) refreshPlace(id)
    },
    startGeneration(modelId) {
      const active = db.prepare("SELECT id FROM rag_generations WHERE state = 'active' AND model_id = ?").get(modelId) as { id: string } | undefined
      if (active) return active.id
      const existing = db.prepare("SELECT id FROM rag_generations WHERE state = 'building' AND model_id = ? ORDER BY created_at DESC LIMIT 1").get(modelId) as { id: string } | undefined
      if (existing) return existing.id
      const id = randomUUID()
      db.prepare("INSERT INTO rag_generations (id, model_id, format_version, state, created_at, updated_at) VALUES (?, ?, 1, 'building', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))").run(id, modelId)
      const documents = db.prepare('SELECT id, text_hash FROM rag_documents').all() as { id: number; text_hash: string }[]
      for (const document of documents) enqueue.run(document.id, id, document.text_hash)
      if (documents.length === 0) {
        db.prepare("UPDATE rag_generations SET state='building' WHERE state='active'").run()
        db.prepare("UPDATE rag_generations SET state='active' WHERE id=?").run(id)
      }
      return id
    },
    claimJob(now) {
      const run = db.transaction(() => {
        const row = db.prepare(`SELECT j.id, j.document_id, j.generation, j.expected_hash, g.model_id, d.document_text
          FROM rag_jobs j JOIN rag_generations g ON g.id=j.generation JOIN rag_documents d ON d.id=j.document_id
          WHERE j.status='queued' AND j.available_at <= ? AND d.text_hash=j.expected_hash ORDER BY j.id LIMIT 1`).get(now) as JobRow | undefined
        if (!row) return null
        db.prepare("UPDATE rag_jobs SET status='running', attempts=attempts+1 WHERE id=? AND status='queued'").run(row.id)
        return { id: row.id, documentId: row.document_id, generation: row.generation, expectedHash: row.expected_hash, modelId: row.model_id, text: row.document_text }
      })
      return run()
    },
    completeJob(job, vector) {
      if (!vector.length || vector.some((value) => !Number.isFinite(value)) || vector.every((value) => value === 0)) throw new Error('invalid_vector')
      const run = db.transaction(() => {
        const row = db.prepare('SELECT text_hash FROM rag_documents WHERE id=?').get(job.documentId) as { text_hash: string } | undefined
        const generation = db.prepare('SELECT dimensions FROM rag_generations WHERE id=?').get(job.generation) as { dimensions: number | null } | undefined
        if (!row || row.text_hash !== job.expectedHash || !generation) {
          db.prepare("UPDATE rag_jobs SET status='superseded' WHERE id=? AND status='running'").run(job.id)
          return false
        }
        if (generation.dimensions !== null && generation.dimensions !== vector.length) throw new Error('embedding_dimensions_mismatch')
        const blob = Buffer.from(new Float32Array(vector).buffer)
        db.prepare('INSERT INTO rag_embeddings (document_id, generation, model_id, dimensions, text_hash, vector) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(document_id,generation) DO UPDATE SET model_id=excluded.model_id, dimensions=excluded.dimensions, text_hash=excluded.text_hash, vector=excluded.vector')
          .run(job.documentId, job.generation, job.modelId, vector.length, job.expectedHash, blob)
        db.prepare('UPDATE rag_generations SET dimensions=COALESCE(dimensions, ?), updated_at=strftime(\'%Y-%m-%dT%H:%M:%fZ\', \'now\') WHERE id=?').run(vector.length, job.generation)
        db.prepare("UPDATE rag_jobs SET status='complete', last_error_code=NULL WHERE id=? AND status='running'").run(job.id)
        const remaining = db.prepare(`SELECT COUNT(*) AS count FROM rag_jobs j JOIN rag_documents d ON d.id=j.document_id
          WHERE j.generation=? AND j.status IN ('queued','running','failed') AND j.expected_hash=d.text_hash`).get(job.generation) as { count: number }
        if (remaining.count === 0) {
          db.prepare("UPDATE rag_generations SET state='building', updated_at=strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE state='active'").run()
          db.prepare("UPDATE rag_generations SET state='active', updated_at=strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id=? AND state='building'").run(job.generation)
        }
        return true
      })
      return run()
    },
    failJob(job, code, now) {
      const run = db.transaction(() => {
        const row = db.prepare('SELECT attempts FROM rag_jobs WHERE id=? AND status=\'running\'').get(job.id) as { attempts: number } | undefined
        if (!row) return
        const delays = [1, 5, 30, 120]
        const delay = delays[row.attempts - 1]
        if (delay === undefined) db.prepare("UPDATE rag_jobs SET status='failed', last_error_code=? WHERE id=?").run(code, job.id)
        else db.prepare("UPDATE rag_jobs SET status='queued', available_at=?, last_error_code=? WHERE id=?").run(new Date(Date.parse(now) + delay * 1000).toISOString(), code, job.id)
      })
      run()
    },
    recoverJobs() {
      return db.prepare("UPDATE rag_jobs SET status='queued' WHERE status='running'").run().changes
    },
    getStatus() {
      const generation = db.prepare("SELECT id, model_id, state FROM rag_generations WHERE state IN ('active','building') ORDER BY CASE state WHEN 'active' THEN 0 ELSE 1 END LIMIT 1").get() as { id: string; model_id: string; state: 'active'|'building' } | undefined
      if (!generation) return { generation: null, modelId: null, total: 0, ready: 0, failed: 0, mode: 'unavailable' }
      const total = (db.prepare('SELECT COUNT(*) AS count FROM rag_documents').get() as { count: number }).count
      const ready = (db.prepare('SELECT COUNT(*) AS count FROM rag_embeddings e JOIN rag_documents d ON d.id=e.document_id AND d.text_hash=e.text_hash WHERE e.generation=?').get(generation.id) as { count: number }).count
      const failed = (db.prepare(`SELECT COUNT(*) AS count FROM rag_jobs j JOIN rag_documents d ON d.id=j.document_id
        WHERE j.generation=? AND j.status='failed' AND j.expected_hash=d.text_hash`).get(generation.id) as { count: number }).count
      return { generation: generation.id, modelId: generation.model_id, total, ready, failed, mode: generation.state === 'active' && ready === total ? 'ready' : 'building' }
    },
    isFtsAvailable() { return ftsAvailable },
  }
}

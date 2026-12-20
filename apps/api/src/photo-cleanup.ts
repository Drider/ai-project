import type Database from 'better-sqlite3'
import type { PhotoStorage } from './photos.ts'

export interface PermanentPhotoStorage extends PhotoStorage {
  listNames(): Promise<string[]>
}

export function createPermanentPhotoCleanup(db: Database.Database, photos: PermanentPhotoStorage) {
  const isOwned = db.prepare('SELECT 1 FROM photos WHERE file_name=? UNION ALL SELECT 1 FROM item_photos WHERE file_name=? LIMIT 1')
  const queue = db.prepare('INSERT OR IGNORE INTO photo_file_deletions (file_name) VALUES (?)')
  const clear = db.prepare('DELETE FROM photo_file_deletions WHERE file_name=? AND NOT EXISTS (SELECT 1 FROM photos WHERE file_name=?) AND NOT EXISTS (SELECT 1 FROM item_photos WHERE file_name=?)')

  return {
    async run(scanDiskForOrphans = false): Promise<void> {
      if (scanDiskForOrphans) {
        for (const fileName of await photos.listNames()) {
          if (!isOwned.get(fileName, fileName)) queue.run(fileName)
        }
      }
      const pending = db.prepare('SELECT file_name FROM photo_file_deletions ORDER BY created_at, file_name').all() as { file_name: string }[]
      for (const { file_name: fileName } of pending) {
        if (isOwned.get(fileName, fileName)) {
          db.prepare('DELETE FROM photo_file_deletions WHERE file_name=?').run(fileName)
          continue
        }
        try {
          await photos.remove(fileName)
          clear.run(fileName, fileName, fileName)
        } catch {
          // Keep the row so the next scheduled run retries this file.
        }
      }
    },
  }
}

import { randomUUID } from 'node:crypto'
import { copyFile, mkdir, rm, stat } from 'node:fs/promises'
import { dirname, resolve, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { spawnSync } from 'node:child_process'
import Database from 'better-sqlite3'

export interface BackupSummary {
  path: string
  integrity: 'ok'
  userVersion: number
  places: number
  items: number
  photos: number
  conversations: number
  events: number
  actions: number
  conversationPhotos: number
  conversationPhotosPath: string
}

export function verifyDatabaseBackup(path: string): BackupSummary {
  const db = new Database(path, { readonly: true, fileMustExist: true })
  try {
    const integrity = db.pragma('integrity_check', { simple: true }) as string
    if (integrity !== 'ok') throw new Error('backup_integrity_failed')
    const count = (table: string) => {
      if (!/^[a-z_]+$/u.test(table)) throw new Error('invalid_table')
      return Number((db.prepare('SELECT COUNT(*) AS count FROM ' + table).get() as { count: number }).count)
    }
    return {
      path: resolve(path),
      integrity: 'ok',
      userVersion: db.pragma('user_version', { simple: true }) as number,
      places: count('places'),
      items: count('items'),
      photos: count('photos'),
      conversations: count('assistant_conversations'),
      events: count('assistant_events'),
      actions: count('assistant_actions'),
      conversationPhotos: count('assistant_conversation_photos'),
      conversationPhotosPath: resolve(path + '.photo-search-files'),
    }
  } finally { db.close() }
}

function removeTemporaryPhotoSearches(path: string): string[] {
  const db = new Database(path, { fileMustExist: true })
  try {
    if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'photo_searches'").get()) return []
    db.pragma('secure_delete = ON')
    db.transaction(() => {
      db.exec(`
        DELETE FROM photo_item_actions WHERE conversation_id IS NULL;
        DELETE FROM photo_searches WHERE continued_conversation_id IS NULL;
        DELETE FROM photo_search_files
          WHERE id NOT IN (SELECT photo_id FROM assistant_conversation_photos)
            AND id NOT IN (SELECT photo_id FROM photo_search_attachments);
      `)
    })()
    db.exec('VACUUM')
    return (db.prepare('SELECT DISTINCT f.file_name FROM photo_search_files f JOIN assistant_conversation_photos p ON p.photo_id=f.id ORDER BY f.file_name').all() as { file_name: string }[]).map(({ file_name }) => file_name)
  } finally { db.close() }
}

export async function createDatabaseBackup(sourcePath: string, destinationDirectory: string): Promise<BackupSummary> {
  const source = resolve(sourcePath)
  const destination = resolve(destinationDirectory)
  const sourceInfo = await stat(source).catch(() => null)
  if (!sourceInfo?.isFile()) throw new Error('source_database_missing')
  await mkdir(destination, { recursive: true })
  const stamp = new Date().toISOString().replaceAll(':', '').replaceAll('-', '').replaceAll('.', '')
  const target = join(destination, 'inventory-' + stamp + '-' + randomUUID() + '.sqlite')
  const conversationPhotosPath = target + '.photo-search-files'
  const db = new Database(source, { readonly: true, fileMustExist: true })
  try {
    try { await db.backup(target) }
    finally { db.close() }
    const conversationPhotoNames = removeTemporaryPhotoSearches(target)
    if (conversationPhotoNames.length) {
      await mkdir(conversationPhotosPath, { recursive: true })
      const sourcePhotoDirectory = join(dirname(source), 'photo-search-files')
      await Promise.all(conversationPhotoNames.map((fileName) => copyFile(join(sourcePhotoDirectory, fileName), join(conversationPhotosPath, fileName))))
    }
  } catch (error) {
    await rm(target, { force: true })
    await rm(conversationPhotosPath, { recursive: true, force: true })
    throw error
  }

  // Verify with a separate Node process so the copy is independently opened after backup completion.
  const child = spawnSync(process.execPath, [fileURLToPath(import.meta.url), '--verify', target], {
    encoding: 'utf8',
    env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '' },
  })
  if (child.status !== 0) throw new Error('backup_verification_failed')
  try { return JSON.parse(child.stdout) as BackupSummary }
  catch { throw new Error('backup_verification_failed') }
}

async function main(args: string[]): Promise<void> {
  if (args[0] === '--verify' && args.length === 2) {
    process.stdout.write(JSON.stringify(verifyDatabaseBackup(args[1]!)))
    return
  }
  if (args.length !== 2) {
    process.stderr.write('Usage: node apps/api/scripts/backup-database.ts <sqlite-path> <destination-directory>\n')
    process.exitCode = 2
    return
  }
  try {
    const summary = await createDatabaseBackup(args[0]!, args[1]!)
    process.stdout.write(JSON.stringify(summary) + '\n')
  } catch {
    process.stderr.write('Database backup failed or did not pass integrity verification.\n')
    process.exitCode = 1
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main(process.argv.slice(2))

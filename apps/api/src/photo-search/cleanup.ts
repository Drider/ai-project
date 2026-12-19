import type { createPhotoStorage } from '../photos.ts'
import type { PhotoSearchRepository } from './repository.ts'

export function createPhotoSearchCleanup(
  repository: PhotoSearchRepository,
  storage: ReturnType<typeof createPhotoStorage>,
  now = Date.now,
) {
  let running: Promise<void> | undefined

  async function sweep() {
    repository.expire(now())
    const files = repository.filesToRemove(await storage.listNames())
    for (const file of files) {
      if (repository.fileIsLinked(file)) continue
      try {
        await storage.remove(file)
        repository.fileRemoved(file)
      } catch {
        // Retry on the next sweep. Keep any unlinked row until the file is gone.
        console.warn('Не удалось удалить временный снимок поиска.')
      }
    }
  }

  return {
    run: () => running ??= sweep().finally(() => { running = undefined }),
  }
}

import type { PhotoStorage } from '../photos.ts'
import type { Store } from '../store.ts'

export async function removeUnownedPhotoFile(store: Store, photos: PhotoStorage, fileName: string): Promise<void> {
  if (store.isPhotoFileOwned(fileName)) return
  try {
    await photos.remove(fileName)
    store.finishPhotoDeletion(fileName)
  } catch {
    // The transactional deletion queue keeps the file available for retry.
  }
}

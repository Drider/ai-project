import { Hono } from 'hono'
import type { PhotoStorage } from '../photos.ts'

export function createStorageRoutes(photos: PhotoStorage, warningAtBytes: number, searchPhotos?: PhotoStorage) {
  return new Hono().get('/storage', async (c) => {
    const [permanentBytes, searchBytes] = await Promise.all([
      photos.getUsedBytes(),
      searchPhotos?.getUsedBytes() ?? Promise.resolve(0),
    ])
    const usedBytes = permanentBytes + searchBytes
    return c.json({
      usedBytes,
      warningAtBytes,
      warning: usedBytes >= warningAtBytes,
    })
  })
}

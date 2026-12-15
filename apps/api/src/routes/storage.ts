import { Hono } from 'hono'
import type { PhotoStorage } from '../photos.ts'

export function createStorageRoutes(photos: PhotoStorage, warningAtBytes: number) {
  return new Hono().get('/storage', async (c) => {
    const usedBytes = await photos.getUsedBytes()
    return c.json({
      usedBytes,
      warningAtBytes,
      warning: usedBytes >= warningAtBytes,
    })
  })
}

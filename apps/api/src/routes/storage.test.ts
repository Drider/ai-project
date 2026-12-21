import { describe, expect, it } from 'vitest'
import type { PhotoStorage } from '../photos.ts'
import { createStorageRoutes } from './storage.ts'

function storage(usedBytes: number): PhotoStorage {
  return { getUsedBytes: async () => usedBytes } as PhotoStorage
}

describe('storage routes', () => {
  it('includes configured photo search files in the warning threshold', async () => {
    const app = createStorageRoutes(storage(6), 10, storage(5))

    const response = await app.request('/storage')

    expect(await response.json()).toEqual({ usedBytes: 11, warningAtBytes: 10, warning: true })
  })

  it('keeps the existing storage mode when no second store is configured', async () => {
    const app = createStorageRoutes(storage(6), 10)

    const response = await app.request('/storage')

    expect(await response.json()).toEqual({ usedBytes: 6, warningAtBytes: 10, warning: false })
  })
})

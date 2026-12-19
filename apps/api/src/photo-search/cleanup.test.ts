import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { expect, it, vi } from 'vitest'
import { openDatabase } from '../db.ts'
import { createPhotoStorage } from '../photos.ts'
import { createPhotoSearchRepository } from './repository.ts'
import { createPhotoSearchCleanup } from './cleanup.ts'

it('после перезапуска удаляет просроченные и потерянные файлы и повторяет неудачное удаление', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gde-photo-cleanup-'))
  const dbPath = join(dir, 'inventory.sqlite')
  const photos = createPhotoStorage(join(dir, 'temporary'))
  const bytes = new Uint8Array([0xff, 0xd8, 0xff])
  let db = openDatabase(dbPath)
  try {
    const repository = createPhotoSearchRepository(db)
    repository.create({ id: 'expired', clientRequestId: 'old', digest: 'digest-1', expiresAt: 1800_000 })
    repository.create({ id: 'active', clientRequestId: 'new', digest: 'digest-2', expiresAt: 1800_001 })
    const expired = await repository.savePhoto('expired', photos, bytes, 'image/jpeg')
    const active = await repository.savePhoto('active', photos, bytes, 'image/jpeg')
    const orphan = await photos.save(bytes, 'image/jpeg')
    db.close()
    db = openDatabase(dbPath)
    const remove = vi.fn(photos.remove).mockRejectedValueOnce(new Error('disk busy'))
    const cleanup = createPhotoSearchCleanup(createPhotoSearchRepository(db), { ...photos, remove }, () => 1800_000)
    await cleanup.run()
    await cleanup.run()
    expect(await photos.listNames()).toEqual([active.fileName])
    expect(remove.mock.calls.flat()).toEqual(expect.arrayContaining([expired.fileName, orphan]))
    expect(remove).toHaveBeenCalledTimes(3)
  } finally {
    db.close()
    await rm(dir, { recursive: true, force: true })
  }
})

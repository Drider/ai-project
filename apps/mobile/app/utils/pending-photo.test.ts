import { ref } from 'vue'
import { describe, expect, it, vi } from 'vitest'
import { uploadPendingPhoto } from './pending-photo.ts'

describe('uploadPendingPhoto', () => {
  it('retains the recovered photo when a temporary network error prevents upload', async () => {
    const capture = { placeId: 7, blob: new Blob(['photo'], { type: 'image/jpeg' }) }
    const pending = ref<typeof capture | null>(capture)
    const upload = vi.fn().mockRejectedValue(new Error('offline'))

    await expect(uploadPendingPhoto(pending, upload)).resolves.toMatchObject({ status: 'failed' })
    expect(upload).toHaveBeenCalledWith(7, capture.blob)
    expect(pending.value).toMatchObject({ placeId: 7, blob: capture.blob })
  })

  it('clears only the photo that was successfully uploaded', async () => {
    const capture = { placeId: 8, blob: new Blob(['photo'], { type: 'image/jpeg' }) }
    const pending = ref<typeof capture | null>(capture)

    await expect(uploadPendingPhoto(pending, async () => 42)).resolves.toEqual({ status: 'uploaded', photoId: 42 })
    expect(pending.value).toBeNull()
  })
})

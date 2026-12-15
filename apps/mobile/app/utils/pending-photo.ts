import type { Ref } from 'vue'

export interface PendingPhoto {
  placeId: number
  blob: Blob
}

export type PendingPhotoUploadResult =
  | { status: 'empty' }
  | { status: 'failed'; error: unknown }
  | { status: 'uploaded'; photoId: number }

export async function uploadPendingPhoto(
  pending: Ref<PendingPhoto | null>,
  upload: (placeId: number, photo: Blob) => Promise<number>,
): Promise<PendingPhotoUploadResult> {
  const capture = pending.value
  if (!capture) return { status: 'empty' }

  try {
    const photoId = await upload(capture.placeId, capture.blob)
    if (pending.value === capture) pending.value = null
    return { status: 'uploaded', photoId }
  } catch (error) {
    return { status: 'failed', error }
  }
}

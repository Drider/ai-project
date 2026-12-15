import type { RestoredListenerEvent } from '@capacitor/app'
import { Camera, CameraResultType, CameraSource } from '@capacitor/camera'

const PENDING_PLACE_KEY = 'gde-pending-place'

interface CameraPhotoData {
  base64String?: string
  dataUrl?: string
  format?: string
}

function photoBlob(data: CameraPhotoData): Blob | null {
  const encoded = data.base64String ?? data.dataUrl?.split(',').at(-1)
  if (!encoded) return null

  const bytes = Uint8Array.from(atob(encoded), (char) => char.charCodeAt(0))
  const mediaType = data.format?.toLowerCase() === 'png' || data.dataUrl?.startsWith('data:image/png')
    ? 'image/png'
    : 'image/jpeg'

  return new Blob([bytes], { type: mediaType })
}

function isCancelled(error: unknown): boolean {
  const message = error instanceof Error
    ? error.message
    : typeof error === 'string'
      ? error
      : typeof error === 'object' && error !== null && 'message' in error
        ? String(error.message)
        : String(error)
  return /user cancelled photos app|user canceled photos app/i.test(message)
}

export async function takePhoto(placeId: number): Promise<Blob | null> {
  localStorage.setItem(PENDING_PLACE_KEY, String(placeId))
  try {
    const photo = await Camera.getPhoto({
      quality: 80,
      width: 1600,
      height: 1600,
      resultType: CameraResultType.Base64,
      source: CameraSource.Camera,
    })
    return photoBlob(photo)
  } catch (error) {
    if (isCancelled(error)) return null
    throw error
  } finally {
    localStorage.removeItem(PENDING_PLACE_KEY)
  }
}

export async function restorePhoto(event: RestoredListenerEvent): Promise<{ placeId: number; photo: Blob } | null> {
  if (event.pluginId !== 'Camera' || event.methodName !== 'getPhoto') return null

  const placeId = Number(localStorage.getItem(PENDING_PLACE_KEY))
  localStorage.removeItem(PENDING_PLACE_KEY)
  if (!event.success || !Number.isSafeInteger(placeId) || placeId <= 0) return null

  try {
    const photo = photoBlob((event.data ?? {}) as CameraPhotoData)
    return photo ? { placeId, photo } : null
  } catch {
    return null
  }
}

import type { RestoredListenerEvent } from '@capacitor/app'
import { Camera, CameraResultType, CameraSource } from '@capacitor/camera'

const PENDING_PLACE_KEY = 'gde-pending-place'
const CAMERA_TARGET_KEY = 'gde-camera-target'

type CameraTarget = { kind: 'place'; placeId: number } | { kind: 'quick-search'; photoIndex?: number; photoCount?: number; question?: string }
export type RestoredPhoto = CameraTarget & { photo: Blob }
let captureInProgress = false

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

export function takePhoto(placeId: number): Promise<Blob | null> {
  return takeCameraPhoto({ kind: 'place', placeId })
}

export function takeQuickSearchPhoto(photoIndex?: number, photoCount = 1, question?: string): Promise<Blob | null> {
  return takeCameraPhoto({ kind: 'quick-search', ...(photoIndex !== undefined ? { photoIndex } : {}), photoCount, ...(question ? { question } : {}) })
}

async function takeCameraPhoto(target: CameraTarget): Promise<Blob | null> {
  if (captureInProgress) return null
  captureInProgress = true
  try {
    localStorage.removeItem(PENDING_PLACE_KEY)
    localStorage.setItem(CAMERA_TARGET_KEY, target.kind === 'place' ? String(target.placeId) : `quick-search:${target.photoIndex ?? '-'}:${target.photoCount ?? 1}`)
    if (target.kind === 'quick-search' && target.question) localStorage.setItem('gde-camera-question', target.question.slice(0, 500))
    else localStorage.removeItem('gde-camera-question')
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
    captureInProgress = false
    localStorage.removeItem(CAMERA_TARGET_KEY)
    localStorage.removeItem('gde-camera-question')
  }
}

export async function restorePhoto(event: RestoredListenerEvent): Promise<RestoredPhoto | null> {
  if (event.pluginId !== 'Camera' || event.methodName !== 'getPhoto') return null

  const saved = localStorage.getItem(CAMERA_TARGET_KEY) ?? localStorage.getItem(PENDING_PLACE_KEY)
  const savedQuestion = localStorage.getItem('gde-camera-question')
  captureInProgress = false
  localStorage.removeItem(CAMERA_TARGET_KEY)
  localStorage.removeItem(PENDING_PLACE_KEY)
  localStorage.removeItem('gde-camera-question')
  if (!event.success) return null
  const placeId = Number(saved)
  const searchMatch = saved?.match(/^quick-search:(-|\d+):(\d+)$/u) ?? (saved === 'quick-search' ? ['quick-search', '-', '1'] : null)
  const photoCount = Number(searchMatch?.[2])
  const target: CameraTarget | null = searchMatch && Number.isInteger(photoCount) && photoCount >= 1 && photoCount <= 3
    ? { kind: 'quick-search', ...(searchMatch[1] !== '-' ? { photoIndex: Number(searchMatch[1]) } : {}), photoCount, ...(savedQuestion ? { question: savedQuestion } : {}) }
    : Number.isSafeInteger(placeId) && placeId > 0 ? { kind: 'place', placeId } : null
  if (!target) return null

  try {
    const photo = photoBlob((event.data ?? {}) as CameraPhotoData)
    return photo ? { ...target, photo } : null
  } catch {
    return null
  }
}

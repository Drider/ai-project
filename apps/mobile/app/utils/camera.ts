import type { RestoredListenerEvent } from '@capacitor/app'
import { Camera, CameraResultType, CameraSource } from '@capacitor/camera'

const PENDING_PLACE_KEY = 'gde-pending-place'
const CAMERA_TARGET_KEY = 'gde-camera-target'

export type QuickSearchCameraTarget = { photoIndex?: number; photoCount?: number; question?: string }
export type AssistantCameraTarget = { conversationId: string; photoIndex: number; photoCount: number; question: string }
type CameraTarget = { kind: 'place'; placeId: number } | ({ kind: 'quick-search' } & QuickSearchCameraTarget) | ({ kind: 'assistant' } & AssistantCameraTarget)
export type RestoredQuickSearchPhoto = { photo: Blob; target: QuickSearchCameraTarget }
export type RestoredAssistantPhoto = { photo: Blob; target: AssistantCameraTarget }
export type RestoredPhoto = { kind: 'place'; placeId: number; photo: Blob } | ({ kind: 'quick-search' } & RestoredQuickSearchPhoto) | ({ kind: 'assistant' } & RestoredAssistantPhoto)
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

export function takeQuickSearchPhoto(target: QuickSearchCameraTarget = {}): Promise<Blob | null> {
  const photoCount = target.photoCount ?? 1
  if (!Number.isInteger(photoCount) || photoCount < 1 || photoCount > 3) return Promise.resolve(null)
  if (target.photoIndex !== undefined && (!Number.isInteger(target.photoIndex) || target.photoIndex < 0 || target.photoIndex >= photoCount)) return Promise.resolve(null)
  if (target.question !== undefined && target.question.length > 500) return Promise.resolve(null)
  return takeCameraPhoto({ kind: 'quick-search', ...target, photoCount })
}

export function takeAssistantPhoto(target: AssistantCameraTarget): Promise<Blob | null> {
  if (!target.conversationId || target.conversationId.length > 100) return Promise.resolve(null)
  if (!Number.isInteger(target.photoCount) || target.photoCount < 1 || target.photoCount > 3) return Promise.resolve(null)
  if (!Number.isInteger(target.photoIndex) || target.photoIndex < 0 || target.photoIndex >= target.photoCount) return Promise.resolve(null)
  if (target.question.length > 2000) return Promise.resolve(null)
  return takeCameraPhoto({ kind: 'assistant', ...target })
}

async function takeCameraPhoto(target: CameraTarget): Promise<Blob | null> {
  if (captureInProgress) return null
  captureInProgress = true
  try {
    localStorage.removeItem(PENDING_PLACE_KEY)
    localStorage.setItem(CAMERA_TARGET_KEY, target.kind === 'place' ? String(target.placeId) : JSON.stringify({ kind: target.kind, ...(target.kind === 'assistant' ? { conversationId: target.conversationId } : {}), photoIndex: target.photoIndex, photoCount: target.photoCount ?? 1, question: target.question }))
    localStorage.removeItem('gde-camera-question')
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
  const assistantTarget = parseAssistantTarget(saved)
  const searchTarget = parseQuickSearchTarget(saved, savedQuestion)
  const target: CameraTarget | null = assistantTarget
    ? { kind: 'assistant', ...assistantTarget }
    : searchTarget
    ? { kind: 'quick-search', ...searchTarget }
    : Number.isSafeInteger(placeId) && placeId > 0 ? { kind: 'place', placeId } : null
  if (!target) return null

  try {
    const photo = photoBlob((event.data ?? {}) as CameraPhotoData)
    if (!photo) return null
    return target.kind === 'quick-search'
      ? { kind: target.kind, photo, target: { photoIndex: target.photoIndex, photoCount: target.photoCount, question: target.question } }
      : target.kind === 'assistant'
        ? { kind: target.kind, photo, target: { conversationId: target.conversationId, photoIndex: target.photoIndex, photoCount: target.photoCount, question: target.question } }
      : { ...target, photo }
  } catch {
    return null
  }
}

function parseAssistantTarget(saved: string | null): AssistantCameraTarget | null {
  if (!saved?.startsWith('{')) return null
  try {
    const parsed = JSON.parse(saved) as { kind?: unknown; conversationId?: unknown; photoIndex?: unknown; photoCount?: unknown; question?: unknown }
    if (parsed.kind !== 'assistant' || typeof parsed.conversationId !== 'string' || typeof parsed.question !== 'string') return null
    const { conversationId, photoIndex, photoCount, question } = parsed
    if (!conversationId || conversationId.length > 100 || !Number.isInteger(photoIndex) || !Number.isInteger(photoCount) || (photoCount as number) < 1 || (photoCount as number) > 3 || (photoIndex as number) < 0 || (photoIndex as number) >= (photoCount as number) || question.length > 2000) return null
    return { conversationId, photoIndex: photoIndex as number, photoCount: photoCount as number, question }
  } catch { return null }
}

function parseQuickSearchTarget(saved: string | null, savedQuestion: string | null): QuickSearchCameraTarget | null {
  if (!saved) return null
  let target: QuickSearchCameraTarget | null = null
  if (saved.startsWith('{')) {
    try {
      const parsed = JSON.parse(saved) as { kind?: unknown; photoIndex?: unknown; photoCount?: unknown; question?: unknown }
      if (parsed.kind !== 'quick-search') return null
      target = {
        ...(parsed.photoIndex !== undefined ? { photoIndex: parsed.photoIndex as number } : {}),
        photoCount: parsed.photoCount as number,
        ...(typeof parsed.question === 'string' ? { question: parsed.question } : {}),
      }
    } catch { return null }
  } else {
    const match = saved.match(/^quick-search:(-|\d+):(\d+)$/u) ?? (saved === 'quick-search' ? ['quick-search', '-', '1'] : null)
    if (!match) return null
    target = { ...(match[1] !== '-' ? { photoIndex: Number(match[1]) } : {}), photoCount: Number(match[2]) }
  }
  const count = target.photoCount
  if (!Number.isInteger(count) || count! < 1 || count! > 3) return null
  if (target.photoIndex !== undefined && (!Number.isInteger(target.photoIndex) || target.photoIndex < 0 || target.photoIndex >= count!)) return null
  const question = target.question ?? savedQuestion ?? undefined
  if (question !== undefined && question.length > 500) return null
  return { ...target, ...(question ? { question } : {}) }
}

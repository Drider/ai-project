import type { RestoredListenerEvent } from '@capacitor/app'
import { Camera } from '@capacitor/camera'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { restorePhoto, takePhoto } from './camera'

vi.mock('@capacitor/camera', () => ({
  Camera: { getPhoto: vi.fn() },
  CameraResultType: { Base64: 'base64' },
  CameraSource: { Camera: 'CAMERA' },
}))

function restoredEvent(pluginId: string, success = true, data?: unknown): RestoredListenerEvent {
  return { pluginId, methodName: 'getPhoto', success, data }
}

describe('camera recovery', () => {
  beforeEach(() => {
    localStorage.clear()
    vi.clearAllMocks()
  })

  it('возвращает снимок в коробку, для которой открыли камеру', async () => {
    localStorage.setItem('gde-pending-place', '7')
    const result = await restorePhoto(restoredEvent('Camera', true, {
      base64String: 'AQIDBA==',
      format: 'jpeg',
    }))

    expect(result?.placeId).toBe(7)
    expect(result?.photo.type).toBe('image/jpeg')
    expect(result?.photo.size).toBe(4)
    expect(localStorage.getItem('gde-pending-place')).toBeNull()
  })

  it('игнорирует восстановление от другого плагина', async () => {
    localStorage.setItem('gde-pending-place', '7')

    await expect(restorePhoto(restoredEvent('OtherPlugin'))).resolves.toBeNull()
    expect(localStorage.getItem('gde-pending-place')).toBe('7')
  })

  it('возвращает null, если пользователь отменил съёмку', async () => {
    vi.mocked(Camera.getPhoto).mockRejectedValue(new Error('User cancelled photos app.'))

    await expect(takePhoto(7)).resolves.toBeNull()
    expect(localStorage.getItem('gde-pending-place')).toBeNull()
  })
})

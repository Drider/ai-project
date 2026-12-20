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

    expect(result).toMatchObject({ kind: 'place', placeId: 7 })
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

it('после выгрузки приложения возвращает снимок быстрому поиску и не прикрепляет его к коробке', async () => {
  localStorage.clear()
  const { takeQuickSearchPhoto } = await import('./camera')
  vi.mocked(Camera.getPhoto).mockImplementationOnce(() => new Promise(() => {}))
  localStorage.setItem('gde-pending-place', '7')
  void takeQuickSearchPhoto()

  const event = restoredEvent('Camera', true, { base64String: 'AQIDBA==', format: 'jpeg' })
  await expect(restorePhoto(event)).resolves.toMatchObject({ kind: 'quick-search', photo: expect.any(Blob), photoCount: 1 })
  await expect(restorePhoto(event)).resolves.toBeNull()
})

it('восстанавливает снимок камеры в слоте быстрого поиска, который переснимали', async () => {
  localStorage.clear()
  const { takeQuickSearchPhoto } = await import('./camera')
  vi.mocked(Camera.getPhoto).mockImplementationOnce(() => new Promise(() => {}))
  void takeQuickSearchPhoto(2, 3)

  await expect(restorePhoto(restoredEvent('Camera', true, { base64String: 'AQIDBA==', format: 'jpeg' })))
    .resolves.toMatchObject({ kind: 'quick-search', photoIndex: 2, photo: expect.any(Blob) })
})

it('сохраняет индекс и число кадров для свежего компонента после перезапуска', async () => {
  localStorage.clear()
  const { takeQuickSearchPhoto } = await import('./camera')
  vi.mocked(Camera.getPhoto).mockImplementationOnce(() => new Promise(() => {}))
  void takeQuickSearchPhoto(1, 3)
  await expect(restorePhoto(restoredEvent('Camera', true, { base64String: 'AQIDBA==', format: 'jpeg' })))
    .resolves.toMatchObject({ kind: 'quick-search', photoIndex: 1, photoCount: 3 })
})

it('восстанавливает введённый вопрос и очищает его из временных camera metadata', async () => {
  localStorage.clear()
  const { takeQuickSearchPhoto } = await import('./camera')
  vi.mocked(Camera.getPhoto).mockImplementationOnce(() => new Promise(() => {}))
  void takeQuickSearchPhoto(1, 3, 'Где такой P10F?')
  expect(localStorage.getItem('gde-camera-question')).toBe('Где такой P10F?')
  const restored = await restorePhoto(restoredEvent('Camera', true, { base64String: 'AQIDBA==', format: 'jpeg' }))
  expect(restored).toMatchObject({ kind: 'quick-search', question: 'Где такой P10F?' })
  expect(localStorage.getItem('gde-camera-question')).toBeNull()
})

it('удаляет временный вопрос после завершения или отмены съёмки', async () => {
  const { takeQuickSearchPhoto } = await import('./camera')
  vi.mocked(Camera.getPhoto).mockResolvedValueOnce({ base64String: 'AQIDBA==', format: 'jpeg' } as never)
  await takeQuickSearchPhoto(0, 1, 'Где такой P10F?')
  expect(localStorage.getItem('gde-camera-question')).toBeNull()
  vi.mocked(Camera.getPhoto).mockRejectedValueOnce(new Error('User cancelled photos app.'))
  await expect(takeQuickSearchPhoto(0, 1, 'А где коробка?')).resolves.toBeNull()
  expect(localStorage.getItem('gde-camera-question')).toBeNull()
})

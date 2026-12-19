import { mountSuspended } from '@nuxt/test-utils/runtime'
import { useNuxtApp } from '#app'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises } from '@vue/test-utils'
import type { PhotoSearchView } from '@gde/contracts'
import PhotoSearch from './PhotoSearch.vue'

let startPhotoSearch: ReturnType<typeof vi.spyOn>
let selectPhotoCandidate: ReturnType<typeof vi.spyOn>

const capture = new Blob(['image'], { type: 'image/jpeg' })
const candidates = [
  { id: 'first', name: 'Приёмник', details: 'P10F', photoIndexes: [0] },
  { id: 'second', name: 'Приёмник', details: 'P6F V5', photoIndexes: [0] },
]

function choice(): PhotoSearchView {
  return { id: 'search', expiresAt: new Date(Date.now() + 1800_000).toISOString(), photoIds: ['photo'], candidates, state: 'choose', selectedId: null, query: null, matches: [] }
}

beforeEach(() => {
  sessionStorage.clear()
  vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:photo-search-fixture')
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined)
  const { $api } = useNuxtApp()
  startPhotoSearch = vi.spyOn($api, 'startPhotoSearch').mockResolvedValue(choice())
  selectPhotoCandidate = vi.spyOn($api, 'selectPhotoCandidate')
})
afterEach(() => {
  sessionStorage.clear()
  vi.restoreAllMocks()
})

describe('PhotoSearch', () => {
  it('показывает возвращённый снимок до отправки и позволяет удалить его', async () => {
    const wrapper = await mountSuspended(PhotoSearch, { props: { restoredPhoto: capture } })
    expect(wrapper.get('img').attributes('alt')).toBe('Снимок для поиска')
    expect(startPhotoSearch).not.toHaveBeenCalled()
    await wrapper.findAll('button').find((button) => button.text() === 'Убрать снимок')!.trigger('click')
    expect(wrapper.find('img').exists()).toBe(false)
    wrapper.unmount()
  })

  it('ищет по выбранной цели, затем меняет цель и фразу без отправки фото', async () => {
    const result = { ...choice(), state: 'results', selectedId: 'second', query: 'Приёмник P6F V5' }
    selectPhotoCandidate.mockResolvedValueOnce(result).mockResolvedValueOnce({ ...result, selectedId: 'first', query: 'P10F маркировка' })
    const wrapper = await mountSuspended(PhotoSearch, { props: { restoredPhoto: capture } })
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(wrapper.text()).toContain('P6F V5')
    await wrapper.get('select').setValue('second')
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(wrapper.text()).toContain('Не нашлось')
    await wrapper.get('select').setValue('first')
    await wrapper.get('input[type="text"]').setValue('P10F маркировка')
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(selectPhotoCandidate).toHaveBeenLastCalledWith('search', { candidateId: 'first', query: 'P10F маркировка' })
    expect(startPhotoSearch).toHaveBeenCalledTimes(1)
    expect(wrapper.text()).toContain('P10F')
    wrapper.unmount()
  })
})

it('скрывает карточки предыдущей цели, даже если следующий поиск завершился ошибкой', async () => {
  startPhotoSearch.mockResolvedValue({ ...choice(), state: 'results', selectedId: 'second', query: 'Приёмник P6F V5', matches: [{
    place: { id: 2, name: 'Коробка P6F', location: 'Ящик' }, photoIds: [], items: [], confidence: 'exact',
  }] })
  selectPhotoCandidate.mockRejectedValue(new Error('offline'))
  const wrapper = await mountSuspended(PhotoSearch, { props: { restoredPhoto: capture } })
  await wrapper.get('form').trigger('submit')
  await flushPromises()
  expect(wrapper.text()).toContain('Коробка P6F')
  await wrapper.get('select').setValue('first')
  expect(wrapper.text()).not.toContain('Коробка P6F')
  await wrapper.get('form').trigger('submit')
  await flushPromises()
  expect(wrapper.get('[role="alert"]').text()).toContain('Попробуйте ещё раз')
  expect(wrapper.text()).not.toContain('Коробка P6F')
  wrapper.unmount()
})

it('сохраняет новый снимок, когда предыдущий поиск истёк во время съёмки', async () => {
  let finishCapture!: (photo: Blob) => void
  const camera = new Promise<Blob>((resolve) => { finishCapture = resolve })
  const wrapper = await mountSuspended(PhotoSearch, { props: { restoredPhoto: capture, takePhoto: () => camera } })
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    startPhotoSearch.mockResolvedValueOnce({ ...choice(), expiresAt: new Date(Date.now() + 1000).toISOString() })
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    const cameraButton = wrapper.findAll('button').find((button) => button.text() === 'Снять')!
    await cameraButton.trigger('click')
    await vi.advanceTimersByTimeAsync(1000)
    expect(wrapper.get('[role="alert"]').text()).toContain('Срок поиска истёк')
    finishCapture(capture)
    await flushPromises()
    expect(wrapper.get('img').attributes('alt')).toBe('Снимок для поиска')
    expect(wrapper.get('form button').text()).toBe('Найти')
  } finally {
    wrapper.unmount()
    vi.useRealTimers()
  }
})

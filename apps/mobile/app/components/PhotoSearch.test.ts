import { mountSuspended } from '@nuxt/test-utils/runtime'
import { useNuxtApp } from '#app'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises } from '@vue/test-utils'
import type { PhotoItemActionView, PhotoSearchView } from '@gde/contracts'
import PhotoSearch from './PhotoSearch.vue'

let startPhotoSearch: ReturnType<typeof vi.spyOn>
let selectPhotoCandidate: ReturnType<typeof vi.spyOn>

const capture = new Blob(['image'], { type: 'image/jpeg' })
const candidates = [
  { id: 'first', name: 'Приёмник', details: 'P10F', photoIndexes: [0] },
  { id: 'second', name: 'Приёмник', details: 'P6F V5', photoIndexes: [0] },
]

function choice(): PhotoSearchView {
  return { id: 'search', expiresAt: new Date(Date.now() + 1800_000).toISOString(), photoIds: ['photo'], candidates, state: 'choose', selectedId: null, query: null, question: null, answer: null, answerNeedsRefresh: false, answerSources: [], matches: [] }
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
    const wrapper = await mountSuspended(PhotoSearch, { props: { restoredCapture: { photo: capture, target: {} } } })
    expect(wrapper.get('img').attributes('alt')).toBe('Снимок 1 для поиска')
    expect(startPhotoSearch).not.toHaveBeenCalled()
    await wrapper.findAll('button').find((button) => button.text() === 'Убрать снимок')!.trigger('click')
    expect(wrapper.find('img').exists()).toBe(false)
    wrapper.unmount()
  })

  it('добавляет до трёх кадров, позволяет убрать отдельный кадр и отправляет вопрос', async () => {
    const wrapper = await mountSuspended(PhotoSearch, { props: { takePhoto: async () => capture } })
    const shoot = wrapper.findAll('button').find((button) => button.text() === 'Снять')!
    await shoot.trigger('click')
    await flushPromises()
    await shoot.trigger('click')
    await flushPromises()
    expect(wrapper.text()).toContain('2 из 3 кадров заполнено')
    await wrapper.findAll('button').find((button) => button.text() === 'Убрать 1')!.trigger('click')
    expect(wrapper.text()).toContain('1 из 3 кадров заполнено')
    await wrapper.get('input[maxlength="500"]').setValue('Где такой P10F?')
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(startPhotoSearch).toHaveBeenCalledWith(expect.any(String), [capture], 'Где такой P10F?')
    wrapper.unmount()
  })

  it('переснимает выбранный кадр, сохраняя порядок остальных фото', async () => {
    const captures = [new Blob(['one']), new Blob(['two']), new Blob(['three']), new Blob(['replacement'])]
    let index = 0
    const wrapper = await mountSuspended(PhotoSearch, { props: { takePhoto: async () => captures[index++]! } })
    const shoot = wrapper.findAll('button').find((button) => button.text() === 'Снять')!
    for (let frame = 0; frame < 3; frame++) { await shoot.trigger('click'); await flushPromises() }
    await wrapper.findAll('button').find((button) => button.text() === 'Переснять 2')!.trigger('click')
    await flushPromises()
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(startPhotoSearch).toHaveBeenCalledWith(expect.any(String), [captures[0], captures[3], captures[2]], '')
    wrapper.unmount()
  })

  it('восстанавливает Android кадр пересъёмки в существующий индекс', async () => {
    const captures = [new Blob(['one']), new Blob(['two']), new Blob(['three'])]
    let index = 0
    const wrapper = await mountSuspended(PhotoSearch, { props: { takePhoto: async () => captures[index++]! } })
    const shoot = wrapper.findAll('button').find((button) => button.text() === 'Снять')!
    for (let frame = 0; frame < 3; frame++) { await shoot.trigger('click'); await flushPromises() }
    const replacement = new Blob(['restored'])
    await wrapper.setProps({ restoredCapture: { photo: replacement, target: { photoIndex: 1, photoCount: 3 } } })
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(startPhotoSearch).toHaveBeenCalledWith(expect.any(String), [captures[0], replacement, captures[2]], '')
    wrapper.unmount()
  })

  it('восстанавливает кадр в новый компонент, показывает потерянные слоты и просит добавить их заново', async () => {
    const restored = new Blob(['restored'])
    const first = new Blob(['re-added-first'])
    const third = new Blob(['re-added-third'])
    const wrapper = await mountSuspended(PhotoSearch, { props: { restoredCapture: { photo: restored, target: { photoIndex: 1, photoCount: 3 } } } })
    expect(wrapper.text()).toContain('1 из 3 кадров заполнено')
    expect(wrapper.text()).toContain('После перезапуска приложения несохранённые снимки были очищены из памяти')
    expect(wrapper.text()).toContain('Снимок 1 потерян')
    expect(wrapper.text()).toContain('Снимок 3 потерян')
    const fileInput = wrapper.find('input[multiple]')
    Object.defineProperty(fileInput.element, 'files', { configurable: true, value: [first, third] })
    await fileInput.trigger('change')
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(startPhotoSearch).toHaveBeenCalledWith(expect.any(String), [first, restored, third], '')
    wrapper.unmount()
  })

  it('восстанавливает вопрос в новом компоненте после camera recovery', async () => {
    const restored = new Blob(['restored'])
    const wrapper = await mountSuspended(PhotoSearch, { props: { restoredCapture: { photo: restored, target: { photoIndex: 0, photoCount: 1, question: 'Где такой P10F?' } } } })
    expect((wrapper.get('input[maxlength="500"]').element as HTMLInputElement).value).toBe('Где такой P10F?')
    wrapper.unmount()
  })

  it('верхняя камера заполняет первый пропуск и сохраняет допустимый размер набора при повторном восстановлении', async () => {
    const restored = new Blob(['restored'])
    const added = new Blob(['added'])
    const takePhoto = vi.fn().mockResolvedValue(added)
    const wrapper = await mountSuspended(PhotoSearch, { props: { restoredCapture: { photo: restored, target: { photoIndex: 1, photoCount: 3 } }, takePhoto } })
    await wrapper.findAll('button').find((button) => button.text() === 'Снять')!.trigger('click')
    await flushPromises()
    expect(takePhoto).toHaveBeenCalledWith({ photoIndex: 0, photoCount: 3, question: '' })
    expect(wrapper.text()).toContain('2 из 3 кадров заполнено')
    wrapper.unmount()
  })

  it('заменяет кадр через mobile browser picker на том же месте', async () => {
    const captures = [new Blob(['one']), new Blob(['two']), new Blob(['three'])]
    const wrapper = await mountSuspended(PhotoSearch)
    const fileInput = wrapper.find('input[multiple]')
    Object.defineProperty(fileInput.element, 'files', { configurable: true, value: captures })
    await fileInput.trigger('change')
    const cameraInput = wrapper.find('input[capture]')
    const replacement = new Blob(['replacement'])
    Object.defineProperty(cameraInput.element, 'files', { configurable: true, value: [replacement] })
    await wrapper.findAll('button').find((button) => button.text() === 'Переснять 2')!.trigger('click')
    await cameraInput.trigger('change')
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(startPhotoSearch).toHaveBeenCalledWith(expect.any(String), [captures[0], replacement, captures[2]], '')
    wrapper.unmount()
  })

  it('ищет по выбранной цели, затем меняет цель и фразу без отправки фото', async () => {
    const result = { ...choice(), state: 'results', selectedId: 'second', query: 'Приёмник P6F V5' }
    selectPhotoCandidate.mockResolvedValueOnce(result).mockResolvedValueOnce({ ...result, selectedId: 'first', query: 'P10F маркировка' })
    const wrapper = await mountSuspended(PhotoSearch, { props: { restoredCapture: { photo: capture, target: {} } } })
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(wrapper.text()).toContain('P6F V5')
    expect(wrapper.findAll('button').some((button) => button.text() === 'Переснять 1')).toBe(false)
    expect(wrapper.find('img').exists()).toBe(true)
    expect(wrapper.text()).toContain('Новый поиск')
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
  const wrapper = await mountSuspended(PhotoSearch, { props: { restoredCapture: { photo: capture, target: {} } } })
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

it('скрывает устаревший ответ сразу после смены цели', async () => {
  startPhotoSearch.mockResolvedValue({ ...choice(), state: 'results', selectedId: 'second', query: 'Приёмник P6F V5', question: 'Где такой P10F?', answer: 'P10F нашёлся в мастерской.' })
  selectPhotoCandidate.mockRejectedValue(new Error('offline'))
  const wrapper = await mountSuspended(PhotoSearch, { props: { restoredCapture: { photo: capture, target: {} } } })
  await wrapper.get('form').trigger('submit')
  await flushPromises()
  expect(wrapper.text()).toContain('P10F нашёлся в мастерской.')
  await wrapper.get('select').setValue('first')
  expect(wrapper.text()).not.toContain('P10F нашёлся в мастерской.')
  wrapper.unmount()
})

it('показывает карточки после сбоя ответа и повторяет только ответ', async () => {
  startPhotoSearch.mockResolvedValue({ ...choice(), state: 'results', selectedId: 'first', query: 'Приёмник P10F', question: 'Где такой P10F?', answer: null, answerNeedsRefresh: true, matches: [{ place: { id: 1, name: 'Мастерская', location: 'Верхняя полка' }, photoIds: [], items: [{ id: 1, placeId: 1, name: 'Приёмник', details: 'P10F' }], confidence: 'exact' }] })
  selectPhotoCandidate.mockResolvedValue({ ...choice(), state: 'results', selectedId: 'first', query: 'Приёмник P10F', question: 'Где такой P10F?', answer: 'Он на верхней полке.', answerNeedsRefresh: false })
  const wrapper = await mountSuspended(PhotoSearch, { props: { restoredCapture: { photo: capture, target: {} } } })
  await wrapper.get('form').trigger('submit')
  await flushPromises()
  expect(wrapper.text()).toContain('Мастерская')
  expect(wrapper.text()).toContain('Ответ требует обновления')
  await wrapper.findAll('button').find((button) => button.text() === 'Повторить ответ')!.trigger('click')
  await flushPromises()
  expect(selectPhotoCandidate).toHaveBeenCalledWith('search', { candidateId: 'first', query: 'Приёмник P10F' })
  expect(startPhotoSearch).toHaveBeenCalledTimes(1)
  expect(wrapper.text()).toContain('Он на верхней полке.')
  wrapper.unmount()
})

it('refreshes the selected search after an existing item is updated', async () => {
  const initial = { ...choice(), state: 'results' as const, selectedId: 'first', query: 'Приёмник P10F', matches: [{
    place: { id: 8, name: 'Мастерская', location: 'Шкаф' }, photoIds: [], confidence: 'exact' as const,
    items: [{ id: 17, placeId: 8, name: 'Приёмник', details: null, photoIds: [] }],
  }] }
  const refreshed = { ...initial, matches: [{
    place: { id: 8, name: 'Мастерская', location: 'Шкаф' }, photoIds: [], confidence: 'exact' as const,
    items: [{ id: 17, placeId: 8, name: 'Приёмник', details: 'Маркировка P10F', photoIds: [] }],
  }], answerNeedsRefresh: true }
  startPhotoSearch.mockResolvedValue(initial)
  selectPhotoCandidate.mockResolvedValue(refreshed)
  const { $api } = useNuxtApp()
  vi.spyOn($api, 'listPlaces').mockResolvedValue([{ id: 8, name: 'Мастерская', location: 'Шкаф', hint: null, itemCount: 1, photoIds: [] }])
  vi.spyOn($api, 'loadPhotoSearchPhoto').mockResolvedValue(capture)
  const pending: PhotoItemActionView = {
    id: 'action', type: 'update_photo_item', status: 'pending', createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 1800000).toISOString(),
    preview: { operation: 'update_photo_item', searchId: 'search', candidate: candidates[0], place: { id: 8, name: 'Мастерская', location: 'Шкаф' }, item: { id: 17, placeId: 8, name: 'Приёмник', details: null, photoIds: [] }, changes: { details: 'Маркировка P10F' }, after: { name: 'Приёмник', details: 'Маркировка P10F', photoCount: 0 }, photoIds: [] },
  }
  vi.spyOn($api, 'preparePhotoItemAction').mockResolvedValue(pending)
  vi.spyOn($api, 'decidePhotoItemAction').mockResolvedValue({ ...pending, status: 'committed', receipt: { itemId: 17, photoIds: [] } })
  const wrapper = await mountSuspended(PhotoSearch, { props: { restoredCapture: { photo: capture, target: {} } } })
  await wrapper.get('form').trigger('submit')
  await flushPromises()
  await wrapper.get('.photo-item-preview__link').trigger('click')
  await wrapper.get('.photo-item-preview select').setValue('17')
  await wrapper.findAll('.photo-item-preview button').find((button) => button.text() === 'Продолжить')!.trigger('click')
  await flushPromises()
  await wrapper.get('.photo-item-preview textarea').setValue('Маркировка P10F')
  await wrapper.findAll('.photo-item-preview button').find((button) => button.text() === 'Предпросмотр дополнения')!.trigger('click')
  await flushPromises()
  await wrapper.findAll('.photo-item-preview button').find((button) => button.text() === 'Подтвердить дополнение')!.trigger('click')
  await flushPromises()

  expect(selectPhotoCandidate).toHaveBeenCalledWith('search', { candidateId: 'first', query: 'Приёмник P10F' })
  expect(wrapper.text()).toContain('Ответ требует обновления')
  wrapper.unmount()
})

it('не меняет ключ после отклонения четвёртого файла перед повтором', async () => {
  const captures = [new Blob(['one']), new Blob(['two']), new Blob(['three']), new Blob(['four'])]
  startPhotoSearch.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(choice())
  const wrapper = await mountSuspended(PhotoSearch)
  const fileInput = wrapper.find('input[multiple]')
  Object.defineProperty(fileInput.element, 'files', { configurable: true, value: captures.slice(0, 3) })
  await fileInput.trigger('change')
  await wrapper.get('form').trigger('submit')
  await flushPromises()
  const firstKey = startPhotoSearch.mock.calls[0]![0]
  Object.defineProperty(fileInput.element, 'files', { configurable: true, value: [captures[3]] })
  await fileInput.trigger('change')
  await wrapper.get('form').trigger('submit')
  await flushPromises()
  expect(startPhotoSearch.mock.calls[1]![0]).toBe(firstKey)
  expect(startPhotoSearch.mock.calls[1]![1]).toHaveLength(3)
  wrapper.unmount()
})

it('позволяет начать новый поиск и сохранить снимок камеры', async () => {
  let finishCapture!: (photo: Blob) => void
  const camera = new Promise<Blob>((resolve) => { finishCapture = resolve })
  const wrapper = await mountSuspended(PhotoSearch, { props: { restoredCapture: { photo: capture, target: {} }, takePhoto: () => camera } })
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    startPhotoSearch.mockResolvedValueOnce({ ...choice(), expiresAt: new Date(Date.now() + 1000).toISOString() })
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    await wrapper.findAll('button').find((button) => button.text() === 'Новый поиск')!.trigger('click')
    const cameraButton = wrapper.findAll('button').find((button) => button.text() === 'Снять')!
    await cameraButton.trigger('click')
    finishCapture(capture)
    await flushPromises()
    expect(wrapper.get('img').attributes('alt')).toBe('Снимок 1 для поиска')
    expect(wrapper.get('form button').text()).toBe('Найти')
  } finally {
    wrapper.unmount()
    vi.useRealTimers()
  }
})

it('показывает продолжение в чате только при включённом помощнике и повторяет тот же поиск', async () => {
  const { $api } = useNuxtApp()
  vi.spyOn($api, 'getAssistantStatus').mockResolvedValue({ enabled: true })
  const continuePhotoSearch = vi.spyOn($api, 'continuePhotoSearch').mockResolvedValue({ conversationId: '00000000-0000-4000-8000-000000000001' })
  const wrapper = await mountSuspended(PhotoSearch, { props: { restoredCapture: { photo: capture, target: {} } } })
  await wrapper.get('form').trigger('submit')
  await flushPromises()
  const button = wrapper.findAll('button').find((entry) => entry.text() === 'Продолжить в чате')
  expect(button).toBeDefined()
  await button!.trigger('click')
  await flushPromises()
  expect(continuePhotoSearch).toHaveBeenCalledWith('search')
  wrapper.unmount()
})

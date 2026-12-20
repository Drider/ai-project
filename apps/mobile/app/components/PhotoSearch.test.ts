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
  return { id: 'search', expiresAt: new Date(Date.now() + 1800_000).toISOString(), photoIds: ['photo'], candidates, state: 'choose', selectedId: null, query: null, question: null, answer: null, answerSources: [], matches: [] }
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
    expect(wrapper.text()).toContain('2 из 2 кадров заполнено')
    await wrapper.findAll('button').find((button) => button.text() === 'Убрать 1')!.trigger('click')
    expect(wrapper.text()).toContain('1 из 1 кадров заполнено')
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
    await wrapper.setProps({ restoredPhoto: replacement, restoredPhotoIndex: 1 })
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(startPhotoSearch).toHaveBeenCalledWith(expect.any(String), [captures[0], replacement, captures[2]], '')
    wrapper.unmount()
  })

  it('восстанавливает кадр в новый компонент, показывает потерянные слоты и просит добавить их заново', async () => {
    const restored = new Blob(['restored'])
    const first = new Blob(['re-added-first'])
    const third = new Blob(['re-added-third'])
    const wrapper = await mountSuspended(PhotoSearch, { props: { restoredPhoto: restored, restoredPhotoIndex: 1, restoredPhotoCount: 3 } })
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
    const wrapper = await mountSuspended(PhotoSearch, { props: { restoredPhoto: restored, restoredPhotoIndex: 0, restoredPhotoCount: 1, restoredQuestion: 'Где такой P10F?' } })
    expect((wrapper.get('input[maxlength="500"]').element as HTMLInputElement).value).toBe('Где такой P10F?')
    wrapper.unmount()
  })

  it('верхняя камера заполняет первый пропуск и сохраняет допустимый размер набора при повторном восстановлении', async () => {
    const restored = new Blob(['restored'])
    const added = new Blob(['added'])
    const takePhoto = vi.fn().mockResolvedValue(added)
    const wrapper = await mountSuspended(PhotoSearch, { props: { restoredPhoto: restored, restoredPhotoIndex: 1, restoredPhotoCount: 3, takePhoto } })
    await wrapper.findAll('button').find((button) => button.text() === 'Снять')!.trigger('click')
    await flushPromises()
    expect(takePhoto).toHaveBeenCalledWith(0, 3, '')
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
    const wrapper = await mountSuspended(PhotoSearch, { props: { restoredPhoto: capture } })
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(wrapper.text()).toContain('P6F V5')
    expect(wrapper.findAll('button').some((button) => button.text() === 'Переснять 1')).toBe(false)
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

it('позволяет начать новый поиск и сохранить снимок камеры', async () => {
  let finishCapture!: (photo: Blob) => void
  const camera = new Promise<Blob>((resolve) => { finishCapture = resolve })
  const wrapper = await mountSuspended(PhotoSearch, { props: { restoredPhoto: capture, takePhoto: () => camera } })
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

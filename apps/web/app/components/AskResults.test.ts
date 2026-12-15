import { mountSuspended } from '@nuxt/test-utils/runtime'
import { describe, expect, it } from 'vitest'
import AskResults from './AskResults.vue'

describe('AskResults', () => {
  it('показывает точные совпадения без отдельного заголовка', async () => {
    const wrapper = await mountSuspended(AskResults, {
      props: {
        matches: [{
          place: { id: 1, name: 'Коробка RC', location: 'Шкаф' },
          photoIds: [],
          items: [{ id: 10, placeId: 1, name: 'Шестерня', details: null }],
          confidence: 'exact',
        }],
      },
    })

    expect(wrapper.text()).toContain('Коробка RC')
    expect(wrapper.text()).toContain('Шестерня')
    expect(wrapper.text()).not.toContain('Точные совпадения')
  })

  it('помечает возможные совпадения', async () => {
    const wrapper = await mountSuspended(AskResults, {
      props: {
        matches: [{
          place: { id: 2, name: 'Запасная коробка', location: 'Антресоль' },
          photoIds: [],
          items: [],
          confidence: 'possible',
        }],
      },
    })

    expect(wrapper.text()).toContain('Возможно, здесь')
    expect(wrapper.text()).toContain('Запасная коробка')
  })

  it('показывает пустой результат', async () => {
    const wrapper = await mountSuspended(AskResults, { props: { matches: [] } })

    expect(wrapper.text()).toContain('Не нашлось')
  })

  it('скрывает прошлые совпадения, пока выполняется новый поиск', async () => {
    const wrapper = await mountSuspended(AskResults, {
      props: {
        matches: [{
          place: { id: 1, name: 'Старая коробка', location: 'Шкаф' },
          photoIds: [],
          items: [],
          confidence: 'exact',
        }],
        loading: true,
      } as never,
    })

    expect(wrapper.text()).toContain('Ищу…')
    expect(wrapper.text()).not.toContain('Старая коробка')
    expect(wrapper.text()).not.toContain('Не нашлось')
  })
})

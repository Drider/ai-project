import { mountSuspended } from '@nuxt/test-utils/runtime'
import { describe, expect, it } from 'vitest'
import AskResults from './AskResults.vue'

describe('AskResults', () => {
  it('показывает ожидание вместо старых совпадений, пока выполняется новый поиск', async () => {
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

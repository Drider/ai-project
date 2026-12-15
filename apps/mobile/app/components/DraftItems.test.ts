import { mountSuspended } from '@nuxt/test-utils/runtime'
import { describe, expect, it } from 'vitest'
import DraftItems from './DraftItems.vue'

describe('DraftItems', () => {
  it('сохраняет правки и исключает удалённую строку', async () => {
    const wrapper = await mountSuspended(DraftItems, {
      props: {
        items: [
          { name: 'Шестерня', details: null },
          { name: 'Сервопривод', details: 'MG90S' },
        ],
      },
    })

    await wrapper.get('[data-testid="draft-name-0"]').setValue('Шестерня 18T')
    await wrapper.get('[data-testid="draft-details-0"]').setValue('Стальная')
    await wrapper.get('[data-testid="draft-remove-1"]').trigger('click')
    await wrapper.get('form').trigger('submit')

    expect(wrapper.emitted('save')?.[0]?.[0]).toEqual([{ name: 'Шестерня 18T', details: 'Стальная' }])
  })

  it('не отправляет пустые строки', async () => {
    const wrapper = await mountSuspended(DraftItems, {
      props: { items: [{ name: '   ', details: null }, { name: 'Кабель', details: null }] },
    })
    await wrapper.get('form').trigger('submit')

    expect(wrapper.emitted('save')?.[0]?.[0]).toEqual([{ name: 'Кабель', details: null }])
  })
})

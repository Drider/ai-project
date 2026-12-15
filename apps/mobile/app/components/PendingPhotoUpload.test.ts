import { mountSuspended } from '@nuxt/test-utils/runtime'
import { describe, expect, it } from 'vitest'
import PendingPhotoUpload from './PendingPhotoUpload.vue'

describe('PendingPhotoUpload', () => {
  it('показывает снимок и повтор загрузки без загруженной коробки', async () => {
    const wrapper = await mountSuspended(PendingPhotoUpload, {
      props: {
        src: 'blob:pending-photo',
        loading: false,
        error: 'Нет связи с сервером.',
      },
    })

    expect(wrapper.text()).toContain('Нет связи с сервером.')
    expect(wrapper.text()).toContain('Снимок ещё не загружен')
    expect(wrapper.get('img').attributes('src')).toBe('blob:pending-photo')
    expect(wrapper.get('button').text()).toContain('Повторить загрузку')
  })
})

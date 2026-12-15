import { mountSuspended } from '@nuxt/test-utils/runtime'
import { flushPromises } from '@vue/test-utils'
import { describe, expect, it, vi } from 'vitest'
import PhotoStorageWarning from './PhotoStorageWarning.vue'

describe('PhotoStorageWarning', () => {
  it('запрашивает объём при открытии и предупреждает от заданного порога', async () => {
    const api = {
      getStorageStatus: vi.fn().mockResolvedValue({
        usedBytes: 9 * 1024 ** 3,
        warningAtBytes: 8 * 1024 ** 3,
        warning: true,
      }),
    }
    const wrapper = await mountSuspended(PhotoStorageWarning, { props: { api } })
    await flushPromises()

    expect(api.getStorageStatus).toHaveBeenCalledOnce()
    expect(wrapper.text()).toContain('Фотографии занимают')
    expect(wrapper.text()).toContain('удалить ненужные фотографии')
  })
})

import { mountSuspended } from '@nuxt/test-utils/runtime'
import { useNuxtApp } from '#app'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { flushPromises } from '@vue/test-utils'
import ItemPhoto from './ItemPhoto.vue'

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => { resolve = done })
  return { promise, resolve }
}

describe('ItemPhoto', () => {
  afterEach(() => vi.restoreAllMocks())

  it('does not create an object URL when its pending load finishes after unmount', async () => {
    const { $api } = useNuxtApp()
    const pending = deferred<Blob>()
    vi.spyOn($api, 'loadItemPhoto').mockReturnValue(pending.promise)
    const create = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:late')
    const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined)
    const wrapper = await mountSuspended(ItemPhoto, { props: { itemId: 1, id: 2, alt: 'Фото' } })

    wrapper.unmount()
    pending.resolve(new Blob(['late']))
    await flushPromises()

    expect(create).not.toHaveBeenCalled()
    expect(revoke).not.toHaveBeenCalled()
  })

  it('releases the current URL once and ignores a newer load after unmount', async () => {
    const { $api } = useNuxtApp()
    const pending = deferred<Blob>()
    vi.spyOn($api, 'loadItemPhoto')
      .mockResolvedValueOnce(new Blob(['current']))
      .mockReturnValueOnce(pending.promise)
    const create = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:current')
    const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined)
    const wrapper = await mountSuspended(ItemPhoto, { props: { itemId: 1, id: 2, alt: 'Фото' } })
    await flushPromises()
    await wrapper.setProps({ id: 3 })

    wrapper.unmount()
    pending.resolve(new Blob(['late']))
    await flushPromises()

    expect(create).toHaveBeenCalledTimes(1)
    expect(revoke).toHaveBeenCalledExactlyOnceWith('blob:current')
  })
})

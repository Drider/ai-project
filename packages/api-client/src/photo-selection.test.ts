import { describe, expect, it } from 'vitest'
import { selectRecentPhotoIds } from './photo-selection.ts'

describe('selectRecentPhotoIds', () => {
  it('ограничивает распознавание последними шестью фотографиями', () => {
    expect(selectRecentPhotoIds([1, 2, 3, 4, 5, 6, 7, 8])).toEqual([3, 4, 5, 6, 7, 8])
  })

  it('оставляет список без изменений, если в нём не больше шести фото', () => {
    expect(selectRecentPhotoIds([1, 2])).toEqual([1, 2])
    expect(selectRecentPhotoIds([])).toEqual([])
  })
})

import { describe, expect, it } from 'vitest'
import { removeItemById, replaceItemById } from './item-state.ts'

describe('item editor state helpers', () => {
  it('updates one saved row while preserving other unsaved edits', () => {
    const items = [
      { id: 1, name: 'Сохранённое изменение' },
      { id: 2, name: 'Несохранённая правка' },
    ]

    expect(replaceItemById(items, { id: 1, name: 'Сохранено на сервере' })).toEqual([
      { id: 1, name: 'Сохранено на сервере' },
      { id: 2, name: 'Несохранённая правка' },
    ])
  })

  it('удаляет только перенесённую из коробки вещь', () => {
    const items = [
      { id: 1, name: 'Перенесённая' },
      { id: 2, name: 'Несохранённая правка' },
    ]

    expect(removeItemById(items, 1)).toEqual([{ id: 2, name: 'Несохранённая правка' }])
  })
})

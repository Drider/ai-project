import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { openDatabase } from './db.ts'
import { createStore } from './store.ts'

let directory = ''

afterEach(async () => {
  if (directory) await rm(directory, { recursive: true, force: true })
  directory = ''
})

describe('SQLite database', () => {
  it('сохраняет данные при повторном открытии и применяет миграции один раз', async () => {
    directory = await mkdtemp(join(tmpdir(), 'gde-db-'))
    const path = join(directory, 'inventory.sqlite')
    const first = openDatabase(path)
    createStore(first).createPlace({ name: 'Коробка', location: 'шкаф', hint: null })
    first.close()

    const second = openDatabase(path)
    expect(createStore(second).listPlaces()).toHaveLength(1)
    expect(second.pragma('user_version', { simple: true })).toBe(1)
    second.close()
  })
})

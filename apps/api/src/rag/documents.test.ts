import { describe, expect, it } from 'vitest'
import { buildItemDocument, buildPlaceDocument } from './documents.ts'

describe('RAG documents', () => {
  it('builds a compact item document from the item and its current box', () => {
    expect(buildItemDocument(
      { id: 8, placeId: 3, name: 'Шестерня 18T', details: 'для машинки', revision: 2 },
      { id: 3, name: 'Коробка RC', location: 'шкаф', hint: 'модель', revision: 4 },
    )).toMatchObject({
      entityType: 'item', entityId: 8, placeId: 3, sourceRevision: 2, placeRevision: 4,
      documentText: 'Шестерня 18T. для машинки. Коробка RC. шкаф. модель',
    })
  })

  it('creates a standalone place document without appending its items', () => {
    expect(buildPlaceDocument({ id: 3, name: 'Коробка RC', location: 'шкаф', hint: null, revision: 4 })).toMatchObject({
      entityType: 'place', entityId: 3, placeId: 3, sourceRevision: 4, placeRevision: 4,
      documentText: 'Коробка RC. шкаф',
    })
  })
})

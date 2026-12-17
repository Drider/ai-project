import { createHash } from 'node:crypto'

export const DOCUMENT_FORMAT_VERSION = 1

export interface ItemSource {
  id: number
  placeId: number
  name: string
  details: string | null
  revision: number
}

export interface PlaceSource {
  id: number
  name: string
  location: string
  hint: string | null
  revision: number
}

export interface InventoryDocument {
  entityType: 'item' | 'place'
  entityId: number
  placeId: number
  documentText: string
  normalizedText: string
  sourceRevision: number
  placeRevision: number
  textHash: string
  documentFormatVersion: number
}

export function normalizeDocumentText(value: string): string {
  return value.normalize('NFKC').replace(/ё/giu, 'е').replace(/\s+/gu, ' ').trim().toLocaleLowerCase('ru-RU')
}

function makeDocument(source: Omit<InventoryDocument, 'documentText' | 'normalizedText' | 'textHash' | 'documentFormatVersion'>, fields: Array<string | null>): InventoryDocument {
  const documentText = fields.filter((field): field is string => Boolean(field?.trim())).map((field) => field.trim().replace(/\s+/gu, ' ')).join('. ')
  const normalizedText = normalizeDocumentText(documentText)
  const textHash = createHash('sha256').update(`${DOCUMENT_FORMAT_VERSION}\0${normalizedText}`).digest('hex')
  return { ...source, documentText, normalizedText, textHash, documentFormatVersion: DOCUMENT_FORMAT_VERSION }
}

export function buildItemDocument(item: ItemSource, place: PlaceSource): InventoryDocument {
  return makeDocument({ entityType: 'item', entityId: item.id, placeId: place.id, sourceRevision: item.revision, placeRevision: place.revision }, [
    item.name, item.details, place.name, place.location, place.hint,
  ])
}

export function buildPlaceDocument(place: PlaceSource): InventoryDocument {
  return makeDocument({ entityType: 'place', entityId: place.id, placeId: place.id, sourceRevision: place.revision, placeRevision: place.revision }, [
    place.name, place.location, place.hint,
  ])
}

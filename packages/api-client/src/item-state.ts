export function replaceItemById<T extends { id: number }>(items: T[], replacement: T): T[] {
  return items.map((item) => item.id === replacement.id ? replacement : item)
}

export function removeItemById<T extends { id: number }>(items: T[], id: number): T[] {
  return items.filter((item) => item.id !== id)
}

export function removePhotoFromItemById<T extends { id: number; photoIds?: number[] }>(items: T[], id: number, photoId: number): T[] {
  return items.map((item) => item.id === id && item.photoIds
    ? { ...item, photoIds: item.photoIds.filter((current) => current !== photoId) }
    : item)
}

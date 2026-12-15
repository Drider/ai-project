export function replaceItemById<T extends { id: number }>(items: T[], replacement: T): T[] {
  return items.map((item) => item.id === replacement.id ? replacement : item)
}

export function removeItemById<T extends { id: number }>(items: T[], id: number): T[] {
  return items.filter((item) => item.id !== id)
}

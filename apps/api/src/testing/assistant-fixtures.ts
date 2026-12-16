import { openDatabase } from '../db.ts'
import { createInventoryQueries } from '../inventory/queries.ts'
import { createInventoryService, type InventoryChange } from '../inventory/service.ts'
import { createStore } from '../store.ts'

export function createAssistantFixture(onChanged?: (changes: InventoryChange[]) => void) {
  const db = openDatabase(':memory:')
  return {
    db,
    store: createStore(db),
    inventory: createInventoryService(db, { onChanged }),
    queries: createInventoryQueries(db),
    close: () => db.close(),
  }
}

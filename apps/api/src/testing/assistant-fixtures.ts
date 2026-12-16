import { openDatabase } from '../db.ts'
import { createInventoryQueries } from '../inventory/queries.ts'
import { createInventoryService, type InventoryChange } from '../inventory/service.ts'
import { createRagIndexStore } from '../rag/index-store.ts'
import { createAssistantRepository } from '../assistant/repository.ts'
import { createStore } from '../store.ts'

export function createAssistantFixture(onChanged?: (changes: InventoryChange[]) => void) {
  const db = openDatabase(':memory:')
  const index = createRagIndexStore(db)
  index.syncAll()
  const syncChanges = (changes: InventoryChange[]) => {
    index.syncChanges(changes)
    onChanged?.(changes)
  }
  return {
    db,
    index,
    repository: createAssistantRepository(db, { now: () => new Date().toISOString() }),
    store: createStore(db, syncChanges),
    inventory: createInventoryService(db, { onChanged: syncChanges }),
    queries: createInventoryQueries(db),
    close: () => db.close(),
  }
}

import { createHash } from 'node:crypto'
import type { AskMatch, AskModelOutput } from '@gde/contracts'
import type { Store } from '../store.ts'
import type { createAiAdmission } from './admission.ts'
import { ASK_PROMPT_VERSION, filterMatches, findPlaces } from './ask.ts'
import { getModelId, type Models } from './models.ts'

export function resolveInventoryMatches(store: Store, references: AskModelOutput['matches']): AskMatch[] {
  return filterMatches(references, store.inventory()).flatMap((match) => {
    const place = store.getPlace(match.placeId)
    if (!place) return []
    const itemIds = new Set(match.itemIds)
    return [{
      place: { id: place.id, name: place.name, location: place.location },
      photoIds: place.photoIds,
      items: place.items.filter((item) => itemIds.has(item.id)),
      confidence: match.confidence,
    }]
  })
}

export function createInventoryLookup(store: Store, models: Models, admission?: ReturnType<typeof createAiAdmission>) {
  return async function searchInventory(question: string, signal: AbortSignal, inventory = store.inventory()): Promise<AskMatch[]> {
    if (inventory.length === 0) return []
    const cacheKey = createHash('sha256').update(JSON.stringify({
      version: ASK_PROMPT_VERSION,
      model: getModelId(models.text),
      economyModel: models.economy ? getModelId(models.economy) : null,
      question: question.normalize('NFKC').trim().toLocaleLowerCase('ru-RU'),
      inventory,
    })).digest('hex')
    const load = () => findPlaces(models.text, question, inventory, undefined, models.economy, signal)
    const matches = admission ? (await admission.getOrLoad(cacheKey, load, signal)).value : await load()
    return resolveInventoryMatches(store, matches)
  }
}

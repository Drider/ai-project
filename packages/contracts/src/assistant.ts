import { z } from 'zod'

const id = z.number().int().positive()
const uuid = z.string().uuid()
const cursor = z.string().min(1).max(500).optional()
const pageLimit = z.number().int().min(1).max(100).default(50)
const placeInput = z.object({ name: z.string().trim().min(1).max(100), location: z.string().trim().min(1).max(200), hint: z.string().trim().max(300).nullable() })
const placePatch = z.object({ name: placeInput.shape.name.optional(), location: placeInput.shape.location.optional(), hint: placeInput.shape.hint.optional() })
const itemInput = z.object({ name: z.string().trim().min(1).max(200), details: z.string().trim().max(300).nullable() })

export const toolNames = [
  'search_inventory', 'list_places', 'get_place', 'get_item', 'count_inventory',
  'create_place', 'update_place', 'add_items', 'update_item', 'move_item',
] as const
export const toolName = z.enum(toolNames)
export type ToolName = z.infer<typeof toolName>

export const toolInputSchemas = {
  search_inventory: z.object({ query: z.string().trim().min(1).max(500), entity: z.enum(['item', 'place']).optional(), placeId: id.optional(), locationContains: z.string().trim().min(1).max(200).optional(), limit: z.number().int().min(1).max(20).default(10) }).strict(),
  list_places: z.object({ nameContains: z.string().trim().min(1).max(100).optional(), locationContains: z.string().trim().min(1).max(200).optional(), cursor, limit: pageLimit }).strict(),
  get_place: z.object({ placeId: id, cursor, limit: pageLimit }).strict(),
  get_item: z.object({ itemId: id }).strict(),
  count_inventory: z.object({ entity: z.enum(['items', 'places']), placeId: id.optional(), locationContains: z.string().trim().min(1).max(200).optional(), textContains: z.string().trim().min(1).max(200).optional() }).strict(),
  create_place: placeInput.strict(),
  update_place: z.object({ placeId: id, patch: placePatch.strict() }).strict(),
  add_items: z.object({ placeId: id, items: z.array(itemInput.strict()).min(1).max(100) }).strict(),
  update_item: z.object({ itemId: id, patch: z.object({ name: itemInput.shape.name.optional(), details: itemInput.shape.details.optional() }).strict().refine((value) => Object.keys(value).length > 0) }).strict(),
  move_item: z.object({ itemId: id, targetPlaceId: id }).strict(),
}
export type ToolInputMap = { [K in ToolName]: z.infer<(typeof toolInputSchemas)[K]> }

export const actionSpec = z.discriminatedUnion('type', [
  z.object({ type: z.literal('create_place'), input: toolInputSchemas.create_place }),
  z.object({ type: z.literal('update_place'), input: toolInputSchemas.update_place }),
  z.object({ type: z.literal('add_items'), input: toolInputSchemas.add_items }),
  z.object({ type: z.literal('update_item'), input: toolInputSchemas.update_item }),
  z.object({ type: z.literal('move_item'), input: toolInputSchemas.move_item }),
])
export type ActionSpec = z.infer<typeof actionSpec>

export const actionStatus = z.enum(['pending', 'committed', 'rejected', 'expired', 'conflict', 'failed'])
export type ActionStatus = z.infer<typeof actionStatus>
export const actionType = z.enum(['create_place', 'update_place', 'add_items', 'update_item', 'move_item'])
export const decideActionInput = z.object({ decision: z.enum(['confirm', 'reject']) }).strict()
export const sendMessageInput = z.object({ clientRequestId: uuid, text: z.string().trim().min(1).max(2000) }).strict()

export const sourceRef = z.object({ toolCallId: z.string().min(1), entity: z.enum(['item', 'place']), entityId: id, placeId: id, match: z.enum(['direct', 'possible']) }).strict()
export type SourceRef = z.infer<typeof sourceRef>
export const searchResult = z.object({ hits: z.array(z.object({ reference: sourceRef.omit({ toolCallId: true }), entity: z.record(z.string(), z.unknown()), excerpt: z.string(), photoIds: z.array(id) })), coverage: z.enum(['full', 'partial', 'lexical_only']), warnings: z.array(z.string()), truncated: z.boolean() })
export type SearchResult = z.infer<typeof searchResult>
export const countResult = z.object({ count: z.number().int().nonnegative(), unit: z.literal('records'), filters: z.record(z.string(), z.unknown()) })
export type CountResult = z.infer<typeof countResult>

export const actionView = z.object({ id: uuid, conversationId: uuid, type: actionType, status: actionStatus, createdAt: z.string(), expiresAt: z.string(), preview: z.record(z.string(), z.unknown()), receipt: z.record(z.string(), z.unknown()).optional(), error: z.record(z.string(), z.unknown()).optional() })
export type ActionView = z.infer<typeof actionView>
export const assistantReply = z.object({ kind: z.enum(['answer', 'clarification']), text: z.string().trim().min(1).max(4000), sources: z.array(sourceRef) }).strict()
export type AssistantReply = z.infer<typeof assistantReply>

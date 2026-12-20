import { z } from 'zod'

const id = z.number().int().positive()
const uuid = z.string().uuid()
const cursor = z.string().min(1).max(500).optional()
const pageLimit = z.number().int().min(1).max(100).default(50)
const placeInput = z.object({ name: z.string().trim().min(1).max(100), location: z.string().trim().min(1).max(200), hint: z.string().trim().max(300).nullable() })
const placePatch = z.object({ name: placeInput.shape.name.optional(), location: placeInput.shape.location.optional(), hint: placeInput.shape.hint.optional() })
const itemInput = z.object({ name: z.string().trim().min(1).max(200), details: z.string().trim().max(300).nullable() })
const photoSearchCandidate = z.object({ id: uuid, name: z.string(), details: z.string().nullable(), photoIndexes: z.array(z.number().int().nonnegative()) }).strict()
const photoSearchMatch = z.object({
  place: z.object({ id, name: z.string(), location: z.string() }).strict(),
  photoIds: z.array(id),
  items: z.array(z.object({ id, placeId: id, name: z.string(), details: z.string().nullable(), photoIds: z.array(id).optional() }).strict()),
  confidence: z.enum(['exact', 'possible']),
}).strict()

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
  update_place: z.object({ placeId: id, patch: placePatch.strict().refine((value) => Object.keys(value).length > 0) }).strict(),
  add_items: z.object({ placeId: id, items: z.array(itemInput.strict()).min(1).max(100) }).strict(),
  update_item: z.object({ itemId: id, patch: z.object({ name: itemInput.shape.name.optional(), details: itemInput.shape.details.optional() }).strict().refine((value) => Object.keys(value).length > 0) }).strict(),
  move_item: z.object({ itemId: id, targetPlaceId: id }).strict(),
}
export type ToolInputMap = { [K in ToolName]: z.infer<(typeof toolInputSchemas)[K]> }

const placeSummary = z.object({ id, name: z.string(), location: z.string(), hint: z.string().nullable(), itemCount: z.number().int().nonnegative(), photoIds: z.array(id) })
const itemRecord = z.object({ id, placeId: id, name: z.string(), details: z.string().nullable() })
const placePageSummary = z.object({ id, name: z.string(), location: z.string(), hint: z.string().nullable(), photoIds: z.array(id) })
const pageResult = <T extends z.ZodType>(item: T) => z.object({ items: z.array(item), nextCursor: z.string().nullable() })
export const toolOutputSchemas = {
  search_inventory: z.object({ hits: z.array(z.object({ reference: z.object({ entity: z.enum(['item', 'place']), entityId: id, placeId: id, match: z.enum(['direct', 'possible']) }), entity: z.record(z.string(), z.unknown()), excerpt: z.string(), photoIds: z.array(id) })), coverage: z.enum(['full', 'partial', 'lexical_only']), warnings: z.array(z.string()), truncated: z.boolean() }),
  list_places: pageResult(placeSummary),
  get_place: z.union([z.object({ place: placePageSummary, items: z.array(itemRecord), nextCursor: z.string().nullable() }), z.null()]),
  get_item: z.union([z.object({ item: itemRecord, place: placeSummary }), z.null()]),
  count_inventory: z.object({ count: z.number().int().nonnegative(), unit: z.literal('records'), filters: z.record(z.string(), z.unknown()) }),
  create_place: z.object({ status: z.literal('pending_confirmation'), action: z.string().uuid() }),
  update_place: z.object({ status: z.literal('pending_confirmation'), action: z.string().uuid() }),
  add_items: z.object({ status: z.literal('pending_confirmation'), action: z.string().uuid() }),
  update_item: z.object({ status: z.literal('pending_confirmation'), action: z.string().uuid() }),
  move_item: z.object({ status: z.literal('pending_confirmation'), action: z.string().uuid() }),
}
export type ToolOutputMap = { [K in ToolName]: z.infer<(typeof toolOutputSchemas)[K]> }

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
export type SendMessageInput = z.infer<typeof sendMessageInput>
export const assistantPhotoMessageRequestId = uuid
export const assistantPhotoSelectionInput = z.object({ clientRequestId: uuid, candidateId: uuid, query: z.string().trim().min(1).max(500).optional() }).strict()
export type AssistantPhotoSelectionInput = z.infer<typeof assistantPhotoSelectionInput>

export const sourceRef = z.object({ toolCallId: z.string().min(1), entity: z.enum(['item', 'place']), entityId: id, placeId: id, match: z.enum(['direct', 'possible']) }).strict()
export type SourceRef = z.infer<typeof sourceRef>
export const searchResult = z.object({ hits: z.array(z.object({ reference: sourceRef.omit({ toolCallId: true }), entity: z.record(z.string(), z.unknown()), excerpt: z.string(), photoIds: z.array(id) })), coverage: z.enum(['full', 'partial', 'lexical_only']), warnings: z.array(z.string()), truncated: z.boolean() })
export type SearchResult = z.infer<typeof searchResult>
export const countResult = z.object({ count: z.number().int().nonnegative(), unit: z.literal('records'), filters: z.record(z.string(), z.unknown()) })
export type CountResult = z.infer<typeof countResult>

export const actionView = z.object({ id: uuid, conversationId: uuid, type: actionType, status: actionStatus, createdAt: z.string(), expiresAt: z.string(), preview: z.record(z.string(), z.unknown()), receipt: z.record(z.string(), z.unknown()).optional(), error: z.record(z.string(), z.unknown()).optional() })
export type ActionView = z.infer<typeof actionView>
export const photoItemActionView = z.object({ id: uuid, conversationId: uuid.optional(), type: z.enum(['create_photo_item', 'update_photo_item']), status: actionStatus, createdAt: z.string(), expiresAt: z.string(), preview: z.record(z.string(), z.unknown()), receipt: z.record(z.string(), z.unknown()).optional(), error: z.record(z.string(), z.unknown()).optional() })
export type PhotoItemActionView = z.infer<typeof photoItemActionView>
export const assistantActionView = z.union([actionView, photoItemActionView])
export type AssistantActionView = z.infer<typeof assistantActionView>
export const assistantReply = z.object({ kind: z.enum(['answer', 'clarification', 'unsupported']), text: z.string().trim().min(1).max(4000), sources: z.array(sourceRef) }).strict().superRefine((reply, context) => {
  if (reply.kind === 'unsupported' && reply.sources.length > 0) context.addIssue({ code: 'custom', message: 'Unsupported replies cannot cite inventory records.', path: ['sources'] })
})
export type AssistantReply = z.infer<typeof assistantReply>

export const toolOutcome = z.discriminatedUnion('status', [
  z.object({ status: z.literal('ok'), data: z.unknown() }),
  z.object({ status: z.literal('pending_confirmation'), action: actionView }),
  z.object({ status: z.literal('error'), error: z.object({ code: z.string(), message: z.string(), retryable: z.boolean() }) }),
])
export type ToolOutcome = z.infer<typeof toolOutcome>

export const turnStatus = z.enum(['queued', 'running', 'completed', 'awaiting_confirmation', 'failed', 'interrupted'])
export const turnView = z.object({ id: uuid, conversationId: uuid, status: turnStatus, activity: z.string().nullable(), error: z.record(z.string(), z.unknown()).optional() })
export type TurnView = z.infer<typeof turnView>
export const conversationSummary = z.object({ id: uuid, title: z.string(), createdAt: z.string(), updatedAt: z.string(), activeTurnId: uuid.nullable(), pendingActionId: uuid.nullable() })
export type ConversationSummary = z.infer<typeof conversationSummary>
export const assistantStatus = z.object({ enabled: z.boolean() }).strict()
export type AssistantStatus = z.infer<typeof assistantStatus>
export const conversationListPage = z.object({ items: z.array(conversationSummary), nextCursor: z.string().nullable() })
export type ConversationListPage = z.infer<typeof conversationListPage>
export const assistantEventPart = z.discriminatedUnion('type', [
  z.object({ type: z.literal('user_message'), text: z.string(), clientRequestId: uuid.optional() }),
  z.object({ type: z.literal('photo_message'), searchId: uuid, photoIds: z.array(uuid).min(1).max(3), text: z.string(), clientRequestId: uuid }).strict(),
  z.object({ type: z.literal('photo_selection'), sourceTurnId: uuid, candidateId: uuid, query: z.string().nullable(), clientRequestId: uuid }).strict(),
  z.object({ type: z.literal('assistant_reply'), reply: assistantReply }),
  z.object({ type: z.literal('tool_call'), toolCallId: z.string(), name: toolName, input: z.unknown().optional() }),
  z.object({ type: z.literal('tool_result'), toolCallId: z.string(), outcome: toolOutcome }),
  z.object({ type: z.literal('action'), actionId: uuid, state: assistantActionView.optional() }),
  z.object({ type: z.literal('notice'), code: z.string(), text: z.string() }),
  z.object({
    type: z.literal('photo_search'),
    searchId: uuid.optional(),
    photoIds: z.array(uuid).max(3),
    candidates: z.array(photoSearchCandidate).max(12),
    state: z.enum(['choose', 'results', 'unreadable']),
    selectedId: uuid.nullable(),
    query: z.string().nullable(),
    question: z.string().nullable(),
    answer: z.string().nullable(),
    matches: z.array(photoSearchMatch).max(3),
  }).strict(),
])
export type AssistantEventPart = z.infer<typeof assistantEventPart>
export const assistantEvent = z.object({ id: uuid, sequence: z.number().int().positive(), conversationId: uuid, turnId: uuid.optional(), createdAt: z.string(), part: assistantEventPart })
export type AssistantEvent = z.infer<typeof assistantEvent>
export const conversationPage = z.object({ conversation: conversationSummary, events: z.array(assistantEvent), nextCursor: z.string().nullable(), activeTurn: turnView.nullable(), pendingAction: assistantActionView.nullable() })
export type ConversationPage = z.infer<typeof conversationPage>
export const pageQuery = z.object({ cursor, limit: pageLimit })
export const assistantApiErrorCode = z.enum(['assistant_disabled', 'conversation_busy', 'pending_confirmation', 'idempotency_conflict', 'action_conflict', 'action_expired', 'assistant_failed', 'turn_interrupted'])
export const assistantApiError = z.object({ error: assistantApiErrorCode, message: z.string() })

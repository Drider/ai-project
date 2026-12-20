import { z } from 'zod'
import { askMatch } from './index.ts'

export const photoSearchRequestId = z.string().regex(/^[A-Za-z0-9_-]{1,100}$/u)

export const photoSearchSelection = z.object({
  candidateId: z.uuid(),
  query: z.string().trim().min(1).max(500).optional(),
}).strict()
export type PhotoSearchSelection = z.infer<typeof photoSearchSelection>

const photoCandidate = z.object({
  id: z.uuid(),
  name: z.string(),
  details: z.string().nullable(),
  photoIndexes: z.array(z.number().int().nonnegative()),
})
export type PhotoCandidate = z.infer<typeof photoCandidate>

export const photoSearchView = z.object({
  id: z.uuid(),
  expiresAt: z.iso.datetime(),
  photoIds: z.array(z.uuid()),
  candidates: z.array(photoCandidate),
  selectedId: z.uuid().nullable(),
  query: z.string().nullable(),
  question: z.string().nullable(),
  answer: z.string().nullable(),
  answerNeedsRefresh: z.boolean(),
  answerSources: z.array(z.lazy(() => askMatch)),
  state: z.enum(['choose', 'results', 'unreadable']),
  matches: z.array(z.lazy(() => askMatch)),
})
export type PhotoSearchView = z.infer<typeof photoSearchView>

export const photoSearchContinueResult = z.object({ conversationId: z.uuid() }).strict()
export type PhotoSearchContinueResult = z.infer<typeof photoSearchContinueResult>

const photoIds = z.array(z.uuid()).max(3).refine((ids) => new Set(ids).size === ids.length, 'photoIds must be unique')

const photoItemCreateActionInput = z.object({
  mode: z.literal('create').optional(),
  clientRequestId: z.uuid(),
  candidateId: z.uuid(),
  placeId: z.number().int().positive(),
  name: z.string().trim().min(1).max(200),
  details: z.string().trim().max(300).nullable(),
  photoIds,
}).strict()

const photoItemUpdateActionInput = z.object({
  mode: z.literal('update'),
  clientRequestId: z.uuid(),
  candidateId: z.uuid(),
  itemId: z.number().int().positive(),
  name: z.string().trim().min(1).max(200).optional(),
  details: z.string().trim().max(300).nullable().optional(),
  photoIds,
}).strict().refine((input) => input.name !== undefined || input.details !== undefined || input.photoIds.length > 0, 'Choose at least one item change')

export const photoItemActionInput = z.union([photoItemCreateActionInput, photoItemUpdateActionInput])
export type PhotoItemActionInput = z.infer<typeof photoItemActionInput>

export const assistantPhotoItemActionInput = z.union([
  photoItemCreateActionInput.extend({ searchId: z.uuid() }).strict(),
  photoItemUpdateActionInput.extend({ searchId: z.uuid() }).strict(),
])
export type AssistantPhotoItemActionInput = z.infer<typeof assistantPhotoItemActionInput>

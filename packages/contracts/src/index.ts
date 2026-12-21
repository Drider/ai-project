import { z } from 'zod'

const id = z.number().int().positive()
const inputName = (max: number) => z.string().trim().min(1).max(max)
const nullableText = (max: number) => z.string().trim().max(max).nullable()

export const placeInput = z.object({
  name: inputName(100),
  location: inputName(200),
  hint: nullableText(300),
})
export type PlaceInput = z.infer<typeof placeInput>

export const placePatch = placeInput.partial().refine((value) => Object.keys(value).length > 0)
export type PlacePatch = z.infer<typeof placePatch>

export const itemInput = z.object({
  name: inputName(200),
  details: nullableText(300),
})
export type ItemInput = z.infer<typeof itemInput>

export const itemsInput = z.object({
  items: z.array(itemInput).min(1).max(100),
})
export type ItemsInput = z.infer<typeof itemsInput>

export const itemPatch = z.object({
  name: inputName(200).optional(),
  details: nullableText(300).optional(),
  placeId: id.optional(),
}).refine((value) => Object.keys(value).length > 0)
export type ItemPatch = z.infer<typeof itemPatch>

export const item = z.object({
  id,
  placeId: id,
  name: z.string(),
  details: z.string().nullable(),
  photoIds: z.array(id).optional(),
})
export type Item = z.infer<typeof item>

export const placeSummary = z.object({
  id,
  name: z.string(),
  location: z.string(),
  hint: z.string().nullable(),
  itemCount: z.number().int().nonnegative(),
  photoIds: z.array(id),
})
export type PlaceSummary = z.infer<typeof placeSummary>

export const placeDetails = z.object({
  id,
  name: z.string(),
  location: z.string(),
  hint: z.string().nullable(),
  photoIds: z.array(id),
  items: z.array(item),
})
export type PlaceDetails = z.infer<typeof placeDetails>

export const recognizeInput = z.object({
  photoIds: z.array(id).min(1).max(6),
})
export type RecognizeInput = z.infer<typeof recognizeInput>

export const recognizeResult = z.object({
  items: z.array(itemInput),
})
export type RecognizeResult = z.infer<typeof recognizeResult>

export const askInput = z.object({
  question: inputName(500),
})
export type AskInput = z.infer<typeof askInput>

export const confidence = z.enum(['exact', 'possible'])
export type Confidence = z.infer<typeof confidence>

export const askMatch = z.object({
  place: z.object({
    id,
    name: z.string(),
    location: z.string(),
  }),
  photoIds: z.array(id),
  items: z.array(item),
  confidence,
})
export type AskMatch = z.infer<typeof askMatch>

export const askResult = z.object({
  matches: z.array(askMatch).max(3),
})
export type AskResult = z.infer<typeof askResult>

export const storageStatus = z.object({
  usedBytes: z.number().int().nonnegative(),
  warningAtBytes: z.number().int().nonnegative(),
  warning: z.boolean(),
})
export type StorageStatus = z.infer<typeof storageStatus>

export const theme = z.enum(['classic', 'pipboy'])
export type Theme = z.infer<typeof theme>

export const appearanceSettings = z.object({
  theme,
}).strict()
export type AppearanceSettings = z.infer<typeof appearanceSettings>

export const recognizeModelOutput = z.object({
  items: z.array(z.object({
    name: z.string(),
    details: z.string().nullable(),
  })),
})
export type RecognizeModelOutput = z.infer<typeof recognizeModelOutput>

export const askModelOutput = z.object({
  matches: z.array(z.object({
    placeId: id,
    itemIds: z.array(id),
    confidence,
  })),
})
export type AskModelOutput = z.infer<typeof askModelOutput>

export const apiError = z.object({
  error: z.enum([
    'unauthorized',
    'invalid_request',
    'not_found',
    'unsupported_image',
    'too_large',
    'llm_timeout',
    'llm_failed',
    'llm_unavailable',
    'request_limit',
    'ai_budget_exhausted',
    'ai_busy',
    'assistant_disabled',
    'conversation_busy',
    'pending_confirmation',
    'idempotency_conflict',
    'action_conflict',
    'action_expired',
    'photo_search_expired',
    'assistant_failed',
    'turn_interrupted',
    'internal',
  ]),
  message: z.string(),
})
export type ApiError = z.infer<typeof apiError>

export * from './assistant.ts'
export * from './photo-search.ts'

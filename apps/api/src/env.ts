export interface AppEnv {
  llmBaseURL: string
  llmApiKey: string
  llmVisionModel: string
  llmTextModel: string
  appAccessToken: string
  dataDir: string
  port: number
  corsOrigins: string[]
  gitSha: string
  photoStorageWarningBytes: number
  assistantEnabled: boolean
  assistantModel: string
  embeddingModel: string | null
  embeddingBaseURL: string
  embeddingApiKey: string
}

function required(source: NodeJS.ProcessEnv, name: string): string {
  const value = source[name]?.trim()
  if (!value) throw new Error(`Не задана переменная ${name}.`)
  return value
}

function positiveInteger(source: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const value = source[name]
  if (value === undefined || value === '') return fallback
  const parsed = Number(value)
  if (!Number.isSafeInteger(parsed) || parsed <= 0) throw new Error(`Некорректная переменная ${name}.`)
  return parsed
}

export function readEnv(source: NodeJS.ProcessEnv = process.env): AppEnv {
  const llmBaseURL = required(source, 'LLM_BASE_URL')
  try {
    if (!['http:', 'https:'].includes(new URL(llmBaseURL).protocol)) throw new Error('invalid_protocol')
  } catch {
    throw new Error('Некорректная переменная LLM_BASE_URL.')
  }

  const appAccessToken = required(source, 'APP_ACCESS_TOKEN')
  if (appAccessToken.length < 32) throw new Error('Переменная APP_ACCESS_TOKEN должна содержать не менее 32 символов.')
  if (!/^[A-Za-z0-9._~+\/-]+=*$/u.test(appAccessToken)) {
    throw new Error('Переменная APP_ACCESS_TOKEN должна быть допустимым Bearer-токеном.')
  }
  for (const name of ['LLM_BASE_URL', 'LLM_API_KEY', 'LLM_VISION_MODEL', 'LLM_TEXT_MODEL', 'LLM_ASSISTANT_MODEL', 'LLM_EMBEDDING_MODEL', 'LLM_EMBEDDING_BASE_URL', 'LLM_EMBEDDING_API_KEY']) {
    if (source[name]?.includes('\n') || source[name]?.includes('\r')) throw new Error(`Переменная ${name} не должна содержать переносы строк.`)
  }

  const corsOrigins = (source.CORS_ORIGINS ?? '')
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean)

  const enabledRaw = source.ASSISTANT_ENABLED?.trim().toLowerCase() ?? 'false'
  if (enabledRaw !== 'true' && enabledRaw !== 'false') throw new Error('Некорректная переменная ASSISTANT_ENABLED.')
  const assistantEnabled = enabledRaw === 'true'
  const embeddingModel = source.LLM_EMBEDDING_MODEL?.trim() || null
  if (assistantEnabled && !embeddingModel) throw new Error('Не задана переменная LLM_EMBEDDING_MODEL.')
  const embeddingBaseURL = source.LLM_EMBEDDING_BASE_URL?.trim() || llmBaseURL
  try {
    if (!['http:', 'https:'].includes(new URL(embeddingBaseURL).protocol)) throw new Error('invalid_protocol')
  } catch {
    throw new Error('Некорректная переменная LLM_EMBEDDING_BASE_URL.')
  }

  return {
    llmBaseURL,
    llmApiKey: required(source, 'LLM_API_KEY'),
    llmVisionModel: required(source, 'LLM_VISION_MODEL'),
    llmTextModel: required(source, 'LLM_TEXT_MODEL'),
    appAccessToken,
    dataDir: source.DATA_DIR?.trim() || './data',
    port: positiveInteger(source, 'PORT', 3000),
    corsOrigins,
    gitSha: source.GIT_SHA?.trim() || 'dev',
    photoStorageWarningBytes: positiveInteger(source, 'PHOTO_STORAGE_WARNING_BYTES', 8_589_934_592),
    assistantEnabled,
    assistantModel: source.LLM_ASSISTANT_MODEL?.trim() || required(source, 'LLM_TEXT_MODEL'),
    embeddingModel,
    embeddingBaseURL,
    embeddingApiKey: source.LLM_EMBEDDING_API_KEY?.trim() || required(source, 'LLM_API_KEY'),
  }
}

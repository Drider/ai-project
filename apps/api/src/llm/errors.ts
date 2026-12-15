export class LlmError extends Error {
  readonly kind: 'timeout' | 'failed'

  constructor(kind: 'timeout' | 'failed', cause: unknown) {
    super(kind === 'timeout' ? 'Модель не ответила вовремя.' : 'Не удалось получить ответ модели.', { cause })
    this.name = 'LlmError'
    this.kind = kind
  }
}

export function toLlmError(error: unknown): LlmError {
  if (error instanceof LlmError) return error

  let cause = error
  while (cause instanceof Error) {
    if (cause.name === 'TimeoutError' || cause.name === 'AbortError') return new LlmError('timeout', error)
    cause = cause.cause
  }

  return new LlmError('failed', error)
}

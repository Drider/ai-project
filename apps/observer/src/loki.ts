export const LOG_SERVICES = [
  'api',
  'observer',
  'caddy',
  'prometheus',
  'grafana',
  'node-exporter',
  'loki',
  'alloy',
  'monitoring-control',
] as const

export type LogService = typeof LOG_SERVICES[number]

type LokiRangeResponse = {
  status?: unknown
  data?: {
    result?: Array<{
      stream?: Record<string, unknown>
      metric?: Record<string, unknown>
      values?: unknown[]
      value?: unknown
    }>
  }
}

function parsePeriod(from: unknown, to: unknown) {
  const isoWithTimezone = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/u
  if (typeof from !== 'string' || typeof to !== 'string' || !isoWithTimezone.test(from) || !isoWithTimezone.test(to)) {
    throw new Error('invalid_tool_period')
  }
  const start = Date.parse(from)
  const end = Date.parse(to)
  const now = Date.now()
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start || end - start > 7 * 86400000 || end > now + 5 * 60000 || start < now - 7 * 86400000) {
    throw new Error('invalid_tool_period')
  }
  return { start, end }
}

function validService(value: unknown): value is LogService {
  return typeof value === 'string' && (LOG_SERVICES as readonly string[]).includes(value)
}

function selector(service?: LogService) {
  return service ? `{service=${JSON.stringify(service)}}` : '{service=~"^(api|observer|caddy|prometheus|grafana|node-exporter|loki|alloy|monitoring-control)$"}'
}

function timestamp(value: unknown) {
  if (typeof value !== 'string' || !/^\d{1,20}$/u.test(value)) return null
  const milliseconds = Number(BigInt(value) / 1000000n)
  return Number.isFinite(milliseconds) ? new Date(milliseconds).toISOString() : null
}

export function createLokiLogReader(options: { baseURL: string; fetch?: typeof globalThis.fetch }) {
  const fetcher = options.fetch ?? globalThis.fetch

  async function query(path: string, params: URLSearchParams, signal: AbortSignal) {
    const url = new URL(path, options.baseURL)
    url.search = params.toString()
    const response = await fetcher(url, { signal, headers: { accept: 'application/json' } })
    if (!response.ok) throw new Error(`loki_http_${response.status}`)
    const body = await response.json() as LokiRangeResponse
    if (body.status !== 'success' || !body.data || !Array.isArray(body.data.result)) throw new Error('loki_response_invalid')
    return body.data.result
  }

  async function search(input: { from: string; to: string; service?: LogService; contains?: string; limit: number }, signal: AbortSignal) {
    const { start, end } = parsePeriod(input.from, input.to)
    if ((input.service !== undefined && !validService(input.service)) || !Number.isInteger(input.limit) || input.limit < 1 || input.limit > 8) throw new Error('invalid_tool_arguments')
    if (input.contains !== undefined && (typeof input.contains !== 'string' || input.contains.length < 1 || input.contains.length > 120 || /[\u0000-\u001f\u007f]/u.test(input.contains))) throw new Error('invalid_tool_arguments')

    let logql = selector(input.service)
    if (input.contains) logql += ` |= ${JSON.stringify(input.contains)}`
    const params = new URLSearchParams({
      query: logql,
      start: String(BigInt(start) * 1000000n),
      end: String(BigInt(end) * 1000000n),
      direction: 'backward',
      limit: String(input.limit),
    })
    const streams = await query('/loki/api/v1/query_range', params, signal)
    const lines = streams.flatMap((stream) => {
      const service = stream.stream?.service
      if (!validService(service) || !Array.isArray(stream.values)) return []
      return stream.values.flatMap((entry) => {
        if (!Array.isArray(entry) || entry.length < 2 || typeof entry[1] !== 'string') return []
        const at = timestamp(entry[0])
        if (!at) return []
        return [{ at, service, message: entry[1].replace(/[\u0000-\u001f\u007f]/gu, ' ').slice(0, 800) }]
      })
    }).sort((a, b) => Date.parse(b.at) - Date.parse(a.at)).slice(0, input.limit)

    return { from: new Date(start).toISOString(), to: new Date(end).toISOString(), service: input.service ?? 'all', returned: lines.length, mayBeMore: lines.length >= input.limit, note: lines.length ? undefined : 'В Loki нет совпадающих строк. Пустой результат не доказывает отсутствие проблемы: сбор мог быть недоступен или ещё не включён для этого периода.', lines }
  }

  async function errorSummary(input: { from: string; to: string; service?: LogService }, signal: AbortSignal) {
    const { start, end } = parsePeriod(input.from, input.to)
    if (input.service !== undefined && !validService(input.service)) throw new Error('invalid_tool_arguments')
    const durationSeconds = Math.ceil((end - start) / 1000)
    const logql = `sum by (service) (count_over_time(${selector(input.service)} |~ "(?i)(error|exception|panic|fatal)"[${durationSeconds}s]))`
    const params = new URLSearchParams({ query: logql, time: String(BigInt(end) * 1000000n) })
    const result = await query('/loki/api/v1/query', params, signal)
    const counts = result.flatMap((row) => {
      const service = row.metric?.service
      const value = row.value
      if (!validService(service) || !Array.isArray(value) || typeof value[1] !== 'string') return []
      const count = Number(value[1])
      return Number.isFinite(count) ? [{ service, matchingLines: count }] : []
    }).sort((a, b) => b.matchingLines - a.matchingLines)
    return { from: new Date(start).toISOString(), to: new Date(end).toISOString(), signal: 'lines matching error|exception|panic|fatal', service: input.service ?? 'all', counts, note: 'Счётчики относятся только к строкам, которые были собраны и сохранены в Loki; отсутствие совпадений не доказывает, что сбоев не было.' }
  }

  return { search, errorSummary }
}

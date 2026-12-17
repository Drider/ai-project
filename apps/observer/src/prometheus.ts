export const PROMETHEUS_QUERIES = {
  cpu_percent: '100 * (1 - avg(rate(node_cpu_seconds_total{mode="idle"}[5m])))',
  memory_percent: '100 * (1 - node_memory_MemAvailable_bytes / node_memory_MemTotal_bytes)',
  disk_free_percent: '100 * node_filesystem_avail_bytes{fstype!="tmpfs",mountpoint="/"} / node_filesystem_size_bytes{fstype!="tmpfs",mountpoint="/"}',
  targets_up: 'up',
  model_error_rate: 'sum(rate(gde_llm_calls_total{outcome="error"}[5m])) / clamp_min(sum(rate(gde_llm_calls_total[5m])), 1)',
  model_p95_seconds: 'histogram_quantile(0.95, sum(rate(gde_llm_duration_seconds_bucket[5m])) by (le))',
  telemetry_outbox_events: 'gde_telemetry_outbox_events',
} as const
export type PrometheusMetric = keyof typeof PROMETHEUS_QUERIES

export function createPrometheusReader(options: { baseURL: string; fetch?: typeof globalThis.fetch }) {
  const fetcher = options.fetch ?? globalThis.fetch
  return async function queryRange(input: { metric: string; from: string; to: string }, signal: AbortSignal) {
    if (!Object.hasOwn(PROMETHEUS_QUERIES, input.metric)) throw new Error('unknown_prometheus_metric')
    const from = Date.parse(input.from)
    const to = Date.parse(input.to)
    const spanMs = to - from
    if (!Number.isFinite(from) || !Number.isFinite(to) || spanMs <= 0 || spanMs > 15 * 86400000) throw new Error('invalid_prometheus_range')
    const step = Math.max(60, Math.ceil(spanMs / 359000))
    const url = new URL('/api/v1/query_range', options.baseURL)
    url.searchParams.set('query', PROMETHEUS_QUERIES[input.metric as PrometheusMetric])
    url.searchParams.set('start', String(from / 1000))
    url.searchParams.set('end', String(to / 1000))
    url.searchParams.set('step', String(step))
    const response = await fetcher(url, { signal })
    if (!response.ok) throw new Error(`prometheus_http_${response.status}`)
    const body = await response.json() as { status?: string; data?: { resultType?: string; result?: Array<{ metric: Record<string, string>; values?: Array<[number, string]>; value?: [number, string] }> } }
    if (body.status !== 'success' || !Array.isArray(body.data?.result)) throw new Error('prometheus_invalid_response')
    const series = body.data.result.slice(0, 10).map((row) => ({
      labels: row.metric,
      values: (row.values ?? (row.value ? [row.value] : [])).slice(-360).map(([timestamp, value]) => ({ timestamp: new Date(timestamp * 1000).toISOString(), value: Number(value) })),
    }))
    return { metric: input.metric, from: input.from, to: input.to, stepSeconds: step, series, truncated: body.data.result.length > 10 }
  }
}

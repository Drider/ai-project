import type { ObserverToolDefinition } from './model.ts'
import { PROMETHEUS_QUERIES, type PrometheusMetric } from './prometheus.ts'
import { createLokiLogReader, LOG_SERVICES } from './loki.ts'

const rangeArgs = {
  type: 'object',
  properties: { from: { type: 'string', description: 'Начало периода в ISO 8601 UTC.' }, to: { type: 'string', description: 'Конец периода в ISO 8601 UTC.' } },
  required: ['from', 'to'],
  additionalProperties: false,
}

export const diagnosticTools: ObserverToolDefinition[] = [
  { type: 'function', function: { name: 'get_summary', description: 'Получи число обращений к модели, ошибки, токены, затраты, среднее время и агрегат вызовов инструментов за период.', parameters: rangeArgs } },
  { type: 'function', function: { name: 'get_top_requests', description: 'Найди самые дорогие или медленные запросы в периоде.', parameters: { ...rangeArgs, properties: { ...rangeArgs.properties, sort: { type: 'string', enum: ['cost', 'duration'] }, limit: { type: 'integer', minimum: 1, maximum: 20 } }, required: ['from', 'to', 'sort', 'limit'] } } },
  { type: 'function', function: { name: 'get_errors', description: 'Найди ошибки в периоде и их traceId.', parameters: { ...rangeArgs, properties: { ...rangeArgs.properties, limit: { type: 'integer', minimum: 1, maximum: 20 } }, required: ['from', 'to', 'limit'] } } },
  { type: 'function', function: { name: 'get_logs', description: 'Ищи структурированные диагностические события за период; raw-тела здесь не возвращаются.', parameters: { ...rangeArgs, properties: { ...rangeArgs.properties, limit:{type:'integer',minimum:1,maximum:20},traceId:{type:'string',maxLength:100},errorCode:{type:'string',maxLength:80},operation:{type:'string',maxLength:40} }, required:['from','to','limit'] } } },
  { type: 'function', function: { name: 'search_container_logs', description: 'Ищи строки журналов контейнеров за период до 7 дней. service ограничен фиксированным списком; если не задан, ищи по всем. contains — буквальная подстрока, не LogQL. Возвращается не более 8 строк длиной до 800 символов.', parameters: { type:'object', properties:{ from:{type:'string',description:'Начало периода в ISO 8601.'}, to:{type:'string',description:'Конец периода в ISO 8601.'}, service:{type:'string',enum:LOG_SERVICES}, contains:{type:'string',minLength:1,maxLength:120}, limit:{type:'integer',minimum:1,maximum:8} }, required:['from','to','limit'], additionalProperties:false } } },
  { type: 'function', function: { name: 'summarize_container_logs', description: 'Посчитай строки журналов, содержащие error, exception, panic или fatal, по сервисам за период до 7 дней. Инструмент не раскрывает произвольные запросы Loki.', parameters: { type:'object', properties:{ from:{type:'string',description:'Начало периода в ISO 8601 UTC.'}, to:{type:'string',description:'Конец периода в ISO 8601 UTC.'}, service:{type:'string',enum:LOG_SERVICES} }, required:['from','to'], additionalProperties:false } } },
  { type: 'function', function: { name: 'get_trace', description: 'Получи шаги одной трассы по traceId.', parameters: { type: 'object', properties: { traceId: { type: 'string', minLength: 1, maxLength: 100 } }, required: ['traceId'], additionalProperties: false } } },
  { type: 'function', function: { name: 'get_monitoring_settings', description: 'Прочитай действующие пороги бюджета и ошибок и настройки сбора.', parameters: { type: 'object', properties: {}, additionalProperties: false } } },
  { type: 'function', function: { name: 'propose_settings_change', description: 'Подготовь изменение порога, времени отчёта или настройки сбора. Инструмент не применяет его: владелец должен подтвердить отдельной кнопкой.', parameters: { type: 'object', properties: { key: { type: 'string', enum: ['reportTime', 'budgetRub', 'consecutiveFailures', 'errorRatePercent', 'errorWindowMinutes', 'minimumCalls', 'captureContent', 'captureRaw'] }, value: { oneOf: [{ type: 'number' }, { type: 'boolean' }, { type: 'string' }] } }, required: ['key', 'value'], additionalProperties: false } } },
  { type: 'function', function: { name: 'get_service_health', description: 'Проверь доступность API приложения, Monitoring API, Prometheus, Loki и сборщика Alloy.', parameters: { type: 'object', properties: {}, additionalProperties: false } } },
  { type: 'function', function: { name: 'get_timeseries', description: 'Получить агрегированный ряд ресурсов или метрик приложения за период из списка разрешённых метрик.', parameters: { type: 'object', properties: { metric: { type: 'string', enum: Object.keys(PROMETHEUS_QUERIES) }, from: { type: 'string' }, to: { type: 'string' } }, required: ['metric', 'from', 'to'], additionalProperties: false } } },
]

export function createDiagnosticToolExecutor(options: {
  apiURL: string; apiToken: string; fetch?: typeof globalThis.fetch
  lokiURL?: string
  proposeSetting?: (key: string, value: number | boolean | string) => unknown | Promise<unknown>
  getServiceHealth?: (signal: AbortSignal) => Promise<unknown>
  getTimeseries?: (input: { metric: string; from: string; to: string }, signal: AbortSignal) => Promise<unknown>
}) {
  const fetcher = options.fetch ?? globalThis.fetch
  const loki = options.lokiURL ? createLokiLogReader({ baseURL: options.lokiURL, fetch: fetcher }) : null

  async function get(path: string, signal: AbortSignal): Promise<unknown> {
    const response = await fetcher(new URL(path, options.apiURL), {
      headers: { authorization: `Bearer ${options.apiToken}` },
      signal,
    })
    if (!response.ok) throw new Error(`monitoring_api_http_${response.status}`)
    return response.json()
  }

  async function execute(name: string, args: unknown, signal: AbortSignal): Promise<unknown> {
    if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('invalid_tool_arguments')
    const params = args as Record<string, unknown>
    if (name === 'search_container_logs') {
      if (Object.keys(params).some((key)=>!['from','to','service','contains','limit'].includes(key)) || typeof params.from !== 'string' || typeof params.to !== 'string' || !Number.isInteger(params.limit) || (params.limit as number) < 1 || (params.limit as number) > 8 || (params.service !== undefined && (typeof params.service !== 'string' || !(LOG_SERVICES as readonly string[]).includes(params.service))) || (params.contains !== undefined && typeof params.contains !== 'string')) throw new Error('invalid_tool_arguments')
      if (!loki) throw new Error('loki_unavailable')
      return loki.search({ from: params.from, to: params.to, service: params.service as typeof LOG_SERVICES[number] | undefined, contains: params.contains as string | undefined, limit: params.limit as number }, signal)
    }
    if (name === 'summarize_container_logs') {
      if (Object.keys(params).some((key)=>!['from','to','service'].includes(key)) || typeof params.from !== 'string' || typeof params.to !== 'string' || (params.service !== undefined && (typeof params.service !== 'string' || !(LOG_SERVICES as readonly string[]).includes(params.service)))) throw new Error('invalid_tool_arguments')
      if (!loki) throw new Error('loki_unavailable')
      return loki.errorSummary({ from: params.from, to: params.to, service: params.service as typeof LOG_SERVICES[number] | undefined }, signal)
    }
    if (name === 'get_monitoring_settings') {
      if (Object.keys(params).length) throw new Error('invalid_tool_arguments')
      return get('/internal/settings', signal)
    }
    if (name === 'propose_settings_change') {
      if (Object.keys(params).some((key) => !['key', 'value'].includes(key)) || typeof params.key !== 'string' || (typeof params.value !== 'number' && typeof params.value !== 'boolean' && typeof params.value !== 'string') || !options.proposeSetting) throw new Error('invalid_tool_arguments')
      return options.proposeSetting(params.key, params.value)
    }
    if (name === 'get_service_health') {
      if (Object.keys(params).length || !options.getServiceHealth) throw new Error('invalid_tool_arguments')
      return options.getServiceHealth(signal)
    }
    if (name === 'get_timeseries') {
      if (Object.keys(params).length !== 3 || typeof params.metric !== 'string' || !Object.hasOwn(PROMETHEUS_QUERIES, params.metric) || typeof params.from !== 'string' || typeof params.to !== 'string' || !options.getTimeseries) throw new Error('invalid_tool_arguments')
      return options.getTimeseries({ metric: params.metric as PrometheusMetric, from: params.from, to: params.to }, signal)
    }
    if (name === 'get_trace') {
      if (typeof params.traceId !== 'string' || !/^[a-zA-Z0-9._:-]{1,100}$/u.test(params.traceId) || Object.keys(params).some((key) => key !== 'traceId')) throw new Error('invalid_tool_arguments')
      return get(`/internal/traces/${encodeURIComponent(params.traceId)}`, signal)
    }
    if (!['get_summary', 'get_top_requests', 'get_errors', 'get_logs'].includes(name)) throw new Error('unknown_tool')
    const from = params.from
    const to = params.to
    if (typeof from !== 'string' || typeof to !== 'string' || !Number.isFinite(Date.parse(from)) || !Number.isFinite(Date.parse(to)) || Date.parse(to) <= Date.parse(from) || Date.parse(to) - Date.parse(from) > 31 * 86400000) throw new Error('invalid_tool_period')

    const query = new URLSearchParams({ from, to })
    if (name === 'get_summary') {
      if (Object.keys(params).some((key) => !['from', 'to'].includes(key))) throw new Error('invalid_tool_arguments')
      return get(`/internal/summary?${query}`, signal)
    }
    const limit = params.limit
    if (!Number.isInteger(limit) || (limit as number) < 1 || (limit as number) > 20) throw new Error('invalid_tool_arguments')
    query.set('limit', String(limit))
    if (name === 'get_errors') {
      if (Object.keys(params).some((key) => !['from', 'to', 'limit'].includes(key))) throw new Error('invalid_tool_arguments')
      return get(`/internal/errors?${query}`, signal)
    }
    if (name === 'get_logs') {
      if (Object.keys(params).some((key)=>!['from','to','limit','traceId','errorCode','operation'].includes(key))) throw new Error('invalid_tool_arguments')
      if (params.traceId!==undefined&&(typeof params.traceId!=='string'||!/^[A-Za-z0-9._:-]{1,100}$/u.test(params.traceId))) throw new Error('invalid_tool_arguments')
      if (params.errorCode!==undefined&&(typeof params.errorCode!=='string'||!/^[A-Za-z0-9._-]{1,80}$/u.test(params.errorCode))) throw new Error('invalid_tool_arguments')
      if (params.operation!==undefined&&(typeof params.operation!=='string'||!/^[A-Za-z0-9._-]{1,40}$/u.test(params.operation))) throw new Error('invalid_tool_arguments')
      if(params.traceId)query.set('traceId',params.traceId as string)
      if(params.errorCode)query.set('errorCode',params.errorCode as string)
      if(params.operation)query.set('operation',params.operation as string)
      return get(`/internal/logs?${query}`,signal)
    }
    if ((params.sort !== 'cost' && params.sort !== 'duration') || Object.keys(params).some((key) => !['from', 'to', 'sort', 'limit'].includes(key))) throw new Error('invalid_tool_arguments')
    query.set('sort', params.sort)
    return get(`/internal/requests?${query}`, signal)
  }

  return { definitions: diagnosticTools, execute }
}

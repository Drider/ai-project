export function createServiceHealthReader(options: { serviceURL: string; monitoringURL: string; prometheusURL: string; lokiURL?: string; alloyURL?: string; fetch?: typeof globalThis.fetch }) {
  const fetcher = options.fetch ?? globalThis.fetch
  return async function getServiceHealth(signal: AbortSignal) {
    const check = async (url: string) => {
      try {
        const response = await fetcher(url, { signal })
        return { status: response.ok ? 'ok' as const : 'error' as const, httpStatus: response.status }
      } catch (error) {
        return { status: 'unavailable' as const, code: error instanceof Error && error.name === 'AbortError' ? 'timeout' : 'connection_failed' }
      }
    }
    const [service, monitoring, prometheus] = await Promise.all([
      check(options.serviceURL), check(new URL('/health', options.monitoringURL).toString()), check(new URL('/-/healthy', options.prometheusURL).toString()),
    ])
    const [loki, alloy] = await Promise.all([
      options.lokiURL ? check(new URL('/ready', options.lokiURL).toString()) : Promise.resolve(undefined),
      options.alloyURL ? check(new URL('/-/ready', options.alloyURL).toString()) : Promise.resolve(undefined),
    ])
    return { checkedAt: new Date().toISOString(), components: { service, monitoring, prometheus, ...(loki ? { loki } : {}), ...(alloy ? { alloy } : {}) } }
  }
}

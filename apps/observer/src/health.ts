export function createServiceHealthReader(options: { serviceURL: string; monitoringURL: string; prometheusURL: string; fetch?: typeof globalThis.fetch }) {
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
    return { checkedAt: new Date().toISOString(), components: { service, monitoring, prometheus } }
  }
}

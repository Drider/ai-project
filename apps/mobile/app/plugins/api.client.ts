import { createApiClient } from '@gde/api-client'
import { clearToken, loadToken, saveToken } from '../utils/token'

export default defineNuxtPlugin(async () => {
  const router = useRouter()
  const config = useRuntimeConfig()
  const token = useState<string | null>('gde-token', () => null)
  token.value = await loadToken()

  const api = createApiClient({
    baseUrl: config.public.apiBase,
    getToken: () => token.value,
    onUnauthorized: () => {
      void (async () => {
        await clearToken()
        token.value = null
        if (router.currentRoute.value.path !== '/token') await router.replace('/token')
      })()
    },
  })

  return {
    provide: {
      api,
      saveToken: async (value: string) => {
        await saveToken(value)
        token.value = value
      },
      clearToken: async () => {
        await clearToken()
        token.value = null
      },
    },
  }
})

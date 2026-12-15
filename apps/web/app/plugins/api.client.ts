import { createApiClient } from '@gde/api-client'
import { TOKEN_KEY } from '../utils/token'

export default defineNuxtPlugin(() => {
  const router = useRouter()
  const config = useRuntimeConfig()
  const api = createApiClient({
    baseUrl: config.public.apiBaseUrl,
    getToken: () => localStorage.getItem(TOKEN_KEY),
    onUnauthorized: () => {
      localStorage.removeItem(TOKEN_KEY)
      if (router.currentRoute.value.path !== '/token') void router.replace('/token')
    },
  })

  return { provide: { api } }
})

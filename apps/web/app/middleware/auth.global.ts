import { TOKEN_KEY } from '../utils/token'

export default defineNuxtRouteMiddleware((to) => {
  if (import.meta.server) return
  if (to.path !== '/token' && !localStorage.getItem(TOKEN_KEY)) return navigateTo('/token')
})

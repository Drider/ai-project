import { loadToken } from '../utils/token'

export default defineNuxtRouteMiddleware(async (to) => {
  if (import.meta.server || to.path === '/token') return
  if (!await loadToken()) return navigateTo('/token')
})

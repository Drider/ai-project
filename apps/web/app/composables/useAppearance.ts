import { createThemeSession } from '@gde/api-client'
import type { Theme } from '@gde/contracts'
import type { ThemeState } from '@gde/api-client'

const THEME_KEY = 'gde-theme'

export function useAppearance() {
  const { $api } = useNuxtApp()
  const route = useRoute()
  const state = ref<ThemeState>({ theme: 'classic', confirmed: 'classic', saving: false, failedChoice: null })
  let session: ReturnType<typeof createThemeSession> | null = null
  let lastRefreshAt = 0

  function apply(theme: Theme): void {
    if (!import.meta.client) return
    if (theme === 'pipboy') document.documentElement.dataset.theme = theme
    else delete document.documentElement.dataset.theme
  }

  function readCachedTheme(): Theme {
    try {
      return localStorage.getItem(THEME_KEY) === 'pipboy' ? 'pipboy' : 'classic'
    } catch {
      return 'classic'
    }
  }

  function remember(theme: Theme): void {
    try {
      localStorage.setItem(THEME_KEY, theme)
    } catch {
      // Appearance still works for this session when browser storage is disabled.
    }
  }

  if (import.meta.client) {
    const cached = readCachedTheme()
    state.value = { theme: cached, confirmed: cached, saving: false, failedChoice: null }
    apply(cached)
  }

  function startSession(): void {
    if (session || route.path === '/token') return
    session = createThemeSession($api, state.value.confirmed, (next) => {
      state.value = next
      apply(next.theme)
      remember(next.confirmed)
    })
    void session.refresh()
  }

  function stopSession(): void {
    session?.dispose()
    session = null
  }

  function refreshOnReturn(): void {
    const now = Date.now()
    if (now - lastRefreshAt < 700) return
    lastRefreshAt = now
    void session?.refresh()
  }

  onMounted(() => {
    startSession()
    document.addEventListener('visibilitychange', onVisibilityChange)
    window.addEventListener('focus', refreshOnReturn)
  })

  function onVisibilityChange(): void {
    if (document.visibilityState === 'visible') refreshOnReturn()
  }

  watch(() => route.path === '/token', (isTokenPage) => {
    if (isTokenPage) stopSession()
    else startSession()
  })

  onBeforeUnmount(() => {
    stopSession()
    if (import.meta.client) {
      document.removeEventListener('visibilitychange', onVisibilityChange)
      window.removeEventListener('focus', refreshOnReturn)
    }
  })

  return {
    state,
    choose(theme: Theme) {
      return session?.choose(theme) ?? Promise.resolve()
    },
  }
}

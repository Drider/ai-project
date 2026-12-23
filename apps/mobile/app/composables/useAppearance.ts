import { App } from '@capacitor/app'
import { Capacitor, registerPlugin, type PluginListenerHandle } from '@capacitor/core'
import { createThemeSession } from '@gde/api-client'
import type { Theme } from '@gde/contracts'
import type { ThemeState } from '@gde/api-client'

const THEME_KEY = 'gde-theme'

interface AppAppearancePlugin {
  setTheme(options: { theme: Theme }): Promise<void>
}

const appAppearance = registerPlugin<AppAppearancePlugin>('AppAppearance')

export function useAppearance() {
  const { $api } = useNuxtApp()
  const route = useRoute()
  const state = ref<ThemeState>({ theme: 'classic', confirmed: 'classic', saving: false, failedChoice: null })
  let session: ReturnType<typeof createThemeSession> | null = null
  let appStateListener: PluginListenerHandle | null = null
  let stopped = false
  let lastRefreshAt = 0

  function apply(theme: Theme): void {
    if (!import.meta.client) return
    if (theme === 'pipboy') document.documentElement.dataset.theme = theme
    else delete document.documentElement.dataset.theme
    if (Capacitor.getPlatform() === 'android') {
      void appAppearance.setTheme({ theme }).catch(() => undefined)
    }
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

  function onVisibilityChange(): void {
    if (document.visibilityState === 'visible') refreshOnReturn()
  }

  onMounted(async () => {
    startSession()
    document.addEventListener('visibilitychange', onVisibilityChange)
    window.addEventListener('focus', refreshOnReturn)

    if (Capacitor.isNativePlatform()) {
      try {
        appStateListener = await App.addListener('appStateChange', ({ isActive }) => {
          if (isActive) refreshOnReturn()
        })
        if (stopped) {
          await appStateListener.remove()
          appStateListener = null
        }
      } catch {
        // The native lifecycle listener is unavailable in browser preview.
      }
    }
  })

  watch(() => route.path === '/token', (isTokenPage) => {
    if (isTokenPage) stopSession()
    else startSession()
  })

  onBeforeUnmount(() => {
    stopped = true
    stopSession()
    if (import.meta.client) {
      document.removeEventListener('visibilitychange', onVisibilityChange)
      window.removeEventListener('focus', refreshOnReturn)
    }
    void appStateListener?.remove()
  })

  return {
    state,
    choose(theme: Theme) {
      return session?.choose(theme) ?? Promise.resolve()
    },
  }
}

import type { ApiClient } from './index.ts'
import type { Theme } from '@gde/contracts'

export interface ThemeState {
  theme: Theme
  confirmed: Theme
  saving: boolean
  failedChoice: Theme | null
}

export interface ThemeSession {
  refresh(): Promise<void>
  choose(theme: Theme): Promise<void>
  dispose(): void
}

export function createThemeSession(
  api: Pick<ApiClient, 'getAppearance' | 'setAppearance'>,
  initial: Theme,
  notify: (state: ThemeState) => void,
): ThemeSession {
  let state: ThemeState = { theme: initial, confirmed: initial, saving: false, failedChoice: null }
  let revision = 0
  let readInFlight: Promise<void> | null = null
  let saveInFlight: Promise<void> | null = null
  let refreshAfterSave = false
  let disposed = false

  function publish(next: ThemeState): void {
    state = next
    if (!disposed) notify(state)
  }

  function refresh(): Promise<void> {
    if (disposed) return Promise.resolve()
    if (saveInFlight) {
      refreshAfterSave = true
      return saveInFlight
    }
    if (readInFlight) return readInFlight

    const requestRevision = revision
    let request: Promise<void>
    request = api.getAppearance()
      .then(({ theme }) => {
        if (disposed || revision !== requestRevision) return
        publish({ theme, confirmed: theme, saving: false, failedChoice: null })
      })
      .catch(() => {
        // A temporary read failure keeps the last confirmed appearance.
      })
      .finally(() => {
        if (readInFlight === request) readInFlight = null
      })
    readInFlight = request
    return request
  }

  function choose(theme: Theme): Promise<void> {
    if (disposed) return Promise.resolve()
    if (saveInFlight) return saveInFlight
    if (theme === state.theme && state.failedChoice === null) return Promise.resolve()

    const operation = ++revision
    readInFlight = null
    publish({ ...state, theme, saving: true, failedChoice: null })

    let request: Promise<void>
    request = api.setAppearance(theme)
      .then(({ theme: confirmed }) => {
        if (disposed || revision !== operation) return
        publish({ theme: confirmed, confirmed, saving: false, failedChoice: null })
      })
      .catch(() => {
        if (disposed || revision !== operation) return
        publish({ theme: state.confirmed, confirmed: state.confirmed, saving: false, failedChoice: theme })
      })
      .finally(async () => {
        if (saveInFlight === request) saveInFlight = null
        if (refreshAfterSave && !disposed) {
          refreshAfterSave = false
          await refresh()
        }
      })
    saveInFlight = request
    return request
  }

  return {
    refresh,
    choose,
    dispose() {
      disposed = true
      revision += 1
      refreshAfterSave = false
      readInFlight = null
    },
  }
}

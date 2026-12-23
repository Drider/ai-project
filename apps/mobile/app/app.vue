<script setup lang="ts">
import { App } from '@capacitor/app'
import { Capacitor, type PluginListenerHandle } from '@capacitor/core'
import { restorePhoto } from './utils/camera'
import type { RestoredAssistantPhoto, RestoredQuickSearchPhoto } from './utils/camera'

const restoredCapture = useState<{ placeId: number; photo: Blob } | null>('restored-camera-photo', () => null)
const restoredSearchPhoto = useState<RestoredQuickSearchPhoto | null>('restored-quick-search-photo', () => null)
const restoredAssistantPhoto = useState<RestoredAssistantPhoto | null>('restored-assistant-photo', () => null)
const router = useRouter()
const route = useRoute()
const appearance = useAppearance()
let restoredListener: PluginListenerHandle | null = null

function currentFor(path: string): 'page' | 'location' | undefined {
  if (route.path === path) return 'page'
  return route.path.startsWith(`${path}/`) ? 'location' : undefined
}

onMounted(async () => {
  if (!Capacitor.isNativePlatform()) return
  try {
    restoredListener = await App.addListener('appRestoredResult', async (event) => {
      const restored = await restorePhoto(event)
      if (!restored) return
      if (restored.kind === 'quick-search') {
        restoredSearchPhoto.value = { photo: restored.photo, target: restored.target }
        await router.replace('/')
      } else if (restored.kind === 'assistant') {
        restoredAssistantPhoto.value = restored
        await router.replace(`/assistant/${encodeURIComponent(restored.target.conversationId)}`)
      } else {
        restoredCapture.value = { placeId: restored.placeId, photo: restored.photo }
        await router.replace(`/places/${restored.placeId}`)
      }
    })
  } catch {
    // The listener is available only in the native Capacitor runtime.
  }
})

onBeforeUnmount(() => void restoredListener?.remove())
</script>

<template>
  <UApp>
    <div class="app-shell app-shell--mobile">
      <header v-if="$route.path !== '/token'" class="mobile-topbar">
        <div class="app-shell__identity">
          <NuxtLink to="/" class="brand"><img class="brand__mark" src="/logo.svg" alt="" />Где что лежит</NuxtLink>
          <ThemeToggle :state="appearance.state.value" @choose="appearance.choose" />
        </div>
        <nav class="mobile-navigation" aria-label="Главная навигация">
          <NuxtLink to="/" :aria-current="currentFor('/')" class="app-nav-link">
            <svg class="app-nav-link__icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><circle cx="10.5" cy="10.5" r="6.25" /><path d="m15.2 15.2 5 5" /></svg>
            <span class="app-nav-link__label">Поиск</span>
          </NuxtLink>
          <NuxtLink to="/places" :aria-current="currentFor('/places')" class="app-nav-link">
            <svg class="app-nav-link__icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="m3 7 9-4 9 4-9 4-9-4Z" /><path d="M3 7v10l9 4 9-4V7M12 11v10" /></svg>
            <span class="app-nav-link__label">Коробки</span>
          </NuxtLink>
          <NuxtLink to="/assistant" :aria-current="currentFor('/assistant')" class="app-nav-link">
            <svg class="app-nav-link__icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M4 4.5h16v15H4z" /><path d="m8 10 2 2-2 2m4 0h4" /></svg>
            <span class="app-nav-link__label">Помощник</span>
          </NuxtLink>
        </nav>
      </header>
      <NuxtPage />
    </div>
  </UApp>
</template>

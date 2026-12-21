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
          <NuxtLink to="/" class="font-semibold text-primary no-underline">Где что лежит</NuxtLink>
          <ThemeToggle :state="appearance.state.value" @choose="appearance.choose" />
        </div>
        <nav class="mobile-navigation" aria-label="Главная навигация">
          <NuxtLink to="/" :aria-current="currentFor('/')">Поиск</NuxtLink>
          <NuxtLink to="/places" :aria-current="currentFor('/places')">Коробки</NuxtLink>
          <NuxtLink to="/assistant" :aria-current="currentFor('/assistant')">Помощник</NuxtLink>
        </nav>
      </header>
      <NuxtPage />
    </div>
  </UApp>
</template>

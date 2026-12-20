<script setup lang="ts">
import { App } from '@capacitor/app'
import { Capacitor, type PluginListenerHandle } from '@capacitor/core'
import { restorePhoto } from './utils/camera'

const restoredCapture = useState<{ placeId: number; photo: Blob } | null>('restored-camera-photo', () => null)
const restoredSearchPhoto = useState<{ photo: Blob; photoIndex?: number; photoCount?: number; question?: string } | null>('restored-quick-search-photo', () => null)
const router = useRouter()
let restoredListener: PluginListenerHandle | null = null

onMounted(async () => {
  if (!Capacitor.isNativePlatform()) return
  try {
    restoredListener = await App.addListener('appRestoredResult', async (event) => {
      const restored = await restorePhoto(event)
      if (!restored) return
      if (restored.kind === 'quick-search') {
        restoredSearchPhoto.value = { photo: restored.photo, ...(restored.photoIndex !== undefined ? { photoIndex: restored.photoIndex } : {}), ...(restored.photoCount !== undefined ? { photoCount: restored.photoCount } : {}), ...(restored.question ? { question: restored.question } : {}) }
        await router.replace('/')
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
    <header v-if="$route.path !== '/token'" class="mobile-topbar">
      <NuxtLink to="/" class="font-semibold text-primary no-underline">Где что лежит</NuxtLink>
      <nav class="mobile-navigation" aria-label="Главная навигация">
        <NuxtLink to="/" class="text-muted no-underline">Поиск</NuxtLink>
        <NuxtLink to="/places" class="text-muted no-underline">Коробки</NuxtLink>
        <NuxtLink to="/assistant" class="text-muted no-underline">Помощник</NuxtLink>
      </nav>
    </header>
    <NuxtPage />
  </UApp>
</template>

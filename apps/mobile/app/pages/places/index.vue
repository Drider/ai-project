<script setup lang="ts">
import { ApiRequestError } from '@gde/api-client'
import type { PlaceSummary } from '@gde/contracts'

const { $api } = useNuxtApp()
const places = ref<PlaceSummary[]>([])
const loading = ref(false)
const errorMessage = ref('')

async function loadPlaces(): Promise<void> {
  loading.value = true
  errorMessage.value = ''
  try {
    places.value = await $api.listPlaces()
  } catch (error) {
    errorMessage.value = error instanceof ApiRequestError ? error.message : 'Не удалось загрузить коробки.'
  } finally {
    loading.value = false
  }
}

onMounted(() => void loadPlaces())
</script>

<template>
  <main class="mx-auto grid w-full max-w-xl gap-4 px-4 pb-8">
    <header class="flex items-end justify-between gap-3">
      <div><p class="mb-1 text-xs font-semibold tracking-widest text-primary uppercase">Каталог</p><h1 class="text-3xl font-semibold">Коробки</h1></div>
      <UButton to="/places/new">Добавить</UButton>
    </header>
    <PhotoStorageWarning />
    <div v-if="errorMessage" class="grid justify-items-start gap-2" role="alert">
      <p class="text-sm text-error">{{ errorMessage }}</p>
      <UButton variant="outline" :disabled="loading" @click="loadPlaces">Повторить</UButton>
    </div>
    <p v-else-if="loading" class="rounded-xl bg-elevated p-4 text-sm text-muted" role="status">Загружаю список…</p>
    <p v-else-if="places.length === 0" class="rounded-xl bg-elevated p-4 text-sm text-muted">Пока коробок нет. Добавьте первую.</p>
    <ul v-else class="grid gap-3 p-0">
      <li v-for="place in places" :key="place.id" class="list-none">
        <NuxtLink :to="`/places/${place.id}`" class="block no-underline">
          <UCard class="transition hover:ring-2 hover:ring-primary/40">
            <h2 class="mb-1 text-lg font-semibold">{{ place.name }}</h2>
            <p class="mb-1 text-sm text-muted">{{ place.location }}</p>
            <p class="mb-0 text-xs text-muted">{{ place.itemCount }} вещей · {{ place.photoIds.length }} фото</p>
          </UCard>
        </NuxtLink>
      </li>
    </ul>
  </main>
</template>

<script setup lang="ts">
import { ApiRequestError } from '@gde/api-client'
import type { PlaceInput } from '@gde/contracts'

const { $api } = useNuxtApp()
const name = ref('')
const location = ref('')
const hint = ref('')
const loading = ref(false)
const errorMessage = ref('')

async function createPlace(): Promise<void> {
  if (loading.value || !name.value.trim() || !location.value.trim()) return
  loading.value = true
  errorMessage.value = ''
  const input: PlaceInput = { name: name.value.trim(), location: location.value.trim(), hint: hint.value.trim() || null }
  try {
    const place = await $api.createPlace(input)
    await navigateTo(`/places/${place.id}`)
  } catch (error) {
    errorMessage.value = error instanceof ApiRequestError ? error.message : 'Не удалось создать коробку.'
  } finally {
    loading.value = false
  }
}
</script>

<template>
  <main class="mx-auto grid w-full max-w-xl gap-4 px-4 pb-8">
    <NuxtLink to="/places" class="text-sm text-primary no-underline">← Все коробки</NuxtLink>
    <UCard>
      <h1 class="mb-4 text-2xl font-semibold">Новая коробка</h1>
      <form class="grid gap-4" @submit.prevent="createPlace">
        <div class="grid gap-1.5"><label for="place-name" class="text-sm font-medium">Название</label><UInput id="place-name" v-model="name" maxlength="100" placeholder="Коробка RC" required :disabled="loading" /></div>
        <div class="grid gap-1.5"><label for="place-location" class="text-sm font-medium">Где стоит</label><UInput id="place-location" v-model="location" maxlength="200" placeholder="Шкаф в коридоре" required :disabled="loading" /></div>
        <div class="grid gap-1.5"><label for="place-hint" class="text-sm font-medium">Подсказка (необязательно)</label><UTextarea id="place-hint" v-model="hint" maxlength="300" placeholder="Запчасти для RC-модели" :disabled="loading" /></div>
        <p v-if="errorMessage" class="text-sm text-error" role="alert">{{ errorMessage }}</p>
        <UButton type="submit" :loading="loading" :disabled="loading || !name.trim() || !location.trim()">Создать коробку</UButton>
      </form>
    </UCard>
  </main>
</template>

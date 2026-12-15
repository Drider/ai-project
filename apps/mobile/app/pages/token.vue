<script setup lang="ts">
import { ApiRequestError, createApiClient } from '@gde/api-client'

const token = ref('')
const loading = ref(false)
const errorMessage = ref('')
const config = useRuntimeConfig()

async function submit(): Promise<void> {
  if (loading.value || !token.value.trim()) return
  loading.value = true
  errorMessage.value = ''
  const value = token.value.trim()
  const api = createApiClient({
    baseUrl: config.public.apiBase,
    getToken: () => value,
    onUnauthorized: () => {},
  })
  try {
    await api.listPlaces()
    await useNuxtApp().$saveToken(value)
    await navigateTo('/')
  } catch (error) {
    errorMessage.value = error instanceof ApiRequestError && error.code === 'unauthorized'
      ? 'Токен не подошёл. Проверьте его и попробуйте ещё раз.'
      : error instanceof Error ? error.message : 'Не удалось подключиться к серверу.'
  } finally {
    loading.value = false
  }
}
</script>

<template>
  <main class="mx-auto grid min-h-[80dvh] w-full max-w-sm content-center gap-4 px-4 py-8">
    <UCard>
      <p class="mb-1 text-xs font-semibold tracking-widest text-primary uppercase">Где что лежит</p>
      <h1 class="mb-2 text-2xl font-semibold">Войдите в свой список</h1>
      <p class="mb-5 text-sm text-muted">Токен сохранится в защищённом хранилище после проверки.</p>
      <form class="grid gap-3" @submit.prevent="submit">
        <label for="access-token" class="text-sm font-medium">Токен доступа</label>
        <UInput id="access-token" v-model="token" type="password" autocomplete="current-password" required placeholder="Введите токен" :disabled="loading" />
        <p v-if="errorMessage" class="text-sm text-error" role="alert">{{ errorMessage }}</p>
        <UButton type="submit" :loading="loading" :disabled="loading || !token.trim()">Продолжить</UButton>
      </form>
    </UCard>
  </main>
</template>

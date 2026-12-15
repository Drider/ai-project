<script setup lang="ts">
import { ApiRequestError, createApiClient } from '@gde/api-client'
import { TOKEN_KEY } from '../utils/token'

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
    baseUrl: config.public.apiBaseUrl,
    getToken: () => value,
    onUnauthorized: () => {},
  })

  try {
    await api.listPlaces()
    localStorage.setItem(TOKEN_KEY, value)
    await navigateTo('/places')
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
  <form class="form-stack" @submit.prevent="submit">
    <label for="access-token">Токен доступа</label>
    <UInput
      id="access-token"
      v-model="token"
      type="password"
      autocomplete="current-password"
      required
      placeholder="Введите токен"
      :disabled="loading"
    />
    <p v-if="errorMessage" class="error-text" role="alert">{{ errorMessage }}</p>
    <UButton type="submit" :loading="loading" :disabled="loading || !token.trim()">Продолжить</UButton>
  </form>
</template>

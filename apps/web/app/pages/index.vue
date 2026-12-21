<script setup lang="ts">
import { ApiRequestError } from '@gde/api-client'
import type { AskMatch } from '@gde/contracts'

const { $api } = useNuxtApp()
const question = ref('')
const matches = ref<AskMatch[]>([])
const hasAsked = ref(false)
const loading = ref(false)
const errorMessage = ref('')

async function ask(): Promise<void> {
  if (loading.value || !question.value.trim()) return
  loading.value = true
  errorMessage.value = ''
  hasAsked.value = true
  try {
    matches.value = await $api.ask(question.value.trim())
  } catch (error) {
    errorMessage.value = error instanceof ApiRequestError ? error.message : 'Не удалось выполнить поиск.'
  } finally {
    loading.value = false
  }
}
</script>

<template>
  <main class="page">
    <section class="hero search-panel">
      <p class="eyebrow">Ваш домашний каталог</p>
      <h1>Где это лежит?</h1>
      <p class="lead">Опишите, что ищете. Покажу подходящие коробки и где они стоят.</p>
      <label class="search-field-label" for="question">Что нужно найти</label>
      <form class="ask-form" @submit.prevent="ask">
        <UInput
          id="question"
          v-model="question"
          size="lg"
          placeholder="Например, отвёртка"
          :disabled="loading"
          required
        />
        <UButton type="submit" size="lg" :loading="loading" :disabled="loading || !question.trim()">Найти</UButton>
      </form>
      <PhotoSearch />
      <div v-if="errorMessage" class="action-error" role="alert">
        <p>{{ errorMessage }}</p>
        <UButton variant="outline" :disabled="loading" @click="ask">Повторить запрос</UButton>
      </div>
    </section>
    <section v-if="hasAsked && !errorMessage" class="results" aria-label="Результаты поиска">
      <AskResults :matches="matches" :loading="loading" />
    </section>
  </main>
</template>

<style scoped>
.search-panel :deep(.photo-search) {
  padding: 1rem 0 0;
  border: 0;
  border-top: 1px solid #dfe9df;
  border-radius: 0;
  background: transparent;
}
</style>

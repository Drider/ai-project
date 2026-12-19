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
    <section class="hero">
      <p class="eyebrow">Ваш домашний каталог</p>
      <h1>Где это лежит?</h1>
      <p class="lead">Опишите, что ищете. Покажу подходящие коробки и где они стоят.</p>
      <form class="ask-form" @submit.prevent="ask">
        <label class="sr-only" for="question">Что нужно найти</label>
        <UInput
          id="question"
          v-model="question"
          size="lg"
          placeholder="Например: запчасти для машинки"
          :disabled="loading"
          required
        />
        <UButton type="submit" size="lg" :loading="loading" :disabled="loading || !question.trim()">Найти</UButton>
      </form>
      <div v-if="errorMessage" class="action-error" role="alert">
        <p>{{ errorMessage }}</p>
        <UButton variant="outline" :disabled="loading" @click="ask">Повторить запрос</UButton>
      </div>
    </section>
    <section v-if="hasAsked && !errorMessage" class="results" aria-label="Результаты поиска">
      <AskResults :matches="matches" :loading="loading" />
    </section>
    <PhotoSearch />
  </main>
</template>

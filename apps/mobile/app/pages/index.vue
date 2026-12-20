<script setup lang="ts">
import { ApiRequestError } from '@gde/api-client'
import type { AskMatch } from '@gde/contracts'
import { Capacitor } from '@capacitor/core'
import { takeQuickSearchPhoto } from '../utils/camera'

const { $api } = useNuxtApp()
const restoredPhoto = useState<{ photo: Blob; photoIndex?: number; photoCount?: number; question?: string } | null>('restored-quick-search-photo', () => null)
const camera = Capacitor.isNativePlatform() ? takeQuickSearchPhoto : undefined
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
  <main class="mx-auto grid w-full max-w-xl gap-4 px-4 pb-8">
    <section class="rounded-3xl border border-default bg-default p-5 shadow-sm">
      <p class="mb-1 text-xs font-semibold tracking-widest text-primary uppercase">Ваш домашний каталог</p>
      <h1 class="mb-2 text-3xl font-semibold">Где это лежит?</h1>
      <p class="mb-5 text-sm leading-6 text-muted">Опишите, что ищете. Покажу подходящие коробки и где они стоят.</p>
      <form class="grid gap-3" @submit.prevent="ask">
        <label for="question" class="sr-only">Что нужно найти</label>
        <UInput id="question" v-model="question" size="lg" placeholder="Например: запчасти для машинки" required :disabled="loading" />
        <UButton type="submit" size="lg" :loading="loading" :disabled="loading || !question.trim()">Найти</UButton>
      </form>
      <div v-if="errorMessage" class="mt-3 grid justify-items-start gap-2" role="alert">
        <p class="text-sm text-error">{{ errorMessage }}</p>
        <UButton variant="outline" :disabled="loading" @click="ask">Повторить запрос</UButton>
      </div>
      <UButton class="mt-4" to="/places/new" variant="outline">Добавить коробку</UButton>
    </section>
    <section v-if="hasAsked && !errorMessage" aria-label="Результаты поиска">
      <AskResults :matches="matches" :loading="loading" />
    </section>
    <PhotoSearch :take-photo="camera" :restored-photo="restoredPhoto?.photo" :restored-photo-index="restoredPhoto?.photoIndex" :restored-photo-count="restoredPhoto?.photoCount" :restored-question="restoredPhoto?.question" @restored="restoredPhoto = null" />
  </main>
</template>

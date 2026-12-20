<script setup lang="ts">
import type { AssistantEvent } from '@gde/contracts'
import { assistantDisplay, renderAssistantMarkdown } from '../utils/assistant-message.ts'
const props = defineProps<{ event: AssistantEvent; busy?: boolean; selecting?: boolean }>()
const emit = defineEmits<{ selectCandidate: [turnId: string, candidateId: string]; photoActionPrepared: [] }>()
const { $api } = useNuxtApp()
const part = computed(() => props.event.part)
const display = computed(() => part.value.type === 'assistant_reply' ? assistantDisplay(part.value.reply) : null)
const selectedCandidate = computed(() => {
  const current = part.value
  if (current.type !== 'photo_search') return null
  return current.candidates.find((candidate) => candidate.id === current.selectedId) ?? null
})
const photoUrls = shallowRef<(string | null)[]>([])
let photoLoadRevision = 0
watch(() => props.event.id, async () => {
  const revision = ++photoLoadRevision
  photoUrls.value.forEach((url) => { if (url) URL.revokeObjectURL(url) })
  photoUrls.value = []
  const currentPart = props.event.part
  if (currentPart.type !== 'photo_search' && currentPart.type !== 'photo_message') return
  const loaded = await Promise.all(currentPart.photoIds.map(async (photoId) => {
    try { return await $api.loadConversationPhoto(props.event.conversationId, photoId) } catch { return null }
  }))
  if (revision !== photoLoadRevision) return
  photoUrls.value = loaded.map((photo) => photo ? URL.createObjectURL(photo) : null)
}, { immediate: true })
onBeforeUnmount(() => {
  photoLoadRevision++
  photoUrls.value.forEach((url) => { if (url) URL.revokeObjectURL(url) })
})
const warning = computed(() => {
  if (part.value.type !== 'tool_result' || part.value.outcome.status !== 'ok') return ''
  const data = part.value.outcome.data
  return data && typeof data === 'object' && 'coverage' in data && data.coverage === 'lexical_only'
    ? 'Семантический поиск временно недоступен. Результат основан на совпадении слов.'
    : ''
})
</script>
<template>
  <article v-if="part.type === 'user_message'" class="assistant-message assistant-message--user"><p>{{ part.text }}</p></article>
  <article v-else-if="part.type === 'photo_message'" class="assistant-message assistant-message--user assistant-photo-search">
    <p v-if="part.text"><strong>Фото.</strong> {{ part.text }}</p>
    <p v-else><strong>Фото для поиска</strong></p>
    <div v-if="photoUrls.some(Boolean)" class="assistant-photo-search__photos">
      <template v-for="(url, index) in photoUrls" :key="part.photoIds[index]"><img v-if="url" :src="url" :alt="`Снимок ${index + 1} сообщения`"></template>
    </div>
  </article>
  <article v-else-if="part.type === 'assistant_reply'" class="assistant-message assistant-message--assistant">
    <div class="assistant-markdown" v-html="renderAssistantMarkdown(display!.text)" />
    <nav v-if="display!.sources.length" class="assistant-sources" aria-label="Источники ответа">
      <NuxtLink v-for="(source, index) in display!.sources" :key="source.toolCallId + '-' + source.entity + '-' + source.entityId + '-' + index" :to="'/places/' + source.placeId">
        {{ source.match === 'possible' ? 'Возможное совпадение · ' : '' }}{{ source.entity === 'item' ? 'Вещь' : 'Место' }} #{{ source.entityId }} · открыть
      </NuxtLink>
    </nav>
  </article>
  <article v-else-if="part.type === 'photo_search'" class="assistant-message assistant-message--user assistant-photo-search">
    <p v-if="part.question"><strong>Поиск по фото.</strong> {{ part.question }}</p>
    <p v-else><strong>Результат поиска по фото</strong></p>
    <p v-if="selectedCandidate">Выбрано: {{ selectedCandidate.name }}<span v-if="selectedCandidate.details"> · {{ selectedCandidate.details }}</span></p>
    <div v-if="part.photoIds.length && photoUrls.some(Boolean)" class="assistant-photo-search__photos">
      <template v-for="(url, index) in photoUrls" :key="part.photoIds[index]"><img v-if="url" :src="url" :alt="`Снимок ${index + 1} из поиска`"></template>
    </div>
    <p v-if="photoUrls.some((url) => url === null)" class="muted">Часть снимков сейчас недоступна.</p>
    <div v-if="part.state === 'choose' && part.candidates.length" class="assistant-photo-search__choices" aria-label="Выберите предмет для поиска">
      <button v-for="candidate in part.candidates" :key="candidate.id" class="assistant-button" type="button" :disabled="busy || selecting || !event.turnId || !part.searchId" @click="event.turnId && emit('selectCandidate', event.turnId, candidate.id)">
        {{ candidate.name }}<span v-if="candidate.details"> · {{ candidate.details }}</span>
      </button>
    </div>
    <p v-if="part.answer">{{ part.answer }}</p>
    <AskResults v-if="part.matches.length" :matches="part.matches" />
    <PhotoItemPreview v-if="part.state === 'results' && selectedCandidate && part.searchId" :search-id="part.searchId" :candidate="selectedCandidate" :photo-ids="part.photoIds" :matches="part.matches" :conversation-id="event.conversationId" @prepared="emit('photoActionPrepared')" />
    <p v-if="part.state === 'unreadable'">Предметы на снимке не удалось различить.</p>
    <p v-else-if="part.state === 'choose'">Для этого поиска ещё нужно выбрать предмет.</p>
    <p v-else-if="part.state === 'results' && !part.matches.length">В каталоге не нашлось похожих вещей.</p>
  </article>
  <article v-else-if="part.type === 'notice'" class="assistant-notice" role="status"><p>{{ part.text }}</p></article>
  <article v-else-if="part.type === 'tool_result' && part.outcome.status === 'error'" class="assistant-notice" role="alert"><p>{{ part.outcome.error.message }}</p></article>
  <article v-else-if="warning" class="assistant-warning" role="status"><p>{{ warning }}</p></article>
</template>

<style scoped>
.assistant-photo-search { display: grid; gap: 0.75rem; }
.assistant-photo-search__photos { display: flex; flex-wrap: wrap; gap: 0.5rem; }
.assistant-photo-search__photos img { width: 7rem; height: 7rem; border-radius: 0.75rem; object-fit: cover; }
.assistant-photo-search__choices { display: flex; flex-wrap: wrap; gap: 0.5rem; }
</style>

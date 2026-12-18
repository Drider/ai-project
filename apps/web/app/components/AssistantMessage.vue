<script setup lang="ts">
import type { AssistantEvent } from '@gde/contracts'
import { assistantDisplay, renderAssistantMarkdown } from '../utils/assistant-message.ts'
const props = defineProps<{ event: AssistantEvent }>()
const part = computed(() => props.event.part)
const display = computed(() => part.value.type === 'assistant_reply' ? assistantDisplay(part.value.reply) : null)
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
  <article v-else-if="part.type === 'assistant_reply'" class="assistant-message assistant-message--assistant">
    <div class="assistant-markdown" v-html="renderAssistantMarkdown(display!.text)" />
    <nav v-if="display!.sources.length" class="assistant-sources" aria-label="Источники ответа">
      <NuxtLink v-for="(source, index) in display!.sources" :key="source.toolCallId + '-' + source.entity + '-' + source.entityId + '-' + index" :to="'/places/' + source.placeId">
        {{ source.match === 'possible' ? 'Возможное совпадение · ' : '' }}{{ source.entity === 'item' ? 'Вещь' : 'Место' }} #{{ source.entityId }} · открыть
      </NuxtLink>
    </nav>
  </article>
  <article v-else-if="part.type === 'notice'" class="assistant-notice" role="status"><p>{{ part.text }}</p></article>
  <article v-else-if="part.type === 'tool_result' && part.outcome.status === 'error'" class="assistant-notice" role="alert"><p>{{ part.outcome.error.message }}</p></article>
  <article v-else-if="warning" class="assistant-warning" role="status"><p>{{ warning }}</p></article>
</template>

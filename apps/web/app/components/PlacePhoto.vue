<script setup lang="ts">
const props = defineProps<{ id: number; alt: string }>()
const { $api } = useNuxtApp()
const source = ref('')
const errorMessage = ref('')
let currentUrl = ''
let loadSequence = 0

function releaseUrl(): void {
  if (currentUrl) URL.revokeObjectURL(currentUrl)
  currentUrl = ''
  source.value = ''
}

async function load(): Promise<void> {
  const sequence = ++loadSequence
  releaseUrl()
  errorMessage.value = ''
  try {
    const blob = await $api.loadPhoto(props.id)
    if (sequence !== loadSequence) return
    currentUrl = URL.createObjectURL(blob)
    source.value = currentUrl
  } catch {
    if (sequence === loadSequence) errorMessage.value = 'Не удалось загрузить фото.'
  }
}

watch(() => props.id, () => void load(), { immediate: true })
onBeforeUnmount(releaseUrl)
</script>

<template>
  <figure class="photo-frame">
    <img v-if="source" :src="source" :alt="alt">
    <span v-else-if="errorMessage" role="img" :aria-label="errorMessage" class="photo-placeholder">Фото недоступно</span>
    <span v-else class="photo-placeholder" aria-hidden="true">Загрузка фото…</span>
  </figure>
</template>

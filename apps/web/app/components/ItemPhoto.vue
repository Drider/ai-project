<script setup lang="ts">
const props = withDefaults(defineProps<{ itemId: number; id: number; alt: string; previewable?: boolean }>(), {
  previewable: false,
})
const { $api } = useNuxtApp()
const source = ref('')
const errorMessage = ref('')
const dialog = ref<HTMLDialogElement | null>(null)
let currentUrl = ''
let loadSequence = 0

function release(): void {
  if (currentUrl) URL.revokeObjectURL(currentUrl)
  currentUrl = ''
  source.value = ''
}

async function load(): Promise<void> {
  const sequence = ++loadSequence
  release()
  errorMessage.value = ''
  try {
    const blob = await $api.loadItemPhoto(props.itemId, props.id)
    if (sequence !== loadSequence) return
    currentUrl = URL.createObjectURL(blob)
    source.value = currentUrl
  } catch {
    if (sequence === loadSequence) errorMessage.value = 'Не удалось загрузить фото вещи.'
  }
}

function closeOnBackdrop(event: MouseEvent): void {
  if (event.target === dialog.value) dialog.value?.close()
}

watch(() => [props.itemId, props.id], () => void load(), { immediate: true })
onBeforeUnmount(() => { loadSequence++; release() })
</script>

<template>
  <button
    v-if="previewable"
    type="button"
    class="item-photo-preview-trigger"
    :aria-label="`Открыть фото: ${alt}`"
    @click="dialog?.showModal()"
  >
    <figure class="photo-frame">
      <img v-if="source" :src="source" :alt="alt">
      <span v-else-if="errorMessage" role="img" :aria-label="errorMessage" class="photo-placeholder">Фото вещи недоступно</span>
      <span v-else class="photo-placeholder" aria-hidden="true">Загрузка фото…</span>
    </figure>
  </button>
  <figure v-else class="photo-frame">
    <img v-if="source" :src="source" :alt="alt">
    <span v-else-if="errorMessage" role="img" :aria-label="errorMessage" class="photo-placeholder">Фото вещи недоступно</span>
    <span v-else class="photo-placeholder" aria-hidden="true">Загрузка фото…</span>
  </figure>

  <dialog
    v-if="previewable"
    ref="dialog"
    class="item-photo-dialog"
    :aria-label="alt"
    @click="closeOnBackdrop"
  >
    <div class="item-photo-dialog__content">
      <button type="button" class="item-photo-dialog__close" aria-label="Закрыть фото" @click="dialog?.close()">×</button>
      <img v-if="source" :src="source" :alt="alt">
      <p v-else-if="errorMessage" role="status">{{ errorMessage }}</p>
      <p v-else role="status">Загрузка фото…</p>
    </div>
  </dialog>
</template>

<style scoped>
.item-photo-preview-trigger {
  display: block;
  width: 100%;
  padding: 0;
  border: 0;
  border-radius: .7rem;
  background: transparent;
  cursor: zoom-in;
}

.item-photo-preview-trigger:focus-visible,
.item-photo-dialog__close:focus-visible {
  outline: 3px solid var(--appearance-focus, #27845b);
  outline-offset: 3px;
}

.item-photo-dialog {
  position: fixed;
  inset: 0;
  margin: auto;
  width: min(94vw, 72rem);
  max-width: none;
  max-height: 92dvh;
  padding: 0;
  overflow: auto;
  border: 1px solid #cad6ce;
  border-radius: .9rem;
  color: var(--color-text, #17241f);
  background: var(--color-surface, #fff);
  font-family: inherit;
}

.item-photo-dialog::backdrop {
  background: rgb(13 23 18 / 82%);
}

.item-photo-dialog__content {
  position: relative;
  display: grid;
  min-height: 8rem;
  max-height: 92dvh;
  place-items: center;
  padding: 2.75rem 1rem 1rem;
}

.item-photo-dialog img {
  display: block;
  width: auto;
  height: auto;
  max-width: calc(94vw - 2rem);
  max-height: calc(92dvh - 4rem);
  object-fit: contain;
}

.item-photo-dialog__close {
  position: absolute;
  top: .45rem;
  right: .55rem;
  display: grid;
  width: 2.75rem;
  height: 2.75rem;
  place-items: center;
  border: 0;
  border-radius: 50%;
  color: var(--color-text, #17241f);
  background: var(--color-surface, #fff);
  font-size: 1.5rem;
  line-height: 1;
  cursor: pointer;
}

.item-photo-dialog__content p {
  margin: 0;
  padding: 2rem;
}
</style>

<script setup lang="ts">
import type { AssistantSessionState } from '@gde/api-client'
import type { AssistantEvent } from '@gde/contracts'
import type { AssistantActionView } from '@gde/contracts'
const props = defineProps<{ state: AssistantSessionState; takePhoto?: (target: { photoIndex: number; photoCount: number; question: string }) => Promise<Blob | null>; restoredPhoto?: Blob | null; restoredQuestion?: string | null }>()
const emit = defineEmits<{ send: [text: string]; sendPhotos: [text: string, photos: Blob[]]; selectPhotoCandidate: [turnId: string, candidateId: string]; photoConsumed: []; decide: [actionId: string, decision: 'confirm' | 'reject']; loadEarlier: []; retry: []; refresh: []; retryInterrupted: []; delete: [] }>()
const draft = ref('')
const fileInput = ref<HTMLInputElement | null>(null)
const cameraInput = ref<HTMLInputElement | null>(null)
const photos = shallowRef<Array<{ blob: Blob; url: string }>>([])
const photoError = ref('')
const cameraBusy = ref(false)
const busy = computed(() => props.state.activeTurn?.status === 'queued' || props.state.activeTurn?.status === 'running')
const interrupted = computed(() => {
  const notice = [...props.state.events].reverse().find((event) => event.part.type === 'notice' && event.part.code === 'turn_interrupted')
  const lastUser = [...props.state.events].reverse().find((event) => event.part.type === 'user_message' || event.part.type === 'photo_message')
  return !!notice?.turnId && lastUser?.turnId === notice.turnId
})
const actionEvents = computed(() => {
  const latest = new Map<string, { event: AssistantEvent; action: AssistantActionView }>()
  for (const event of props.state.events) if (event.part.type === 'action' && event.part.state) latest.set(event.part.actionId, { event, action: event.part.state })
  return latest
})
const renderedActionIds = computed(() => new Set([...actionEvents.value.keys(), ...(props.state.pendingAction ? [props.state.pendingAction.id] : [])]))
function send(): void {
  if ((!draft.value.trim() && !photos.value.length) || busy.value || props.state.pendingAction) return
  if (photos.value.length) emit('sendPhotos', draft.value, photos.value.map(({ blob }) => blob))
  else emit('send', draft.value)
}
function forwardDecision(actionId: string, decision: 'confirm' | 'reject'): void { emit('decide', actionId, decision) }
function addPhotos(files: FileList | Blob[]): void {
  photoError.value = ''
  const incoming = [...files]
  if (photos.value.length + incoming.length > 3) { photoError.value = 'Можно отправить не более трёх снимков.'; return }
  if (incoming.some((file) => file.size > 10 * 1024 * 1024)) { photoError.value = 'Размер одного снимка не должен превышать 10 МиБ.'; return }
  photos.value = [...photos.value, ...incoming.map((blob) => ({ blob, url: createPreviewUrl(blob) }))]
}
function createPreviewUrl(blob: Blob): string {
  try { return URL.createObjectURL(blob) } catch { return '' }
}
function removePhoto(index: number): void {
  const removed = photos.value[index]
  if (removed) URL.revokeObjectURL(removed.url)
  photos.value = photos.value.filter((_, position) => position !== index)
  photoError.value = ''
}
async function takeCameraPhoto(): Promise<void> {
  if (photos.value.length >= 3 || busy.value || props.state.sending || props.state.pendingAction) return
  if (props.takePhoto) {
    cameraBusy.value = true
    photoError.value = ''
    try {
      const count = photos.value.length + 1
      const photo = await props.takePhoto({ photoIndex: count - 1, photoCount: count, question: draft.value.trim() })
      if (photo) addPhotos([photo])
    } catch { photoError.value = 'Не удалось открыть камеру. Проверьте разрешение или выберите файл.' }
    finally { cameraBusy.value = false }
    return
  }
  openCamera()
}
function openGallery(): void {
  const picker = fileInput.value
  if (!picker || busy.value || props.state.pendingAction || props.state.sending) return
  picker.multiple = true
  picker.value = ''
  picker.click()
}
function openCamera(): void {
  const picker = cameraInput.value
  if (!picker || busy.value || props.state.pendingAction || props.state.sending) return
  picker.value = ''
  picker.click()
}
function onFiles(event: Event): void {
  const input = event.target as HTMLInputElement
  const files = input.files
  input.value = ''
  if (files) addPhotos(files)
}
watch(() => props.state.sending, (sending, wasSending) => {
  if (wasSending && !sending && !props.state.error) {
    draft.value = ''
    photos.value.forEach(({ url }) => URL.revokeObjectURL(url))
    photos.value = []
    photoError.value = ''
  }
})
watch(() => props.state.acceptedPhotoMessageId, (requestId) => {
  if (!requestId) return
  draft.value = ''
  photos.value.forEach(({ url }) => { if (url) URL.revokeObjectURL(url) })
  photos.value = []
  photoError.value = ''
})
watch(() => props.restoredPhoto, (photo) => {
  if (!photo) return
  addPhotos([photo])
  emit('photoConsumed')
}, { immediate: true })
watch(() => props.restoredQuestion, (question) => { if (question) draft.value = question }, { immediate: true })
onBeforeUnmount(() => photos.value.forEach(({ url }) => URL.revokeObjectURL(url)))
</script>

<template>
  <main class="assistant-page">
    <header class="assistant-page__header">
      <div><p class="eyebrow">AI-помощник</p><h1>{{ state.conversation?.title ?? 'Диалог' }}</h1><p class="muted">Помощник ищет по вашему инвентарю. Изменения требуют подтверждения.</p></div>
      <div class="flex flex-wrap gap-2">
        <NuxtLink class="assistant-back" to="/assistant">Все диалоги</NuxtLink>
        <button class="assistant-button" type="button" :disabled="busy || !!state.pendingAction" @click="emit('delete')">Удалить диалог</button>
      </div>
    </header>
    <div v-if="state.error" class="assistant-error" role="alert"><p>{{ state.error }}</p><button class="assistant-button" type="button" @click="interrupted ? emit('retryInterrupted') : emit('retry')">{{ interrupted ? 'Повторить отправку' : 'Повторить' }}</button></div>
    <p v-if="busy" class="assistant-working" role="status">Помощник обрабатывает запрос…</p>
    <p v-if="interrupted" class="assistant-error" role="alert">Предыдущий ход прервался при перезапуске.<button class="assistant-button" type="button" @click="emit('retryInterrupted')">Продолжить запрос</button></p>
    <section class="assistant-thread" aria-label="История диалога" aria-live="polite">
      <button v-if="state.earlierCursor" class="assistant-button assistant-thread__earlier" type="button" :disabled="state.loadingEarlier" @click="emit('loadEarlier')">{{ state.loadingEarlier ? 'Загружаю…' : 'Показать более ранние сообщения' }}</button>
      <div v-if="state.loading && !state.events.length" class="empty-state" role="status">Загружаю диалог…</div>
      <template v-for="event in state.events" :key="event.id">
        <AssistantMessage :event="event" :busy="busy" :selecting="state.selectingPhotoTurnId === event.turnId" @select-candidate="(turnId, candidateId) => emit('selectPhotoCandidate', turnId, candidateId)" @photo-action-prepared="emit('refresh')" />
        <AssistantActionCard v-if="event.part.type === 'action' && actionEvents.get(event.part.actionId)?.event.id === event.id" :action="actionEvents.get(event.part.actionId)!.action" :busy="state.decidingActionId === event.part.actionId" @decide="forwardDecision" @prepared="emit('refresh')" />
      </template>
      <AssistantActionCard v-if="state.pendingAction && !renderedActionIds.has(state.pendingAction.id)" :action="state.pendingAction" :busy="state.decidingActionId === state.pendingAction.id" @decide="forwardDecision" @prepared="emit('refresh')" />
      <div v-if="!state.events.length && !state.loading" class="assistant-empty">Спросите, где лежит вещь, или попросите изменить инвентарь.</div>
    </section>
    <form class="assistant-composer" @submit.prevent="send">
      <label for="assistant-message">Сообщение помощнику</label>
      <textarea id="assistant-message" v-model="draft" rows="3" maxlength="2000" placeholder="Например: найди шестерню 18T и покажи содержимое коробки" :disabled="busy || !!state.pendingAction || state.sending" />
      <div v-if="photos.length" class="assistant-composer__photos">
        <div v-for="(photo, index) in photos" :key="photo.url"><img :src="photo.url" :alt="`Снимок ${index + 1}`"><button type="button" class="assistant-button" :disabled="state.sending" :aria-label="`Удалить снимок ${index + 1}`" @click="removePhoto(index)">Убрать</button></div>
      </div>
      <p v-if="photoError" class="assistant-error" role="alert">{{ photoError }}</p>
      <input ref="fileInput" class="assistant-photo-input" type="file" accept="image/jpeg,image/png,image/webp" multiple @change="onFiles">
      <input ref="cameraInput" class="assistant-photo-input" type="file" accept="image/jpeg,image/png,image/webp" capture="environment" @change="onFiles">
      <div class="assistant-composer__footer">
        <span class="muted">{{ state.pendingAction ? 'Сначала решите, применять ли изменение.' : busy ? 'Дождитесь ответа на текущий запрос.' : photos.length ? `${photos.length} из 3 снимков` : 'Можно добавить до трёх снимков.' }}</span>
        <div class="assistant-composer__buttons"><button class="assistant-button" type="button" :disabled="photos.length >= 3 || busy || !!state.pendingAction || state.sending" @click="openGallery">Выбрать фото</button><button class="assistant-button" type="button" :disabled="photos.length >= 3 || busy || !!state.pendingAction || state.sending || cameraBusy" @click="takeCameraPhoto">{{ cameraBusy ? 'Открываю…' : 'Камера' }}</button><button class="assistant-button assistant-button--primary" type="submit" :disabled="(!draft.trim() && !photos.length) || busy || !!state.pendingAction || state.sending">{{ state.sending ? 'Отправляю…' : 'Отправить' }}</button></div>
      </div>
    </form>
  </main>
</template>

<style scoped>
.assistant-photo-input { display: none; }
.assistant-composer__photos, .assistant-composer__buttons { display: flex; flex-wrap: wrap; align-items: center; gap: 0.5rem; }
.assistant-composer__photos img { width: 4.5rem; height: 4.5rem; border-radius: 0.7rem; object-fit: cover; }
.assistant-composer__photos > div { display: grid; justify-items: center; gap: 0.3rem; }
</style>

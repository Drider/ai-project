<script setup lang="ts">
import { ApiRequestError } from '@gde/api-client'
import type { PhotoSearchView } from '@gde/contracts'

const props = defineProps<{ takePhoto?: (photoIndex?: number) => Promise<Blob | null>; restoredPhoto?: Blob | null }>()
const emit = defineEmits<{ restored: [] }>()
const { $api } = useNuxtApp()
const headingId = useId()
const cameraInput = ref<HTMLInputElement | null>(null)
const fileInput = ref<HTMLInputElement | null>(null)
const photo = shallowRef<Blob | null>(null)
type PhotoFrame = { blob: Blob | null; url: string; pending: boolean }
const frames = shallowRef<PhotoFrame[]>([])
const pendingPhotos = computed(() => frames.value.filter(({ pending, blob }) => pending && blob).map(({ blob }) => blob!))
const question = ref('')
const preview = ref('')
const photoPreviews = computed(() => frames.value.map(({ url }) => url))
const result = ref<PhotoSearchView | null>(null)
const assistantAvailable = ref(false)
const candidateId = ref('')
const query = ref('')
const status = ref('')
const cameraBusy = ref(false)
const busy = computed(() => cameraBusy.value || !!status.value)
const errorMessage = ref('')
const restoreId = ref<string | null>(null)
const storageKey = 'gde-photo-search-id'
let requestId = ''
let replacePhotoIndex: number | undefined
let revision = 0
let disposed = false
let expiryTimer: ReturnType<typeof setTimeout> | undefined
const candidate = computed(() => result.value?.candidates.find((entry) => entry.id === candidateId.value))
const showMatches = computed(() => result.value?.state === 'results'
  && candidateId.value === result.value.selectedId && query.value.trim() === result.value.query && !busy.value)
const showAnswer = computed(() => !!result.value?.answer && showMatches.value)

function previewPhoto(blob?: Blob) {
  frames.value.forEach(({ url }) => URL.revokeObjectURL(url))
  frames.value = blob ? [{ blob, url: URL.createObjectURL(blob), pending: true }] : []
  preview.value = frames.value.at(-1)?.url ?? ''
}

function reset() {
  revision++
  clearTimeout(expiryTimer)
  sessionStorage.removeItem(storageKey)
  restoreId.value = null
  status.value = ''
  errorMessage.value = ''
  requestId = ''
  photo.value = null
  question.value = ''
  result.value = null
  previewPhoto()
}

function expire() {
  reset()
  errorMessage.value = 'Срок поиска истёк. Загрузите снимок ещё раз.'
}

function usePhoto(blob: Blob, replaceIndex?: number) {
  if (blob.size > 10 * 1024 * 1024) {
    errorMessage.value = 'Выберите снимок размером до 10 МиБ.'
    return
  }
  if (replaceIndex !== undefined && replaceIndex >= 3) {
    errorMessage.value = 'Можно добавить не более трёх снимков.'
    return
  }
  if (replaceIndex === undefined && pendingPhotos.value.length >= 3) {
    errorMessage.value = 'Можно добавить не более трёх снимков.'
    return
  }
  if (requestId && !result.value) requestId = ''
  if (!pendingPhotos.value.length) reset()
  if (replaceIndex !== undefined && replaceIndex < pendingPhotos.value.length) {
    const oldFrame = frames.value[replaceIndex]!
    URL.revokeObjectURL(oldFrame.url)
    frames.value = frames.value.map((current, index) => index === replaceIndex ? { blob, url: URL.createObjectURL(blob), pending: true } : current)
    photo.value = blob
    preview.value = frames.value.at(-1)?.url ?? ''
    return
  }
  const frame = { blob, url: URL.createObjectURL(blob), pending: true }
  frames.value = [...frames.value, frame]
  photo.value = blob
  preview.value = frame.url
}

function removePhoto(index: number) {
  if (requestId && !result.value) requestId = ''
  const removed = frames.value[index]
  if (removed) URL.revokeObjectURL(removed.url)
  frames.value = frames.value.filter((_, position) => position !== index)
  photo.value = pendingPhotos.value.at(-1) ?? null
  preview.value = frames.value.at(-1)?.url ?? ''
}

watch(question, (next, previous) => { if (requestId && !result.value && next.trim() !== previous.trim()) requestId = '' })

function useFile(event: Event) {
  const input = event.target as HTMLInputElement
  const files = [...(input.files ?? [])]
  input.value = ''
  if (input === cameraInput.value && files[0]) { usePhoto(files[0], replacePhotoIndex); replacePhotoIndex = undefined; return }
  for (const file of files) usePhoto(file)
}

function editCandidate() {
  query.value = candidate.value ? [candidate.value.name, candidate.value.details].filter(Boolean).join(' ') : ''
}

function showResult(view: PhotoSearchView) {
  const remaining = Date.parse(view.expiresAt) - Date.now()
  if (remaining <= 0) return expire()
  result.value = view
  photo.value = null
  frames.value = frames.value.map(({ url }) => ({ blob: null, url, pending: false }))
  candidateId.value = view.selectedId ?? ''
  query.value = view.query ?? ''
  restoreId.value = null
  sessionStorage.setItem(storageKey, view.id)
  clearTimeout(expiryTimer)
  expiryTimer = setTimeout(expire, remaining)
}

async function perform(message: string, action: (current: () => boolean) => Promise<void>, fallback: string) {
  if (busy.value) return
  const started = ++revision
  const current = () => revision === started
  status.value = message
  errorMessage.value = ''
  try { await action(current) } catch (error) {
    if (!current()) return
    if (error instanceof ApiRequestError && (error.code === 'photo_search_expired' || (restoreId.value && error.code === 'not_found'))) return expire()
    errorMessage.value = error instanceof ApiRequestError ? error.message : fallback
  } finally {
    if (current()) status.value = ''
  }
}

async function openCamera(photoIndex?: number) {
  if (busy.value) return
  const takePhoto = props.takePhoto
  if (!takePhoto) {
    replacePhotoIndex = photoIndex
    cameraInput.value?.click()
    return
  }
  cameraBusy.value = true
  errorMessage.value = ''
  try {
    const blob = await takePhoto(photoIndex)
    if (!disposed && blob) usePhoto(blob, photoIndex)
  } catch {
    if (!disposed) errorMessage.value = 'Не удалось открыть камеру. Проверьте разрешение или выберите файл.'
  } finally {
    cameraBusy.value = false
  }
}

function start() {
  const blob = photo.value
  if (!blob) return
  requestId ||= crypto.randomUUID()
  void perform('Распознаю и ищу…', async (current) => {
    const view = await $api.startPhotoSearch(requestId, pendingPhotos.value, question.value)
    if (current()) showResult(view)
  }, 'Не удалось выполнить поиск по фото. Попробуйте ещё раз.')
}

function searchSelected() {
  const id = result.value?.id
  if (!id || !candidateId.value || !query.value.trim()) return
  void perform(result.value?.answerNeedsRefresh ? 'Повторяю ответ…' : 'Ищу в каталоге…', async (current) => {
    const view = await $api.selectPhotoCandidate(id, { candidateId: candidateId.value, query: query.value.trim() })
    if (current()) showResult(view)
  }, 'Не удалось выполнить поиск. Попробуйте ещё раз.')
}

function restore() {
  const id = restoreId.value
  if (!id) return
  void perform('Восстанавливаю поиск…', async (current) => {
    const view = await $api.getPhotoSearch(id)
    if (!current()) return
    const blobs = await Promise.all(view.photoIds.map((photoId) => $api.loadPhotoSearchPhoto(view.id, photoId)))
    if (!current()) return
    frames.value.forEach(({ url }) => URL.revokeObjectURL(url))
    frames.value = blobs.map((blob) => ({ blob: null, url: URL.createObjectURL(blob), pending: false }))
    preview.value = frames.value.at(-1)?.url ?? ''
    showResult(view)
  }, 'Не удалось восстановить поиск. Попробуйте ещё раз.')
}

function continueInChat() {
  const searchId = result.value?.id
  if (!searchId || !assistantAvailable.value) return
  void perform('Переношу поиск в диалог…', async (current) => {
    const { conversationId } = await $api.continuePhotoSearch(searchId)
    if (current()) await navigateTo(`/assistant/${conversationId}`)
  }, 'Не удалось продолжить поиск в чате. Попробуйте ещё раз.')
}

watch(() => props.restoredPhoto, (blob) => {
  if (!blob) return
  usePhoto(blob)
  emit('restored')
}, { immediate: true })

onMounted(() => {
  void $api.getAssistantStatus().then(({ enabled }) => { assistantAvailable.value = enabled }).catch(() => { assistantAvailable.value = false })
  if (photo.value) return
  restoreId.value = sessionStorage.getItem(storageKey)
  restore()
})
onBeforeUnmount(() => {
  disposed = true
  revision++
  clearTimeout(expiryTimer)
  previewPhoto()
})
</script>

<template>
  <section class="photo-search stack" :aria-labelledby="headingId">
    <h2 :id="headingId" class="section-heading">Поиск по фото</h2>
    <div v-if="!result" class="flex flex-wrap gap-2">
      <UButton type="button" variant="outline" :disabled="busy" @click="openCamera()">Снять</UButton>
      <UButton type="button" variant="outline" :disabled="busy" @click="fileInput?.click()">Выбрать файл</UButton>
    </div>
    <input ref="cameraInput" type="file" accept="image/*" capture="environment" hidden @change="useFile">
    <input ref="fileInput" type="file" accept="image/jpeg,image/png,image/webp" multiple hidden @change="useFile">

    <div v-if="preview" class="flex items-start gap-3">
      <div class="flex flex-wrap gap-2">
        <div v-for="(url, index) in photoPreviews" :key="url" class="grid gap-1">
          <img :src="url" :alt="`Снимок ${index + 1} для поиска`" class="size-28 rounded-lg object-cover">
          <UButton v-if="!result" type="button" variant="outline" size="xs" :disabled="busy" @click="openCamera(index)">Переснять {{ index + 1 }}</UButton>
          <UButton v-if="!result" type="button" variant="ghost" size="xs" :disabled="busy" @click="removePhoto(index)">Убрать {{ index + 1 }}</UButton>
        </div>
      </div>
      <UButton v-if="!result" type="button" variant="ghost" :disabled="busy" @click="reset">Убрать снимок</UButton>
    </div>
    <p v-if="pendingPhotos.length" class="text-sm text-muted">{{ pendingPhotos.length }} из 3 снимков</p>
    <label v-if="pendingPhotos.length" class="grid gap-1 text-sm font-medium">
      Вопрос (необязательно)
      <input v-model="question" type="text" maxlength="500" class="rounded-lg border border-default bg-default p-2">
    </label>
    <form v-if="photo" @submit.prevent="start">
      <UButton type="submit" :disabled="busy">{{ errorMessage ? 'Повторить поиск' : 'Найти' }}</UButton>
    </form>
    <p v-if="busy" role="status" class="text-sm text-muted">{{ cameraBusy ? 'Открываю камеру…' : status }}</p>
    <p v-if="errorMessage" role="alert" class="text-sm text-error">{{ errorMessage }}</p>
    <UButton v-if="restoreId && errorMessage" type="button" variant="outline" @click="restore">Восстановить поиск</UButton>
    <p v-if="result?.state === 'unreadable'" role="status">Предметы на фото не различимы. Попробуйте переснять или воспользуйтесь текстовым поиском.</p>
    <div v-if="result" class="flex flex-wrap gap-2">
      <UButton v-if="assistantAvailable" type="button" variant="outline" :disabled="busy" @click="continueInChat">Продолжить в чате</UButton>
      <UButton type="button" variant="outline" @click="reset">Новый поиск</UButton>
    </div>

    <template v-if="result?.candidates.length">
      <div v-if="candidate">
        <p><strong>{{ candidate.name }}</strong></p>
        <p v-if="candidate.details" class="text-sm text-muted">{{ candidate.details }}</p>
      </div>
      <form class="grid gap-3" @submit.prevent="searchSelected">
        <label class="grid gap-1 text-sm font-medium">
          Предмет на фото
          <select v-model="candidateId" class="rounded-lg border border-default bg-default p-2" :disabled="busy" required @change="editCandidate">
            <option value="" disabled>Выберите предмет</option>
            <option v-for="candidate in result.candidates" :key="candidate.id" :value="candidate.id">
              {{ candidate.name }}{{ candidate.details ? ` · ${candidate.details}` : '' }}
            </option>
          </select>
        </label>
        <label v-if="candidateId" class="grid gap-1 text-sm font-medium">
          Поисковая фраза
          <input v-model="query" type="text" class="rounded-lg border border-default bg-default p-2" maxlength="500" :disabled="busy" required>
        </label>
        <UButton type="submit" class="justify-self-start" :disabled="busy || !candidateId || !query.trim()">Найти предмет</UButton>
      </form>
    </template>
    <p v-if="result?.answerNeedsRefresh" role="alert" class="text-sm text-error">Ответ требует обновления. Карточки поиска сохранены.</p>
    <UButton v-if="result?.answerNeedsRefresh && showMatches" type="button" variant="outline" class="justify-self-start" @click="searchSelected">Повторить ответ</UButton>
    <p v-if="showAnswer" class="text-sm">{{ result?.answer }}</p>
    <div v-if="result && showMatches" class="grid gap-2" aria-label="Результаты поиска по фото">
      <h3 v-if="result.matches.length" class="font-semibold">Похожие вещи в каталоге</h3>
      <AskResults :matches="result.matches" />
      <PhotoItemPreview v-if="candidate && result.selectedId" :search-id="result.id" :candidate="candidate" :photo-ids="result.photoIds" :matches="result.matches" @updated="searchSelected" />
    </div>
  </section>
</template>

<style scoped>
.photo-search {
  display: grid;
  gap: 0.875rem;
  padding: 1.25rem;
  border: 1px solid var(--ui-border);
  border-radius: 1.5rem;
  background: var(--ui-bg);
}
</style>

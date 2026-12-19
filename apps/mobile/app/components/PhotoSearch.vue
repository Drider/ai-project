<script setup lang="ts">
import { ApiRequestError } from '@gde/api-client'
import type { PhotoSearchView } from '@gde/contracts'

const props = defineProps<{ takePhoto?: () => Promise<Blob | null>; restoredPhoto?: Blob | null }>()
const emit = defineEmits<{ restored: [] }>()
const { $api } = useNuxtApp()
const headingId = useId()
const cameraInput = ref<HTMLInputElement | null>(null)
const fileInput = ref<HTMLInputElement | null>(null)
const photo = shallowRef<Blob | null>(null)
const preview = ref('')
const result = ref<PhotoSearchView | null>(null)
const candidateId = ref('')
const query = ref('')
const status = ref('')
const cameraBusy = ref(false)
const busy = computed(() => cameraBusy.value || !!status.value)
const errorMessage = ref('')
const restoreId = ref<string | null>(null)
const storageKey = 'gde-photo-search-id'
let requestId = ''
let revision = 0
let disposed = false
let expiryTimer: ReturnType<typeof setTimeout> | undefined
const candidate = computed(() => result.value?.candidates.find((entry) => entry.id === candidateId.value))
const showMatches = computed(() => result.value?.state === 'results'
  && candidateId.value === result.value.selectedId && query.value.trim() === result.value.query && !busy.value)

function previewPhoto(blob?: Blob) {
  if (preview.value) URL.revokeObjectURL(preview.value)
  preview.value = blob ? URL.createObjectURL(blob) : ''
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
  result.value = null
  previewPhoto()
}

function expire() {
  reset()
  errorMessage.value = 'Срок поиска истёк. Загрузите снимок ещё раз.'
}

function usePhoto(blob: Blob) {
  reset()
  if (blob.size > 10 * 1024 * 1024) {
    errorMessage.value = 'Выберите снимок размером до 10 МиБ.'
    return
  }
  photo.value = blob
  previewPhoto(blob)
}

function useFile(event: Event) {
  const input = event.target as HTMLInputElement
  const file = input.files?.[0]
  input.value = ''
  if (file) usePhoto(file)
}

function editCandidate() {
  query.value = candidate.value ? [candidate.value.name, candidate.value.details].filter(Boolean).join(' ') : ''
}

function showResult(view: PhotoSearchView) {
  const remaining = Date.parse(view.expiresAt) - Date.now()
  if (remaining <= 0) return expire()
  result.value = view
  photo.value = null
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

async function openCamera() {
  if (busy.value) return
  const takePhoto = props.takePhoto
  if (!takePhoto) {
    cameraInput.value?.click()
    return
  }
  cameraBusy.value = true
  errorMessage.value = ''
  try {
    const blob = await takePhoto()
    if (!disposed && blob) usePhoto(blob)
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
    const view = await $api.startPhotoSearch(requestId, blob)
    if (current()) showResult(view)
  }, 'Не удалось выполнить поиск по фото. Попробуйте ещё раз.')
}

function searchSelected() {
  const id = result.value?.id
  if (!id || !candidateId.value || !query.value.trim()) return
  void perform('Ищу в каталоге…', async (current) => {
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
    const photoId = view.photoIds[0]
    const blob = photoId ? await $api.loadPhotoSearchPhoto(view.id, photoId) : undefined
    if (!current()) return
    previewPhoto(blob)
    showResult(view)
  }, 'Не удалось восстановить поиск. Попробуйте ещё раз.')
}

watch(() => props.restoredPhoto, (blob) => {
  if (!blob) return
  usePhoto(blob)
  emit('restored')
}, { immediate: true })

onMounted(() => {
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
    <div class="flex flex-wrap gap-2">
      <UButton type="button" variant="outline" :disabled="busy" @click="openCamera">Снять</UButton>
      <UButton type="button" variant="outline" :disabled="busy" @click="fileInput?.click()">Выбрать файл</UButton>
    </div>
    <input ref="cameraInput" type="file" accept="image/*" capture="environment" hidden @change="useFile">
    <input ref="fileInput" type="file" accept="image/jpeg,image/png,image/webp" hidden @change="useFile">

    <div v-if="preview" class="flex items-start gap-3">
      <img :src="preview" alt="Снимок для поиска" class="size-28 rounded-lg object-cover">
      <UButton type="button" variant="ghost" :disabled="busy" @click="reset">Убрать снимок</UButton>
    </div>
    <form v-if="photo" @submit.prevent="start">
      <UButton type="submit" :disabled="busy">{{ errorMessage ? 'Повторить поиск' : 'Найти' }}</UButton>
    </form>
    <p v-if="busy" role="status" class="text-sm text-muted">{{ cameraBusy ? 'Открываю камеру…' : status }}</p>
    <p v-if="errorMessage" role="alert" class="text-sm text-error">{{ errorMessage }}</p>
    <UButton v-if="restoreId && errorMessage" type="button" variant="outline" @click="restore">Восстановить поиск</UButton>
    <p v-if="result?.state === 'unreadable'" role="status">Предметы на фото не различимы. Попробуйте переснять или воспользуйтесь текстовым поиском.</p>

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
    <div v-if="result && showMatches" class="grid gap-2" aria-label="Результаты поиска по фото">
      <h3 v-if="result.matches.length" class="font-semibold">Похожие вещи в каталоге</h3>
      <AskResults :matches="result.matches" />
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

<script setup lang="ts">
import type { PhotoCandidate, PhotoItemActionView, PlaceSummary } from '@gde/contracts'
import { ApiRequestError } from '@gde/api-client'

const props = defineProps<{
  searchId?: string
  candidate?: PhotoCandidate
  photoIds?: string[]
  conversationId?: string
  action?: PhotoItemActionView
  busy?: boolean
}>()
const emit = defineEmits<{
  decide: [actionId: string, decision: 'confirm' | 'reject']
  prepared: []
}>()
const { $api } = useNuxtApp()
const places = ref<PlaceSummary[]>([])
const placeId = ref<number | ''>('')
const name = ref('')
const details = ref('')
const sourcePhotoIds = ref<string[]>(props.photoIds ?? [])
const selectedPhotoIds = ref<string[]>([])
const localAction = shallowRef<PhotoItemActionView | null>(null)
const editingAction = ref(false)
const draftCandidate = shallowRef<PhotoCandidate | null>(null)
const loading = ref(false)
const saving = ref(false)
const errorMessage = ref('')
const photoUrls = shallowRef<string[]>([])
const draftSearchId = ref<string | undefined>(props.searchId)
let requestId = ''
let requestFingerprint = ''
let sequence = 0
const sourceSearchId = computed(() => props.searchId ?? draftSearchId.value ?? (typeof action.value?.preview.searchId === 'string' ? action.value.preview.searchId : undefined))
const sourceConversationId = computed(() => props.conversationId ?? props.action?.conversationId)
const action = computed(() => {
  if (editingAction.value) return null
  if (sourceConversationId.value) return props.action ?? null
  return localAction.value ?? props.action ?? null
})
const candidate = computed(() => {
  if (draftCandidate.value) return draftCandidate.value
  if (props.candidate) return props.candidate
  const preview = action.value?.preview.candidate as Record<string, unknown> | undefined
  return preview && typeof preview.id === 'string'
    ? { id: preview.id, name: String(preview.name ?? ''), details: typeof preview.details === 'string' ? preview.details : null, photoIndexes: Array.isArray(preview.photoIndexes) ? preview.photoIndexes.filter((index): index is number => typeof index === 'number') : [] }
    : null
})
const eligiblePhotoIds = computed(() => {
  const indexes = candidate.value?.photoIndexes ?? []
  return indexes.map((index) => sourcePhotoIds.value[index]).filter((id): id is string => !!id)
})
const actionPreview = computed(() => action.value?.preview ?? null)
const actionPlace = computed(() => actionPreview.value?.place as Record<string, unknown> | undefined)
const actionCandidate = computed(() => actionPreview.value?.candidate as Record<string, unknown> | undefined)
const actionPhotoIds = computed(() => Array.isArray(actionPreview.value?.photoIds) ? actionPreview.value.photoIds.filter((id): id is string => typeof id === 'string') : [])
const statusText = computed(() => action.value?.status === 'pending' ? 'Проверьте новую запись' : action.value?.status === 'committed' ? 'Вещь сохранена' : action.value?.status === 'rejected' ? 'Добавление отменено' : action.value?.status === 'expired' ? 'Срок подтверждения истёк' : action.value?.status === 'conflict' ? 'Коробка изменилась' : 'Не удалось сохранить вещь')

function releasePhotos() {
  photoUrls.value.forEach((url) => URL.revokeObjectURL(url))
  photoUrls.value = []
}

async function loadSourcePhotos(ids: string[]) {
  const current = ++sequence
  releasePhotos()
  const searchId = sourceSearchId.value
  if (!searchId || !ids.length) return
  const loaded = await Promise.all(ids.map(async (id) => {
    try { return await $api.loadPhotoSearchPhoto(searchId, id) } catch { return null }
  }))
  if (current !== sequence) return
  photoUrls.value = loaded.map((blob) => blob ? URL.createObjectURL(blob) : '')
}

async function loadActionPhotos(currentAction: PhotoItemActionView) {
  const current = ++sequence
  releasePhotos()
  const receipt = currentAction.receipt
  const itemId = typeof receipt?.itemId === 'number' ? receipt.itemId : null
  const savedIds = Array.isArray(receipt?.photoIds) ? receipt.photoIds.filter((id): id is number => typeof id === 'number') : []
  if (currentAction.status === 'committed' && itemId) {
    const loaded = await Promise.all(savedIds.map(async (id) => {
      try { return await $api.loadItemPhoto(itemId, id) } catch { return null }
    }))
    if (current !== sequence) return
    photoUrls.value = loaded.map((blob) => blob ? URL.createObjectURL(blob) : '')
    return
  }
  const searchId = typeof currentAction.preview.searchId === 'string' ? currentAction.preview.searchId : props.searchId
  if (!searchId) return
  const loaded = await Promise.all(actionPhotoIds.value.map(async (id) => {
    try { return await $api.loadPhotoSearchPhoto(searchId, id) } catch { return null }
  }))
  if (current !== sequence) return
  photoUrls.value = loaded.map((blob) => blob ? URL.createObjectURL(blob) : '')
}

watch(() => props.action, (next) => {
  if (next) {
    editingAction.value = false
    draftCandidate.value = null
    localAction.value = null
    void loadActionPhotos(next)
  }
}, { immediate: true })

async function prepare() {
  const searchId = sourceSearchId.value
  if (!searchId || !candidate.value || placeId.value === '' || saving.value || action.value) return
  const input = {
    candidateId: candidate.value.id,
    placeId: placeId.value,
    name: name.value.trim(),
    details: details.value.trim() || null,
    photoIds: [...selectedPhotoIds.value],
  }
  if (!input.name) { errorMessage.value = 'Введите название вещи.'; return }
  const fingerprint = JSON.stringify(input)
  if (fingerprint !== requestFingerprint) {
    requestFingerprint = fingerprint
    requestId = crypto.randomUUID()
  }
  saving.value = true
  errorMessage.value = ''
  try {
    const prepared = await $api.preparePhotoItemAction(searchId, { ...input, clientRequestId: requestId }, sourceConversationId.value)
    localAction.value = prepared
    editingAction.value = false
    await loadActionPhotos(prepared)
    if (props.conversationId) emit('prepared')
  } catch (error) {
    errorMessage.value = error instanceof ApiRequestError ? error.message : 'Не удалось подготовить запись. Попробуйте ещё раз.'
  } finally { saving.value = false }
}

function decide(decision: 'confirm' | 'reject') {
  if (!action.value || props.busy || saving.value) return
  if (props.action) {
    emit('decide', action.value.id, decision)
    return
  }
  const id = action.value.id
  saving.value = true
  errorMessage.value = ''
  void $api.decidePhotoItemAction(id, decision, action.value.conversationId).then((next) => {
    localAction.value = next
    void loadActionPhotos(next)
  }).catch((error) => {
    errorMessage.value = error instanceof ApiRequestError ? error.message : 'Не удалось сохранить решение. Попробуйте ещё раз.'
  }).finally(() => { saving.value = false })
}

function retryDraft() {
  const current = action.value
  if (!current || !['rejected', 'conflict', 'failed'].includes(current.status)) return
  const preview = current.preview
  const previewCandidate = preview.candidate as Record<string, unknown> | undefined
  const previewPlace = preview.place as Record<string, unknown> | undefined
  const searchId = typeof preview.searchId === 'string' ? preview.searchId : sourceSearchId.value
  draftSearchId.value = searchId
  const previousPhotos = actionPhotoIds.value
  draftCandidate.value = previewCandidate && typeof previewCandidate.id === 'string' ? {
    id: previewCandidate.id,
    name: String(previewCandidate.name ?? ''),
    details: typeof previewCandidate.details === 'string' ? previewCandidate.details : null,
    photoIndexes: Array.isArray(previewCandidate.photoIndexes) ? previewCandidate.photoIndexes.filter((index): index is number => typeof index === 'number') : [],
  } : null
  name.value = typeof preview.name === 'string' ? preview.name : draftCandidate.value?.name ?? ''
  details.value = typeof preview.details === 'string' ? preview.details : draftCandidate.value?.details ?? ''
  placeId.value = typeof previewPlace?.id === 'number' ? previewPlace.id : ''
  localAction.value = null
  editingAction.value = true
  errorMessage.value = ''
  requestId = ''
  requestFingerprint = ''
  selectedPhotoIds.value = [...previousPhotos]
  releasePhotos()
  loading.value = true
  void Promise.all([
    $api.listPlaces(),
    searchId ? $api.getPhotoSearch(searchId) : Promise.resolve(null),
  ]).then(async ([availablePlaces, search]) => {
    places.value = availablePlaces
    if (search) sourcePhotoIds.value = search.photoIds
    selectedPhotoIds.value = selectedPhotoIds.value.filter((id) => eligiblePhotoIds.value.includes(id))
    await loadSourcePhotos(eligiblePhotoIds.value)
  }).catch((error) => {
    errorMessage.value = error instanceof ApiRequestError ? error.message : 'Не удалось обновить снимки и коробки.'
  }).finally(() => { loading.value = false })
}

onMounted(async () => {
  if (props.action) return
  name.value = props.candidate?.name ?? ''
  details.value = props.candidate?.details ?? ''
  loading.value = true
  try {
    const [availablePlaces, search] = await Promise.all([
      $api.listPlaces(),
      sourcePhotoIds.value.length || !props.searchId ? Promise.resolve(null) : $api.getPhotoSearch(props.searchId),
    ])
    places.value = availablePlaces
    if (!sourcePhotoIds.value.length && search) sourcePhotoIds.value = search.photoIds
    await loadSourcePhotos(eligiblePhotoIds.value)
  } catch (error) {
    errorMessage.value = error instanceof ApiRequestError ? error.message : 'Не удалось загрузить коробки и снимки.'
  } finally { loading.value = false }
})
onBeforeUnmount(() => { sequence++; releasePhotos() })
</script>

<template>
  <section class="photo-item-preview" :aria-label="action ? statusText : 'Добавить новую вещь'">
    <template v-if="conversationId && localAction">
      <p class="photo-item-preview__success">Предпросмотр добавлен в диалог. Подтвердите его в карточке изменения ниже.</p>
    </template>
    <template v-else-if="action">
      <header class="photo-item-preview__header">
        <div><strong>{{ statusText }}</strong><p v-if="action.status === 'pending'" class="photo-item-preview__muted">Каталог изменится только после подтверждения.</p></div>
      </header>
      <dl class="photo-item-preview__details">
        <dt>Вещь</dt><dd>{{ actionPreview?.name ?? actionCandidate?.name }}</dd>
        <template v-if="actionPreview?.details"><dt>Детали</dt><dd>{{ actionPreview.details }}</dd></template>
        <dt>Коробка</dt><dd>{{ actionPlace?.name }} · {{ actionPlace?.location }}</dd>
        <dt>Фото вещи</dt><dd>{{ actionPhotoIds.length ? `${actionPhotoIds.length} фото останется в карточке вещи` : 'без фото' }}</dd>
      </dl>
      <div v-if="photoUrls.some(Boolean)" class="photo-item-preview__photos">
        <img v-for="(url, index) in photoUrls" :key="index" v-show="url" :src="url" :alt="`Выбранное фото вещи ${index + 1}`">
      </div>
      <p v-if="action.status === 'pending'" class="photo-item-preview__muted">Проверьте, что такая вещь ещё не добавлена. Похожие записи не подтверждают, что это та же вещь.</p>
      <p v-if="action.status === 'committed'" class="photo-item-preview__success">{{ actionPhotoIds.length ? 'Выбранные снимки теперь хранятся в карточке вещи и переживут удаление чата и истечение поиска.' : 'Вещь добавлена в каталог без фотографии.' }}</p>
      <p v-if="action.error?.message" class="photo-item-preview__error" role="alert">{{ action.error.message }}</p>
      <p v-if="errorMessage" class="photo-item-preview__error" role="alert">{{ errorMessage }}</p>
      <div v-if="action.status === 'pending'" class="photo-item-preview__buttons">
        <button type="button" class="photo-item-preview__primary" :disabled="busy || saving" @click="decide('confirm')">{{ saving || busy ? 'Сохраняю…' : 'Подтвердить добавление' }}</button>
        <button type="button" :disabled="busy || saving" @click="decide('reject')">Отмена</button>
      </div>
      <div v-else-if="['rejected', 'conflict', 'failed'].includes(action.status)" class="photo-item-preview__buttons">
        <button type="button" class="photo-item-preview__primary" :disabled="busy || saving || loading" @click="retryDraft">Исправить и подготовить заново</button>
      </div>
    </template>
    <template v-else>
      <div class="photo-item-preview__header"><strong>Добавить предмет</strong><span>Создастся одна вещь в выбранной коробке.</span></div>
      <label class="photo-item-preview__field">Коробка
        <select v-model.number="placeId" :disabled="loading || saving">
          <option value="">Выберите коробку</option>
          <option v-for="place in places" :key="place.id" :value="place.id">{{ place.name }} · {{ place.location }}</option>
        </select>
      </label>
      <label class="photo-item-preview__field">Название
        <input v-model="name" maxlength="200" autocomplete="off" :disabled="saving">
      </label>
      <label class="photo-item-preview__field">Детали
        <textarea v-model="details" maxlength="300" rows="2" :disabled="saving" />
      </label>
      <fieldset v-if="eligiblePhotoIds.length" class="photo-item-preview__fieldset">
        <legend>Фото, которые останутся в карточке вещи</legend>
        <label v-for="(photoId, index) in eligiblePhotoIds" :key="photoId" class="photo-item-preview__photo-choice">
          <input v-model="selectedPhotoIds" type="checkbox" :value="photoId" :disabled="saving || (selectedPhotoIds.length >= 3 && !selectedPhotoIds.includes(photoId))">
          <img v-if="photoUrls[index]" :src="photoUrls[index]" :alt="`Снимок ${index + 1}`">
          <span>Снимок {{ index + 1 }}</span>
        </label>
      </fieldset>
      <p v-else-if="!loading" class="photo-item-preview__muted">Можно добавить вещь без собственных фото. Снимки коробки сохранят прежнее назначение.</p>
      <p class="photo-item-preview__muted">Проверьте каталог на возможный дубль. Общий снимок коробки не прикрепляется автоматически.</p>
      <p v-if="errorMessage" class="photo-item-preview__error" role="alert">{{ errorMessage }}</p>
      <div class="photo-item-preview__buttons">
        <button type="button" class="photo-item-preview__primary" :disabled="loading || saving || !placeId || !name.trim()" @click="prepare">{{ saving ? 'Готовлю предпросмотр…' : 'Предпросмотр изменения' }}</button>
        <span v-if="loading" role="status">Загружаю коробки и снимки…</span>
      </div>
    </template>
  </section>
</template>

<style scoped>
.photo-item-preview { display: grid; gap: 0.75rem; border: 1px solid var(--border, #d8dce2); border-radius: 0.9rem; padding: 1rem; background: var(--surface, #fff); }
.photo-item-preview__header { display: grid; gap: 0.2rem; }
.photo-item-preview__header span, .photo-item-preview__muted { color: var(--muted, #667085); font-size: 0.875rem; }
.photo-item-preview__muted, .photo-item-preview__success, .photo-item-preview__error { margin: 0; }
.photo-item-preview__success { color: #157347; }
.photo-item-preview__error { color: #b42318; }
.photo-item-preview__details { display: grid; grid-template-columns: minmax(5rem, auto) 1fr; gap: 0.35rem 0.8rem; margin: 0; }
.photo-item-preview__details dt { color: var(--muted, #667085); }
.photo-item-preview__details dd { margin: 0; font-weight: 600; }
.photo-item-preview__field { display: grid; gap: 0.3rem; font-size: 0.9rem; font-weight: 600; }
.photo-item-preview__field input, .photo-item-preview__field select, .photo-item-preview__field textarea { width: 100%; border: 1px solid var(--border, #d8dce2); border-radius: 0.55rem; padding: 0.55rem; background: transparent; color: inherit; font: inherit; font-weight: 400; }
.photo-item-preview__fieldset { display: flex; flex-wrap: wrap; gap: 0.65rem; margin: 0; padding: 0; border: 0; }
.photo-item-preview__fieldset legend { width: 100%; margin-bottom: 0.2rem; font-size: 0.9rem; font-weight: 600; }
.photo-item-preview__photo-choice { display: grid; grid-template-columns: auto 4rem; align-items: center; gap: 0.25rem 0.45rem; font-size: 0.8rem; }
.photo-item-preview__photo-choice img { grid-column: 1 / -1; width: 5rem; height: 5rem; border-radius: 0.6rem; object-fit: cover; }
.photo-item-preview__photos { display: flex; flex-wrap: wrap; gap: 0.5rem; }
.photo-item-preview__photos img { width: 5rem; height: 5rem; border-radius: 0.6rem; object-fit: cover; }
.photo-item-preview__buttons { display: flex; flex-wrap: wrap; align-items: center; gap: 0.5rem; }
.photo-item-preview__buttons button { border: 1px solid var(--border, #d8dce2); border-radius: 0.55rem; padding: 0.55rem 0.8rem; background: transparent; color: inherit; font: inherit; cursor: pointer; }
.photo-item-preview__buttons .photo-item-preview__primary { border-color: #2563eb; background: #2563eb; color: white; }
.photo-item-preview__buttons button:disabled { opacity: 0.6; cursor: wait; }
</style>

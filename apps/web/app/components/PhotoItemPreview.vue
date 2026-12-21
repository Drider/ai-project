<script setup lang="ts">
import type { AskMatch, PhotoCandidate, PhotoItemActionView, PlaceSummary } from '@gde/contracts'
import { ApiRequestError } from '@gde/api-client'

const props = defineProps<{
  searchId?: string
  candidate?: PhotoCandidate
  photoIds?: string[]
  matches?: AskMatch[]
  conversationId?: string
  action?: PhotoItemActionView
  busy?: boolean
}>()
const emit = defineEmits<{
  decide: [actionId: string, decision: 'confirm' | 'reject']
  prepared: []
  updated: [action: PhotoItemActionView]
}>()
const { $api } = useNuxtApp()
const places = ref<PlaceSummary[]>([])
const placeId = ref<number | ''>('')
const name = ref('')
const details = ref('')
const editorMode = ref<'create' | 'choose-update' | 'update'>('create')
const selectedExistingId = ref<number | ''>('')
type ExistingItem = { id: number; placeId: number; name: string; details: string | null; photoIds: number[]; placeName: string; location: string }
const existingItem = shallowRef<ExistingItem | null>(null)
const sourcePhotoIds = ref<string[]>(props.photoIds ?? [])
const selectedPhotoIds = ref<string[]>([])
const localAction = shallowRef<PhotoItemActionView | null>(null)
const editingAction = ref(false)
const draftCandidate = shallowRef<PhotoCandidate | null>(null)
const loading = ref(false)
const saving = ref(false)
const errorMessage = ref('')
const photoUrls = shallowRef<string[]>([])
const existingPhotoUrls = shallowRef<string[]>([])
const draftSearchId = ref<string | undefined>(props.searchId)
const retryMatches = shallowRef<AskMatch[] | null>(null)
const retryUpdateDraft = shallowRef<{ name?: string; details?: string | null } | null>(null)
const updateNameTooLong = computed(() => name.value.length > 200)
const updateDetailsTooLong = computed(() => details.value.length > 300)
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
const existingItems = computed(() => {
  const items = new Map<number, ExistingItem>()
  for (const match of retryMatches.value ?? props.matches ?? []) {
    for (const item of match.items) {
      if (!items.has(item.id)) items.set(item.id, { ...item, photoIds: item.photoIds ?? [], placeName: match.place.name, location: match.place.location })
    }
  }
  return [...items.values()]
})
const actionPreview = computed(() => action.value?.preview ?? null)
const actionCandidate = computed(() => actionPreview.value?.candidate as Record<string, unknown> | undefined)
const actionPhotoIds = computed(() => Array.isArray(actionPreview.value?.photoIds) ? actionPreview.value.photoIds.filter((id): id is string => typeof id === 'string') : [])
const isUpdateAction = computed(() => action.value?.type === 'update_photo_item')
const actionConflict = computed(() => action.value?.error?.current as Record<string, unknown> | undefined)
const itemWasDeleted = computed(() => !!actionConflict.value && Object.hasOwn(actionConflict.value, 'item') && actionConflict.value.item === null)
const actionItem = computed(() => {
  if (itemWasDeleted.value) return undefined
  const current = actionConflict.value?.item
  return current && typeof current === 'object' ? current as Record<string, unknown> : actionPreview.value?.item as Record<string, unknown> | undefined
})
const actionPlace = computed(() => {
  if (itemWasDeleted.value) return undefined
  const current = actionConflict.value?.place
  return current && typeof current === 'object' ? current as Record<string, unknown> : actionPreview.value?.place as Record<string, unknown> | undefined
})
const actionAfter = computed(() => {
  const previous = actionPreview.value?.after as Record<string, unknown> | undefined
  const changes = actionPreview.value?.changes as Record<string, unknown> | undefined
  if (action.value?.status === 'committed' && isUpdateAction.value) {
    const receiptIds = Array.isArray(action.value.receipt?.photoIds) ? action.value.receipt.photoIds.filter((id): id is number => typeof id === 'number') : []
    return { name: previous?.name, details: previous?.details, photoCount: receiptIds.length }
  }
  if (action.value?.status !== 'conflict' || !isUpdateAction.value || !actionItem.value) return previous
  const currentPhotoIds = Array.isArray(actionItem.value.photoIds) ? actionItem.value.photoIds : []
  return {
    name: changes?.name ?? actionItem.value.name,
    details: changes && Object.hasOwn(changes, 'details') ? changes.details : actionItem.value.details,
    photoCount: currentPhotoIds.length + actionPhotoIds.value.length,
  }
})
const actionCurrentPhotoCount = computed(() => Array.isArray(actionItem.value?.photoIds) ? actionItem.value.photoIds.length : 0)
const statusText = computed(() => isUpdateAction.value
  ? action.value?.status === 'pending' ? 'Проверьте дополнение записи' : action.value?.status === 'committed' ? 'Запись дополнена' : action.value?.status === 'rejected' ? 'Дополнение отменено' : action.value?.status === 'expired' ? 'Срок подтверждения истёк' : action.value?.status === 'conflict' ? 'Запись изменилась' : 'Не удалось дополнить запись'
  : action.value?.status === 'pending' ? 'Проверьте новую запись' : action.value?.status === 'committed' ? 'Вещь сохранена' : action.value?.status === 'rejected' ? 'Добавление отменено' : action.value?.status === 'expired' ? 'Срок подтверждения истёк' : action.value?.status === 'conflict' ? 'Коробка изменилась' : 'Не удалось сохранить вещь')

function releasePhotos() {
  photoUrls.value.forEach((url) => URL.revokeObjectURL(url))
  photoUrls.value = []
}

function releaseExistingPhotos() {
  existingPhotoUrls.value.forEach((url) => URL.revokeObjectURL(url))
  existingPhotoUrls.value = []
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

async function loadExistingPhotos(itemId: number, ids: number[]) {
  releaseExistingPhotos()
  if (!ids.length) return
  const current = sequence
  const loaded = await Promise.all(ids.map(async (id) => {
    try { return await $api.loadItemPhoto(itemId, id) } catch { return null }
  }))
  if (current !== sequence) return
  existingPhotoUrls.value = loaded.map((blob) => blob ? URL.createObjectURL(blob) : '')
}

async function loadActionPhotos(currentAction: PhotoItemActionView) {
  const current = ++sequence
  releasePhotos()
  releaseExistingPhotos()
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
  const conflict = currentAction.error?.current as Record<string, unknown> | undefined
  const deleted = currentAction.status === 'conflict' && !!conflict && Object.hasOwn(conflict, 'item') && conflict.item === null
  const latestItem = currentAction.status === 'conflict' && conflict?.item && typeof conflict.item === 'object' ? conflict.item as Record<string, unknown> : undefined
  const savedItem = latestItem ?? (deleted ? undefined : currentAction.preview.item as Record<string, unknown> | undefined)
  const oldItemId = typeof savedItem?.id === 'number' ? savedItem.id : null
  const oldPhotoIds = Array.isArray(savedItem?.photoIds) ? savedItem.photoIds.filter((id): id is number => typeof id === 'number') : []
  const [loaded, oldPhotos] = await Promise.all([
    Promise.all(actionPhotoIds.value.map(async (id) => {
      try { return await $api.loadPhotoSearchPhoto(searchId, id) } catch { return null }
    })),
    oldItemId ? Promise.all(oldPhotoIds.map(async (id) => {
      try { return await $api.loadItemPhoto(oldItemId, id) } catch { return null }
    })) : Promise.resolve([]),
  ])
  if (current !== sequence) return
  photoUrls.value = loaded.map((blob) => blob ? URL.createObjectURL(blob) : '')
  existingPhotoUrls.value = oldPhotos.map((blob) => blob ? URL.createObjectURL(blob) : '')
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

function beginUpdate(itemId: number) {
  const found = existingItems.value.find(({ id }) => id === itemId)
  if (!found) return
  const preserveSelectedPhotos = retryUpdateDraft.value !== null
  editorMode.value = 'update'
  selectedExistingId.value = itemId
  existingItem.value = found
  name.value = retryUpdateDraft.value?.name ?? found.name
  details.value = retryUpdateDraft.value && Object.hasOwn(retryUpdateDraft.value, 'details')
    ? retryUpdateDraft.value.details ?? ''
    : found.details ?? ''
  retryUpdateDraft.value = null
  if (!preserveSelectedPhotos) selectedPhotoIds.value = []
  requestId = ''
  requestFingerprint = ''
  sequence++
  void loadExistingPhotos(found.id, found.photoIds)
}

function returnToCreate() {
  const preserveSelectedPhotos = retryUpdateDraft.value !== null
  editorMode.value = 'create'
  selectedExistingId.value = ''
  existingItem.value = null
  if (!preserveSelectedPhotos) selectedPhotoIds.value = []
  name.value = retryUpdateDraft.value?.name ?? candidate.value?.name ?? ''
  details.value = retryUpdateDraft.value && Object.hasOwn(retryUpdateDraft.value, 'details')
    ? retryUpdateDraft.value.details ?? ''
    : candidate.value?.details ?? ''
  retryUpdateDraft.value = null
  releaseExistingPhotos()
}

async function prepareUpdate() {
  const searchId = sourceSearchId.value
  const item = existingItem.value
  if (!searchId || !candidate.value || !item || saving.value || action.value || updateNameTooLong.value || updateDetailsTooLong.value) return
  const nextName = name.value.trim()
  const nextDetails = details.value.trim() || null
  const input: {
    mode: 'update'; candidateId: string; itemId: number; name?: string; details?: string | null; photoIds: string[]
  } = { mode: 'update', candidateId: candidate.value.id, itemId: item.id, photoIds: [...selectedPhotoIds.value] }
  if (nextName !== item.name) input.name = nextName
  if (nextDetails !== item.details) input.details = nextDetails
  if (!input.photoIds.length && input.name === undefined && input.details === undefined) {
    errorMessage.value = 'Изменений нет. Измените сведения или выберите снимки.'
    return
  }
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
    errorMessage.value = error instanceof ApiRequestError ? error.message : 'Не удалось подготовить дополнение. Попробуйте ещё раз.'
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
    if (decision === 'confirm' && next.status === 'committed' && next.type === 'update_photo_item') emit('updated', next)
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
  if (preview.operation === 'update_photo_item') {
    const priorItem = preview.item as Record<string, unknown> | undefined
    const latest = current.error?.current as Record<string, unknown> | undefined
    const deleted = !!latest && Object.hasOwn(latest, 'item') && latest.item === null
    if (deleted) {
      const changes = preview.changes as Record<string, unknown> | undefined
      retryUpdateDraft.value = {
        ...(typeof changes?.name === 'string' ? { name: changes.name } : {}),
        ...(changes && Object.hasOwn(changes, 'details') ? { details: changes.details as string | null } : {}),
      }
      draftCandidate.value = previewCandidate && typeof previewCandidate.id === 'string' ? {
        id: previewCandidate.id,
        name: String(previewCandidate.name ?? ''),
        details: typeof previewCandidate.details === 'string' ? previewCandidate.details : null,
        photoIndexes: Array.isArray(previewCandidate.photoIndexes) ? previewCandidate.photoIndexes.filter((index): index is number => typeof index === 'number') : [],
      } : null
      selectedPhotoIds.value = [...previousPhotos]
      localAction.value = null
      editingAction.value = true
      editorMode.value = 'choose-update'
      existingItem.value = null
      selectedExistingId.value = ''
      retryMatches.value = []
      errorMessage.value = ''
      requestId = ''
      requestFingerprint = ''
      releasePhotos()
      releaseExistingPhotos()
      loading.value = true
      void (searchId ? $api.getPhotoSearch(searchId) : Promise.resolve(null)).then(async (source) => {
        if (!source || !draftCandidate.value) throw new Error('source_missing')
        sourcePhotoIds.value = source.photoIds
        const fresh = await $api.selectPhotoCandidate(searchId!, {
          candidateId: draftCandidate.value.id,
          query: source.query?.trim() || [draftCandidate.value.name, draftCandidate.value.details].filter(Boolean).join(' '),
        })
        retryMatches.value = fresh.matches
        places.value = await $api.listPlaces()
        selectedPhotoIds.value = selectedPhotoIds.value.filter((id) => eligiblePhotoIds.value.includes(id))
        if (!fresh.matches.some((match) => match.items.length)) {
          editorMode.value = 'create'
          name.value = retryUpdateDraft.value?.name ?? draftCandidate.value.name
          details.value = retryUpdateDraft.value && Object.hasOwn(retryUpdateDraft.value, 'details')
            ? retryUpdateDraft.value.details ?? ''
            : draftCandidate.value.details ?? ''
          retryUpdateDraft.value = null
        }
        await loadSourcePhotos(eligiblePhotoIds.value)
      }).catch((error) => {
        errorMessage.value = error instanceof ApiRequestError ? error.message : 'Не удалось обновить результаты поиска.'
      }).finally(() => { loading.value = false })
      return
    }
    const latestItem = latest?.item && typeof latest.item === 'object' ? latest.item as Record<string, unknown> : null
    const latestPlace = latest?.place && typeof latest.place === 'object' ? latest.place as Record<string, unknown> : null
    const sourcePlace = preview.place as Record<string, unknown> | undefined
    const id = typeof latestItem?.id === 'number' ? latestItem.id : Number(priorItem?.id)
    const place = latestPlace ?? sourcePlace
    draftCandidate.value = previewCandidate && typeof previewCandidate.id === 'string' ? {
      id: previewCandidate.id,
      name: String(previewCandidate.name ?? ''),
      details: typeof previewCandidate.details === 'string' ? previewCandidate.details : null,
      photoIndexes: Array.isArray(previewCandidate.photoIndexes) ? previewCandidate.photoIndexes.filter((index): index is number => typeof index === 'number') : [],
    } : null
    const currentItem: ExistingItem = {
      id,
      placeId: typeof latestItem?.placeId === 'number' ? latestItem.placeId : Number(priorItem?.placeId),
      name: String(latestItem?.name ?? priorItem?.name ?? ''),
      details: typeof (latestItem ?? priorItem)?.details === 'string' ? String((latestItem ?? priorItem)?.details) : null,
      photoIds: Array.isArray((latestItem ?? priorItem)?.photoIds) ? ((latestItem ?? priorItem)?.photoIds as unknown[]).filter((value): value is number => typeof value === 'number') : [],
      placeName: String(place?.name ?? ''),
      location: String(place?.location ?? ''),
    }
    existingItem.value = currentItem
    editorMode.value = 'update'
    const changes = preview.changes as Record<string, unknown> | undefined
    name.value = typeof changes?.name === 'string' ? changes.name : currentItem.name
    details.value = changes && Object.hasOwn(changes, 'details') ? String(changes.details ?? '') : currentItem.details ?? ''
    selectedPhotoIds.value = [...previousPhotos]
    localAction.value = null
    editingAction.value = true
    errorMessage.value = ''
    requestId = ''
    requestFingerprint = ''
    releasePhotos()
    releaseExistingPhotos()
    loading.value = true
    void (searchId ? $api.getPhotoSearch(searchId) : Promise.resolve(null)).then(async (search) => {
      if (search) sourcePhotoIds.value = search.photoIds
      selectedPhotoIds.value = selectedPhotoIds.value.filter((id) => eligiblePhotoIds.value.includes(id))
      await loadSourcePhotos(eligiblePhotoIds.value)
      await loadExistingPhotos(currentItem.id, currentItem.photoIds)
    }).catch((error) => {
      errorMessage.value = error instanceof ApiRequestError ? error.message : 'Не удалось обновить снимки и запись.'
    }).finally(() => { loading.value = false })
    return
  }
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
onBeforeUnmount(() => { sequence++; releasePhotos(); releaseExistingPhotos() })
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
      <template v-if="isUpdateAction">
        <p v-if="itemWasDeleted" class="photo-item-preview__error" role="alert">Исходная вещь удалена. Предыдущее изменение не применено.</p>
        <dl v-else class="photo-item-preview__details">
          <dt>Вещь</dt><dd>{{ actionItem?.name }} → <strong>{{ actionAfter?.name }}</strong></dd>
          <dt>Коробка</dt><dd>{{ actionPlace?.name }} · {{ actionPlace?.location }}</dd>
          <dt>Детали</dt><dd><span>Было: {{ actionItem?.details || 'без заметки' }}</span><br><strong>Станет: {{ actionAfter?.details || 'без заметки' }}</strong></dd>
          <dt>Фото вещи</dt><dd>{{ actionCurrentPhotoCount }} → {{ actionAfter?.photoCount ?? actionCurrentPhotoCount }} фото</dd>
        </dl>
        <p v-if="actionPhotoIds.length" class="photo-item-preview__muted">Новые снимки будут добавлены. Уже сохранённые фотографии останутся в карточке вещи.</p>
        <p v-else class="photo-item-preview__muted">Существующие фотографии останутся в карточке без копирования.</p>
        <p v-if="Array.isArray(actionPreview?.alreadyAttachedPhotoIds) && actionPreview.alreadyAttachedPhotoIds.length" class="photo-item-preview__muted">{{ actionPreview.alreadyAttachedPhotoIds.length }} выбранный снимок уже есть в карточке и повторно не добавляется.</p>
      </template>
      <dl v-else class="photo-item-preview__details">
        <dt>Вещь</dt><dd>{{ actionPreview?.name ?? actionCandidate?.name }}</dd>
        <template v-if="actionPreview?.details"><dt>Детали</dt><dd>{{ actionPreview.details }}</dd></template>
        <dt>Коробка</dt><dd>{{ actionPlace?.name }} · {{ actionPlace?.location }}</dd>
        <dt>Фото вещи</dt><dd>{{ actionPhotoIds.length ? `${actionPhotoIds.length} фото останется в карточке вещи` : 'без фото' }}</dd>
      </dl>
      <div v-if="existingPhotoUrls.some(Boolean)" class="photo-item-preview__photos">
        <img v-for="(url, index) in existingPhotoUrls" :key="`old-${index}`" v-show="url" :src="url" :alt="`Сохранённое фото вещи ${index + 1}`">
      </div>
      <div v-if="photoUrls.some(Boolean)" class="photo-item-preview__photos">
        <img v-for="(url, index) in photoUrls" :key="`new-${index}`" v-show="url" :src="url" :alt="`Выбранное фото вещи ${index + 1}`">
      </div>
      <p v-if="action.status === 'pending' && !isUpdateAction" class="photo-item-preview__muted">Проверьте каталог на возможный дубль. Похожие записи не подтверждают, что это та же вещь.</p>
      <p v-if="action.status === 'committed'" class="photo-item-preview__success">{{ isUpdateAction ? `Сведения обновлены. В карточке вещи теперь ${actionAfter?.photoCount ?? 0} фото.` : actionPhotoIds.length ? 'Выбранные снимки теперь хранятся в карточке вещи и переживут удаление чата и истечение поиска.' : 'Вещь добавлена в каталог без фотографии.' }}</p>
      <p v-if="action.error?.message" class="photo-item-preview__error" role="alert">{{ action.error.message }}</p>
      <p v-if="errorMessage" class="photo-item-preview__error" role="alert">{{ errorMessage }}</p>
      <div v-if="action.status === 'pending'" class="photo-item-preview__buttons">
        <button type="button" class="photo-item-preview__primary" :disabled="busy || saving" @click="decide('confirm')">{{ saving || busy ? 'Сохраняю…' : isUpdateAction ? 'Подтвердить дополнение' : 'Подтвердить добавление' }}</button>
        <button type="button" :disabled="busy || saving" @click="decide('reject')">Отмена</button>
      </div>
      <div v-else-if="['rejected', 'conflict', 'failed'].includes(action.status)" class="photo-item-preview__buttons">
        <button type="button" class="photo-item-preview__primary" :disabled="busy || saving || loading" @click="retryDraft">Исправить и подготовить заново</button>
      </div>
    </template>
    <template v-else-if="editorMode === 'choose-update'">
      <div class="photo-item-preview__header"><strong>Дополнить запись</strong><span>Выберите существующую вещь из результатов поиска.</span></div>
      <p v-if="retryUpdateDraft" class="photo-item-preview__muted">Исходная вещь удалена. Выберите актуальную запись или добавьте новую; ваши правки сохранены.</p>
      <label class="photo-item-preview__field">Существующая вещь
        <select v-model.number="selectedExistingId" :disabled="saving">
          <option value="">Выберите вещь</option>
          <option v-for="item in existingItems" :key="item.id" :value="item.id">{{ item.name }} · {{ item.placeName }} · {{ item.location }}</option>
        </select>
      </label>
      <p class="photo-item-preview__muted">Каталог не изменится, пока вы не проверите и не подтвердите предпросмотр.</p>
      <div class="photo-item-preview__buttons">
        <button type="button" class="photo-item-preview__primary" :disabled="selectedExistingId === ''" @click="beginUpdate(Number(selectedExistingId))">Продолжить</button>
        <button type="button" @click="returnToCreate">Добавить новую вещь</button>
      </div>
    </template>
    <template v-else-if="editorMode === 'update' && existingItem">
      <div class="photo-item-preview__header"><strong>Дополнить существующую запись</strong><span>{{ existingItem.name }} · {{ existingItem.placeName }} · {{ existingItem.location }}</span></div>
      <p class="photo-item-preview__muted">Текущие заметки и фото сохраняются. Здесь можно изменить название или детали и добавить только отмеченные новые снимки.</p>
      <label class="photo-item-preview__field">Название
        <input v-model="name" autocomplete="off" :disabled="saving">
      </label>
      <p v-if="updateNameTooLong" class="photo-item-preview__error" role="alert">Название: не более 200 символов.</p>
      <label class="photo-item-preview__field">Детали и заметки
        <textarea v-model="details" rows="3" :disabled="saving" />
      </label>
      <p v-if="updateDetailsTooLong" class="photo-item-preview__error" role="alert">Детали: не более 300 символов.</p>
      <div v-if="existingPhotoUrls.some(Boolean)" class="photo-item-preview__photos">
        <img v-for="(url, index) in existingPhotoUrls" :key="`existing-${index}`" v-show="url" :src="url" :alt="`Уже сохранённое фото ${index + 1}`">
      </div>
      <p v-else class="photo-item-preview__muted">Сейчас у записи нет собственных фото.</p>
      <fieldset v-if="eligiblePhotoIds.length" class="photo-item-preview__fieldset">
        <legend>Добавить новые фото</legend>
        <label v-for="(photoId, index) in eligiblePhotoIds" :key="photoId" class="photo-item-preview__photo-choice">
          <input v-model="selectedPhotoIds" type="checkbox" :value="photoId" :disabled="saving || (selectedPhotoIds.length >= 3 && !selectedPhotoIds.includes(photoId))">
          <img v-if="photoUrls[index]" :src="photoUrls[index]" :alt="`Снимок ${index + 1}`">
          <span>Снимок {{ index + 1 }}</span>
        </label>
      </fieldset>
      <p v-else class="photo-item-preview__muted">Для этого предмета нет новых подходящих снимков. Можно обновить только характеристики.</p>
      <p v-if="errorMessage" class="photo-item-preview__error" role="alert">{{ errorMessage }}</p>
      <div class="photo-item-preview__buttons">
        <button type="button" class="photo-item-preview__primary" :disabled="loading || saving || !name.trim() || updateNameTooLong || updateDetailsTooLong" @click="prepareUpdate">{{ saving ? 'Готовлю предпросмотр…' : 'Предпросмотр дополнения' }}</button>
        <button type="button" :disabled="saving" @click="editorMode = 'choose-update'">Выбрать другую вещь</button>
      </div>
    </template>
    <template v-else>
      <div class="photo-item-preview__header"><strong>Добавить предмет</strong><span>Создастся одна вещь в выбранной коробке.</span></div>
      <button v-if="existingItems.length" type="button" class="photo-item-preview__link" :disabled="loading || saving" @click="editorMode = 'choose-update'">Дополнить существующую запись из результатов</button>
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
.photo-item-preview { display: grid; gap: 0.75rem; border: 1px solid var(--color-border); border-radius: 0.9rem; padding: 1rem; color: var(--color-text); background: var(--color-surface); }
.photo-item-preview__header { display: grid; gap: 0.2rem; }
.photo-item-preview__header span, .photo-item-preview__muted { color: var(--color-muted); font-size: 0.875rem; }
.photo-item-preview__muted, .photo-item-preview__success, .photo-item-preview__error { margin: 0; }
.photo-item-preview__success { color: var(--color-success); }
.photo-item-preview__error { color: var(--color-error); }
.photo-item-preview__details { display: grid; grid-template-columns: minmax(5rem, auto) 1fr; gap: 0.35rem 0.8rem; margin: 0; }
.photo-item-preview__details dt { color: var(--color-muted); }
.photo-item-preview__details dd { margin: 0; font-weight: 600; }
.photo-item-preview__field { display: grid; gap: 0.3rem; font-size: 0.9rem; font-weight: 600; }
.photo-item-preview__field input, .photo-item-preview__field select, .photo-item-preview__field textarea { width: 100%; border: 1px solid var(--color-border); border-radius: 0.55rem; padding: 0.55rem; background: var(--color-surface); color: var(--color-text); font: inherit; font-weight: 400; }
.photo-item-preview__field input:focus-visible, .photo-item-preview__field select:focus-visible, .photo-item-preview__field textarea:focus-visible, .photo-item-preview__buttons button:focus-visible, .photo-item-preview__link:focus-visible { outline: 3px solid var(--appearance-focus, #277052); outline-offset: 2px; }
.photo-item-preview__link { align-self: start; border: 0; padding: 0; background: transparent; color: var(--color-link); font: inherit; text-decoration: underline; cursor: pointer; }
.photo-item-preview__link:hover:not(:disabled) { color: var(--appearance-link-hover, #11734e); }
.photo-item-preview__fieldset { display: flex; flex-wrap: wrap; gap: 0.65rem; margin: 0; padding: 0; border: 0; }
.photo-item-preview__fieldset legend { width: 100%; margin-bottom: 0.2rem; font-size: 0.9rem; font-weight: 600; }
.photo-item-preview__photo-choice { display: grid; grid-template-columns: auto 4rem; align-items: center; gap: 0.25rem 0.45rem; font-size: 0.8rem; }
.photo-item-preview__photo-choice img { grid-column: 1 / -1; width: 5rem; height: 5rem; border-radius: 0.6rem; object-fit: cover; }
.photo-item-preview__photos { display: flex; flex-wrap: wrap; gap: 0.5rem; }
.photo-item-preview__photos img { width: 5rem; height: 5rem; border-radius: 0.6rem; object-fit: cover; }
.photo-item-preview__buttons { display: flex; flex-wrap: wrap; align-items: center; gap: 0.5rem; }
.photo-item-preview__buttons button { border: 1px solid var(--color-border); border-radius: 0.55rem; padding: 0.55rem 0.8rem; background: var(--color-surface); color: var(--color-text); font: inherit; cursor: pointer; }
.photo-item-preview__buttons button:hover:not(:disabled) { background: var(--appearance-button-hover, #edf7ee); }
.photo-item-preview__buttons .photo-item-preview__primary { border-color: var(--appearance-primary-border, #2563eb); background: var(--appearance-primary, #2563eb); color: var(--appearance-primary-text, #fff); }
.photo-item-preview__buttons .photo-item-preview__primary:hover:not(:disabled) { background: var(--appearance-primary-hover, #1d4ed8); }
.photo-item-preview__buttons button:disabled { color: var(--color-muted); background: var(--appearance-disabled, #f3f6f2); cursor: not-allowed; }
.photo-item-preview__buttons .photo-item-preview__primary:disabled { border-color: var(--appearance-primary-disabled-border, #245b41); color: var(--appearance-primary-disabled-text, #fff); background: var(--appearance-primary-disabled, #245b41); }
</style>

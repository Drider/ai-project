<script setup lang="ts">
import type { Item } from '@gde/contracts'

defineProps<{ item: Item }>()
const emit = defineEmits<{ view: []; edit: []; requestDelete: [] }>()
let startX = 0
let startY = 0
let dragging = false
let suppressClick = false
const offset = ref(0)

function start(event: PointerEvent): void {
  if (event.pointerType !== 'touch') return
  startX = event.clientX
  startY = event.clientY
  dragging = true
}

function move(event: PointerEvent): void {
  if (!dragging || event.pointerType !== 'touch') return
  const dx = event.clientX - startX
  const dy = event.clientY - startY
  if (Math.abs(dx) > 10 && Math.abs(dx) > Math.abs(dy) * 1.5) offset.value = Math.max(-120, Math.min(120, dx))
}

function finish(event: PointerEvent): void {
  if (!dragging) return
  dragging = false
  if (Math.abs(offset.value) >= 64) {
    suppressClick = true
    if (offset.value > 0) emit('requestDelete')
    else emit('edit')
    window.setTimeout(() => { suppressClick = false }, 0)
  }
  offset.value = 0
}

function cancel(): void {
  dragging = false
  offset.value = 0
}

function open(): void {
  if (!suppressClick) emit('view')
}
</script>

<template>
  <article class="place-item-card" @pointerdown="start" @pointermove="move" @pointerup="finish" @pointercancel="cancel" @lostpointercapture="cancel">
    <div class="place-item-card__swipe" :class="{ 'place-item-card__swipe--delete': offset > 0, 'place-item-card__swipe--edit': offset < 0 }">
      {{ offset > 0 ? 'Удалить' : 'Редактировать' }}
    </div>
    <button class="place-item-card__open" type="button" @click="open">
      <ItemPhoto v-if="item.photoIds?.length" :item-id="item.id" :id="item.photoIds[0]!" :alt="`Фото вещи «${item.name}»`" />
      <span class="place-item-card__text"><strong>{{ item.name }}</strong><span v-if="item.details" class="place-item-card__description">{{ item.details }}</span></span>
      <span class="place-item-card__more">Подробнее</span>
    </button>
    <div class="place-item-card__actions">
      <button type="button" :aria-label="`Редактировать вещь «${item.name}»`" @click="emit('edit')"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="m14 5 5 5M4 20l4-.8L19 8a2.1 2.1 0 0 0-3-3L5 16l-1 4Z" /></svg></button>
      <button type="button" :aria-label="`Удалить вещь «${item.name}»`" @click="emit('requestDelete')"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h16M10 11v6m4-6v6M5 7l1 14h12l1-14M9 7V4h6v3" /></svg></button>
    </div>
  </article>
</template>

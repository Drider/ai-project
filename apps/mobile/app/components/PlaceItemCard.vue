<script setup lang="ts">
import type { Item } from '@gde/contracts'

defineProps<{ item: Item }>()
const emit = defineEmits<{ view: []; edit: []; requestDelete: [] }>()
let startX = 0
let startY = 0
let dragging = false
let horizontalDrag = false
let suppressClick = false
const offset = ref(0)

function start(event: PointerEvent): void {
  if (event.pointerType !== 'touch' || !event.isPrimary) return
  startX = event.clientX
  startY = event.clientY
  dragging = true
  horizontalDrag = false
}

function move(event: PointerEvent): void {
  if (!dragging || event.pointerType !== 'touch') return
  const dx = event.clientX - startX
  const dy = event.clientY - startY
  if (!horizontalDrag) {
    if (Math.abs(dy) > 10 && Math.abs(dx) <= Math.abs(dy) * 1.5) {
      dragging = false
      return
    }
    if (Math.abs(dx) <= 10 || Math.abs(dx) <= Math.abs(dy) * 1.5) return
    horizontalDrag = true
    const card = event.currentTarget as HTMLElement
    card.setPointerCapture(event.pointerId)
  }
  event.preventDefault()
  offset.value = Math.max(-120, Math.min(120, dx))
}

function finish(event: PointerEvent): void {
  if (!dragging) return
  if (horizontalDrag) offset.value = Math.max(-120, Math.min(120, event.clientX - startX))
  dragging = false
  horizontalDrag = false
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
  horizontalDrag = false
  offset.value = 0
}

function open(): void {
  if (!suppressClick) emit('view')
}
</script>

<template>
  <article class="place-item-card" @pointerdown="start" @pointermove="move" @pointerup="finish" @pointercancel="cancel" @lostpointercapture="cancel">
    <div class="place-item-card__swipe" :class="{ 'place-item-card__swipe--delete': offset > 0, 'place-item-card__swipe--edit': offset < 0 }" aria-hidden="true">
      <svg v-if="offset > 0" viewBox="0 0 24 24" focusable="false"><path d="M4 7h16M10 11v6m4-6v6M5 7l1 14h12l1-14M9 7V4h6v3" /></svg>
      <svg v-else-if="offset < 0" viewBox="0 0 24 24" focusable="false"><path d="m14 5 5 5M4 20l4-.8L19 8a2.1 2.1 0 0 0-3-3L5 16l-1 4Z" /></svg>
    </div>
    <div class="place-item-card__face" :class="{ 'place-item-card__face--dragging': horizontalDrag }" :style="{ transform: `translateX(${offset}px)` }">
      <button class="place-item-card__open" type="button" @click="open">
        <ItemPhoto v-if="item.photoIds?.length" :item-id="item.id" :id="item.photoIds[0]!" :alt="`Фото вещи «${item.name}»`" />
        <span class="place-item-card__text"><strong>{{ item.name }}</strong><span v-if="item.details" class="place-item-card__description">{{ item.details }}</span></span>
      </button>
    </div>
  </article>
</template>

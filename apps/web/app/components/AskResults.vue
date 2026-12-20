<script setup lang="ts">
import type { AskMatch } from '@gde/contracts'

const props = defineProps<{ matches: AskMatch[]; loading?: boolean }>()
const possibleHeadingId = useId()
const exactMatches = computed(() => props.matches.filter((match) => match.confidence === 'exact'))
const possibleMatches = computed(() => props.matches.filter((match) => match.confidence === 'possible'))
</script>

<template>
  <p v-if="loading" class="empty-state" role="status">Ищу…</p>
  <p v-else-if="matches.length === 0" class="empty-state" role="status">Не нашлось</p>

  <div v-else class="stack">
    <article v-for="match in exactMatches" :key="match.place.id" class="result-card">
      <div class="result-heading">
        <div>
          <h2>{{ match.place.name }}</h2>
          <p>{{ match.place.location }}</p>
        </div>
        <NuxtLink :to="`/places/${match.place.id}`" class="text-link">Открыть коробку</NuxtLink>
      </div>
      <div v-if="match.photoIds.length" class="photo-grid">
        <PlacePhoto v-for="id in match.photoIds" :key="id" :id="id" :alt="`Фото коробки «${match.place.name}»`" />
      </div>
      <ul v-if="match.items.length" class="item-list">
        <li v-for="item in match.items" :key="item.id">
          <strong>{{ item.name }}</strong><span v-if="item.details"> — {{ item.details }}</span>
          <div v-if="item.photoIds?.length" class="item-photo-grid" aria-label="Фотографии вещи">
            <ItemPhoto v-for="id in item.photoIds" :key="id" :item-id="item.id" :id="id" :alt="`Фото вещи «${item.name}»`" />
          </div>
        </li>
      </ul>
    </article>

    <section v-if="possibleMatches.length" :aria-labelledby="possibleHeadingId" class="stack">
      <h2 :id="possibleHeadingId" class="section-heading">Возможно, здесь</h2>
      <article v-for="match in possibleMatches" :key="match.place.id" class="result-card">
        <div class="result-heading">
          <div>
            <h3>{{ match.place.name }}</h3>
            <p>{{ match.place.location }}</p>
          </div>
          <NuxtLink :to="`/places/${match.place.id}`" class="text-link">Открыть коробку</NuxtLink>
        </div>
        <div v-if="match.photoIds.length" class="photo-grid">
          <PlacePhoto v-for="id in match.photoIds" :key="id" :id="id" :alt="`Фото коробки «${match.place.name}»`" />
        </div>
        <ul v-if="match.items.length" class="item-list">
          <li v-for="item in match.items" :key="item.id">
            <strong>{{ item.name }}</strong><span v-if="item.details"> — {{ item.details }}</span>
            <div v-if="item.photoIds?.length" class="item-photo-grid" aria-label="Фотографии вещи">
              <ItemPhoto v-for="id in item.photoIds" :key="id" :item-id="item.id" :id="id" :alt="`Фото вещи «${item.name}»`" />
            </div>
          </li>
        </ul>
      </article>
    </section>
  </div>
</template>

<style scoped>
.item-photo-grid { display: flex; flex-wrap: wrap; gap: 0.4rem; margin-top: 0.5rem; }
.item-photo-grid :deep(.photo-frame) { width: 4.5rem; height: 4.5rem; margin: 0; }
.item-photo-grid :deep(img) { width: 100%; height: 100%; object-fit: cover; border-radius: 0.55rem; }
</style>

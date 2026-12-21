<template>
  <UApp>
    <div class="app-shell app-shell--web">
      <header v-if="$route.path !== '/token'" class="topbar">
        <div class="app-shell__identity">
          <NuxtLink to="/" class="brand">Где что лежит</NuxtLink>
          <ThemeToggle :state="appearance.state.value" @choose="appearance.choose" />
        </div>
        <nav aria-label="Главная навигация">
          <NuxtLink to="/" :aria-current="currentFor('/')">Поиск</NuxtLink>
          <NuxtLink to="/places" :aria-current="currentFor('/places')">Коробки</NuxtLink>
          <NuxtLink to="/assistant" :aria-current="currentFor('/assistant')">Помощник</NuxtLink>
        </nav>
      </header>
      <NuxtPage />
    </div>
  </UApp>
</template>
<script setup lang="ts">
const route = useRoute()
const appearance = useAppearance()

function currentFor(path: string): 'page' | 'location' | undefined {
  if (route.path === path) return 'page'
  return route.path.startsWith(`${path}/`) ? 'location' : undefined
}
</script>

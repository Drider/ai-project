<template>
  <UApp>
    <header v-if="$route.path !== '/token'" class="topbar">
      <NuxtLink to="/" class="brand">Где что лежит</NuxtLink>
      <nav aria-label="Главная навигация">
        <NuxtLink to="/">Поиск</NuxtLink>
        <NuxtLink to="/places">Коробки</NuxtLink>
        <NuxtLink to="/assistant">Помощник</NuxtLink>
      </nav>
    </header>
    <NuxtPage />
  </UApp>
</template>

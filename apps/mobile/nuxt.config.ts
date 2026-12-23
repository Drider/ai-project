export default defineNuxtConfig({
  ssr: false,
  app: { head: { link: [{ rel: 'icon', type: 'image/svg+xml', href: '/favicon.svg' }] } },
  modules: ['@nuxt/ui'],
  ui: { colorMode: false },
  css: ['~/assets/css/main.css'],
  devServer: { port: 3002 },
  routeRules: {
    '/api/**': { proxy: 'http://localhost:3000/api/**' },
  },
  runtimeConfig: {
    public: {
      apiBase: process.env.NUXT_PUBLIC_API_BASE ?? '',
    },
  },
  devtools: { enabled: false },
  compatibilityDate: '2026-12-15',
})

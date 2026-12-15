export default defineNuxtConfig({
  ssr: false,
  devServer: { port: 3001 },
  modules: ['@nuxt/ui'],
  ui: { colorMode: false },
  css: ['~/assets/css/main.css'],
  devtools: { enabled: false },
  compatibilityDate: '2026-12-15',
  runtimeConfig: {
    public: {
      apiBaseUrl: process.env.NUXT_PUBLIC_API_BASE_URL ?? '',
    },
  },
  routeRules: {
    '/api/**': { proxy: 'http://localhost:3000/api/**' },
  },
})

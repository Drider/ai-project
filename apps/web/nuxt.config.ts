export default defineNuxtConfig({
  ssr: false,
  app: {
    head: {
      link: [{ rel: 'icon', type: 'image/svg+xml', href: '/favicon.svg' }],
      style: [{
        innerHTML: ':root[data-theme="pipboy"], :root[data-theme="pipboy"] body { background-color: #041008; }',
      }],
      script: [{
        innerHTML: 'try { if (localStorage.getItem("gde-theme") === "pipboy") document.documentElement.dataset.theme = "pipboy" } catch {}',
      }],
    },
  },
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

import { defineConfig, type Plugin } from 'vite'
import react from '@vitejs/plugin-react'
import { fileURLToPath, URL } from 'node:url'
import { CONNECTION_ALLOWLIST } from './src/lib/packages/connections'

/**
 * The edition is chosen by Vite mode: `vite` / `vite build` make the
 * single-user desktop, `--mode pro` the multi-user Pro edition. `lib/edition.ts`
 * reads the same mode, so there is one switch and nothing to keep in step.
 *
 * The two have separate entry files, and this is what picks one: index.html
 * names the desktop's, and under Pro it is rewritten to `src/pro/main.tsx`. A
 * separate entry, rather than an `if` inside one, is what keeps every line of
 * Pro out of the desktop bundle by construction -- CI (`pr.yml`) greps the
 * desktop's built output for `/api/pro` and fails if it is there. The pre-paint theme script is pointed at the
 * local copy Pro keeps of the theme, since its settings live on the server.
 */
function edition(mode: string): Plugin {
  return {
    name: 'beanweb-edition',
    // `pre`: before Vite resolves the script tag into a bundled asset.
    transformIndexHtml: {
      order: 'pre',
      handler(html) {
        if (mode !== 'pro') return html
        const out = html
          .replace('/src/main.tsx', '/src/pro/main.tsx')
          .replace("'beanweb.settings.v1'", "'beanweb.pro.theme'")
        if (out.includes('"/src/main.tsx"') || !out.includes('/src/pro/main.tsx')) {
          throw new Error('beanweb-edition: could not find the entry script in index.html')
        }
        return out
      },
    },
  }
}

/**
 * `WITH_BEANCONTAINER=false npm run build:pro` leaves the Linux shell out of the
 * Pro build altogether. The Pro server's image takes a build argument of the
 * same name (docs/pro.md). A typo must not quietly mean yes.
 */
function withBeanContainer(): boolean {
  const v = process.env.WITH_BEANCONTAINER || 'true'
  if (v !== 'true' && v !== 'false') throw new Error(`WITH_BEANCONTAINER: expected true or false, got "${v}"`)
  return v === 'true'
}

export default defineConfig(({ mode }) => ({
  plugins: [react(), edition(mode)],
  // When this bundle was compiled, for About BeanWeb. Stamped once per
  // `vite build` (or per dev-server start), as an ISO string so the page
  // can render it in the reader's own zone and clock format.
  define: {
    __BUILD_TIME__: JSON.stringify(new Date().toISOString()),
    __BEANCONTAINER__: JSON.stringify(withBeanContainer()),
  },
  resolve: {
    alias: { '@': fileURLToPath(new URL('./src', import.meta.url)) },
  },
  build: { target: 'es2022', outDir: mode === 'pro' ? 'dist-pro' : 'dist' },
  // As nginx sends it, so what it blocks is found here first.
  preview: { headers: { 'Connection-Allowlist': CONNECTION_ALLOWLIST } },
  server: {
    headers: { 'Connection-Allowlist': CONNECTION_ALLOWLIST },
    // Coffee Shop (src/lib/packages/coffeeshop.ts) fetches this path as
    // same-origin, the way it is once nginx reverse-proxies it in
    // production (deploy/nginx/). In dev there is no nginx, so this
    // proxy stands in for it: run the backend with `npm start` in
    // coffeeshop/ (defaults to :8080) and `npm run dev` here talks to it
    // without any source change.
    proxy: {
      '/api/coffeeshop': {
        target: process.env.STORE_URL ?? 'http://localhost:8080',
        changeOrigin: true,
      },
      // The Pro edition's server (proserver/, `npm run dev` there, :8090).
      // Not `changeOrigin`: the server checks the Origin of every write
      // against the address the browser is actually on.
      '/api/pro': {
        target: process.env.PRO_URL ?? 'http://localhost:8090',
        // BeanContainer's shell is a WebSocket.
        ws: true,
      },
    },
  },
}))

import { defineConfig, mergeConfig } from 'vitest/config'
import viteConfig from './vite.config.ts'

// Merged with the app's Vite config so tests resolve the '@' alias exactly the
// way the build does, rather than duplicating it here and letting it drift.
// The app config is a function of the mode (the edition); tests run as the
// desktop and import Pro's modules directly where they test them.
export default defineConfig((env) =>
  mergeConfig(
    viteConfig(env),
    defineConfig({
      test: {
        environment: 'jsdom',
        setupFiles: ['./tests/setup.ts'],
        include: ['tests/**/*.test.{ts,tsx}'],
        restoreMocks: true,
        // Vitest empties every stylesheet, one imported as text included, and
        // a package's page is made of those.
        css: { include: [/\.css\?raw$/] },
      },
    }),
  ),
)

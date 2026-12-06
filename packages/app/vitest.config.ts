import { defineConfig } from "vitest/config"
import { solidUniversal } from "@solo/solid/vite"

export default defineConfig({
  plugins: [solidUniversal()],
  test: {
    include: ["**/*.test.{ts,tsx}"],
    exclude: ["node_modules/**", "dist/**"],
    passWithNoTests: true,
    server: {
      deps: {
        inline: [/@solo\/solid/, /solid-js/, /@solidjs\//],
      },
    },
  },
})

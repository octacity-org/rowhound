import { builtinModules } from "node:module"
import { defineConfig } from "vite"
import { solidUniversal } from "@solo/solid/vite"

const workerBuiltins = [
  /^node:/,
  /^bun:/,
  ...builtinModules,
]

export default defineConfig({
  plugins: [solidUniversal()],
  worker: {
    format: "es",
    rollupOptions: {
      external: workerBuiltins,
    },
  },
  build: {
    ssr: "index.tsx",
    outDir: "dist",
    target: "node20",
  },
})

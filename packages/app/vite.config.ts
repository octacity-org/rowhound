import { builtinModules } from "node:module"
import { defineConfig } from "vite"
import { solidUniversal } from "@solo/solid/vite"
import { zovaNativePath } from "./zova-native.ts"

const workerBuiltins = [
  /^node:/,
  /^bun:/,
  ...builtinModules,
]

export default defineConfig({
  plugins: [solidUniversal(), zovaNativePath("app")],
  worker: {
    format: "es",
    plugins: () => [zovaNativePath("worker")],
    rollupOptions: {
      external: workerBuiltins,
    },
  },
  // Solo's plugin only applies to bundled code: left external, Bun would load Solid's
  // server build and Solo would not know the app identifier.
  ssr: {
    noExternal: [/@solo\/solid/, /solid-js/, /@solidjs\//],
  },
  build: {
    ssr: "index.tsx",
    outDir: "dist",
    target: "node20",
  },
})

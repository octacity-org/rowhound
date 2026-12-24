import { builtinModules } from "node:module"
import { fileURLToPath } from "node:url"
import { defineConfig } from "vite"
import { solidUniversal } from "@solo/solid/vite"
import { zovaNativePath } from "./zova-native.ts"

const workerBuiltins = [
  /^node:/,
  /^bun:/,
  ...builtinModules,
]

/** What a normal build runs to answer `ssh`. A package's executable does it itself. */
const askpassScript =
  process.env.ROWHOUND_PACKAGE === "1"
    ? ""
    : fileURLToPath(new URL("../driver-api/src/askpass.ts", import.meta.url))

export default defineConfig({
  define: { "process.env.ROWHOUND_ASKPASS_SCRIPT": JSON.stringify(askpassScript) },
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

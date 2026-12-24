import { builtinModules } from "node:module"
import { fileURLToPath } from "node:url"
import { defineConfig } from "vite"
import { solidUniversal } from "@solo/solid/vite"
import { duckdbNativePath } from "./duckdb-native.ts"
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
  plugins: [solidUniversal(), zovaNativePath("app"), duckdbNativePath("app")],
  worker: {
    format: "es",
    plugins: () => [zovaNativePath("worker"), duckdbNativePath("worker")],
    rollupOptions: {
      external: workerBuiltins,
      // An inlined Worker cannot load a second file.
      output: { inlineDynamicImports: true },
    },
  },
  // Solo's plugin only applies to bundled code: left external, Bun would load Solid's
  // server build and Solo would not know the app identifier. DuckDB's package belongs to its
  // driver, so Bun would not find it from here.
  ssr: {
    noExternal: [/@solo\/solid/, /solid-js/, /@solidjs\//, /@duckdb\//],
  },
  build: {
    ssr: "index.tsx",
    outDir: "dist",
    target: "node20",
  },
})

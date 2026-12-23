import { builtinModules } from "node:module"
import { zovaNativePath } from "../../packages/app/zova-native.ts"

// The parts of packages/app/vite.config.ts that concern database Workers, without Solo.
export default {
  root: import.meta.dirname,
  plugins: [zovaNativePath("app")],
  worker: {
    format: "es",
    plugins: () => [zovaNativePath("worker")],
    rollupOptions: { external: [/^node:/, /^bun:/, ...builtinModules] },
  },
  ssr: { noExternal: true, external: ["bun:sqlite"] },
  build: { ssr: "checks.ts", outDir: "dist", emptyOutDir: true, target: "node20" },
}

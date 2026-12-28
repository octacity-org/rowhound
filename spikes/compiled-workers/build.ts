// Compiles checks.ts and Rowhound's three driver Workers into one executable in dist/.
import { fileURLToPath } from "node:url"
import { $ } from "bun"

const app = fileURLToPath(new URL("../../packages/app", import.meta.url))
process.chdir(import.meta.dir)
await $`bunx vite build --config ${import.meta.dir}/vite.config.ts`
  .cwd(app)
  .env({ ...process.env, ROWHOUND_PACKAGE: "1" })
const entries = process.platform === "darwin" ? ["boot.js", "dist/checks.js"] : ["dist/checks.js"]
await $`bun build ${entries} --compile --trim --minify --outfile dist/checks`

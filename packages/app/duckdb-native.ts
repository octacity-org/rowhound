import { createRequire } from "node:module"
import { fileURLToPath } from "node:url"
import type { Plugin } from "vite"
import { samePath } from "./zova-native.ts"

const driver = new URL("../driver-duckdb/src/", import.meta.url)
const nativeModule = fileURLToPath(new URL("native.ts", driver))
const bindingsModule = fileURLToPath(new URL("bindings.ts", driver))
const NPM_BINDINGS = `require("@duckdb/node-bindings")`

/** Set by scripts/package.ts, whose build goes into a compiled executable. */
const packaging = process.env.ROWHOUND_PACKAGE === "1"

/**
 * Tells driver-duckdb where DuckDB's native addon is, for the reasons in zova-native.ts.
 *
 * - A normal build uses the addon's full path. npm puts DuckDB's library beside it.
 * - A package build embeds only the addon, which is small. The library is over 60 MB, so the
 *   driver looks for the one that the user installed.
 */
export function duckdbNativePath(target: "app" | "worker"): Plugin {
  const require = createRequire(createRequire(nativeModule).resolve("@duckdb/node-bindings"))
  let addonPath: string | undefined
  return {
    name: "rowhound:duckdb-native-path",
    enforce: "pre",
    resolveId(id) {
      // DuckDB's own JavaScript loads the addon as soon as it is imported.
      if (id === "@duckdb/node-bindings") return bindingsModule
      return id === addonPath ? { id, external: true } : null
    },
    transform(code, id) {
      if (!samePath(id, nativeModule)) return
      if (!code.includes(NPM_BINDINGS)) this.error(`driver-duckdb no longer has ${NPM_BINDINGS}`)
      addonPath = require.resolve(
        `@duckdb/node-bindings-${process.platform}-${process.arch}/duckdb.node`,
      )
      if (!packaging) {
        return code.replace(NPM_BINDINGS, `require(${JSON.stringify(addonPath)})`)
      }
      // `bun build --compile` would embed the library with this.
      const located = code.replace(NPM_BINDINGS, "undefined")
      if (target === "worker") return located
      return `import duckdbAddon from ${JSON.stringify(addonPath)} with { type: "file" }
Bun.env.ROWHOUND_DUCKDB_ADDON = duckdbAddon
${located}`
    },
  }
}

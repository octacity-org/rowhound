import { createRequire } from "node:module"
import { resolve } from "node:path"
import { fileURLToPath } from "node:url"
import type { Plugin } from "vite"

const driverZovaNative = new URL("../driver-zova/src/native.ts", import.meta.url)
const driverZovaNativePath = resolve(fileURLToPath(driverZovaNative))

/** Vite's module paths have forward slashes on Windows, and Node's have backslashes. */
export function samePath(a: string, b: string): boolean {
  const left = resolve(a)
  const right = resolve(b)
  return process.platform === "win32" ? left.toLowerCase() === right.toLowerCase() : left === right
}

/** Set by scripts/package.ts, whose build goes into a compiled executable. */
const packaging = process.env.ROWHOUND_PACKAGE === "1"

/**
 * Tells driver-zova where Zova's native addon is. The inlined Worker runs from a `blob:` URL, so
 * Bun can neither look the addon up by name nor see it when it compiles an executable.
 *
 * - A normal build uses the addon's full path, so it runs only from this checkout.
 * - A package build embeds the addon as a file. The app passes the embedded file's path to its
 *   Workers in the environment, which they copy when they start. It uses `Bun.env`, because
 *   Vite replaces `process.env` in a Worker's code.
 */
export function zovaNativePath(target: "app" | "worker"): Plugin {
  const require = createRequire(driverZovaNative)
  let addonPath: string | undefined
  return {
    name: "rowhound:zova-native-path",
    enforce: "pre",
    resolveId(id) {
      return id === addonPath ? { id, external: true } : null
    },
    transform(code, id) {
      if (!samePath(id, driverZovaNativePath)) return
      const located = code.replace(/require\("(zova-db-[^"]+)"\)/g, (call, addon: string) => {
        try {
          addonPath = require.resolve(addon)
        } catch {
          return call // Another platform's addon, which is not installed here.
        }
        return packaging
          ? "require(Bun.env.ROWHOUND_ZOVA_ADDON)"
          : `require(${JSON.stringify(addonPath)})`
      })
      if (!packaging || target === "worker") return located
      if (!addonPath) this.error("Zova's native addon for this platform is not installed")
      return `import zovaAddon from ${JSON.stringify(addonPath)} with { type: "file" }
Bun.env.ROWHOUND_ZOVA_ADDON = zovaAddon
${located}`
    },
  }
}

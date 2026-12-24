import type * as DuckDbBinding from "@duckdb/node-bindings"
import { loadedDuckDb } from "./native.ts"

type Binding = typeof DuckDbBinding

/**
 * Takes the place of `@duckdb/node-bindings` in the built app. DuckDB's JavaScript reads that
 * package while the app starts, when the library may be missing or not needed. This passes on what
 * `loadDuckDb` has loaded, and until then only has what DuckDB's JavaScript reads that early.
 */
export default new Proxy({} as Binding, {
  get(_target, name) {
    const binding = loadedDuckDb()
    if (binding) return binding[name as keyof Binding]
    // The same on every platform that DuckDB supports.
    if (name === "sizeof_bool") return 1
    if (typeof name === "string" && /^[A-Z]/.test(name)) return laterEnum(name as keyof Binding)
  },
})

/** An enum that DuckDB's JavaScript keeps from the start, but only looks into later. */
const laterEnum = (name: keyof Binding) =>
  new Proxy({}, { get: (_target, member) => Reflect.get(loadedDuckDb()?.[name] ?? {}, member) })

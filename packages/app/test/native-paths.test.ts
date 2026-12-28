import { expect, test } from "bun:test"
import { fileURLToPath } from "node:url"
import type { Plugin } from "vite"
import { duckdbNativePath } from "../duckdb-native.ts"
import { zovaNativePath } from "../zova-native.ts"

// Vite's module paths have forward slashes, also on Windows. The extra "./" makes the text of the
// two paths differ on the other platforms too.
const plugins: [string, Plugin, string][] = [
  ["driver-duckdb", duckdbNativePath("app"), `require("@duckdb/node-bindings")`],
  ["driver-zova", zovaNativePath("app"), `require("zova-db-${process.platform}-${process.arch}")`],
]

test.each(plugins)("finds the native module of %s when Vite writes its path differently", (driver, plugin, code) => {
  const file = fileURLToPath(new URL(`../../${driver}/src/native.ts`, import.meta.url))
  const id = file.replaceAll("\\", "/").replace("/src/", "/./src/")
  const transform = plugin.transform as unknown as (this: unknown, code: string, id: string) => unknown
  expect(transform.call({}, code, id)).toBeString()
})

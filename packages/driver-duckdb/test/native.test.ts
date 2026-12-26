import { afterEach, expect, test } from "bun:test"
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { installedLibraries, LIBRARY_NAMES, loadWithLibrary } from "../src/native.ts"

const bindings = createRequire(import.meta.resolve("@duckdb/node-bindings"))
const addon = bindings.resolve(`@duckdb/node-bindings-${process.platform}-${process.arch}/duckdb.node`)
const libraryName = LIBRARY_NAMES[process.platform]!
const library = join(dirname(addon), libraryName)

const folders: string[] = []
function temporaryFolder() {
  const folder = mkdtempSync(join(tmpdir(), "rowhound-duckdb-native-"))
  folders.push(folder)
  return folder
}
afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true })
})

test("finds what DuckDB's installer puts in the home folder, newest version first", () => {
  const home = temporaryFolder()
  for (const version of ["1.5.6", "2.0.1", "2.10.0"]) {
    const folder = join(home, ".duckdb/lib", version, "release_osx_arm64")
    mkdirSync(folder, { recursive: true })
    writeFileSync(join(folder, "libduckdb.dylib"), "")
  }
  const found = installedLibraries({ platform: "darwin", home })
  expect(found.filter((path) => path.startsWith(home))).toEqual([
    join(home, ".duckdb/lib/2.10.0/release_osx_arm64/libduckdb.dylib"),
    join(home, ".duckdb/lib/2.0.1/release_osx_arm64/libduckdb.dylib"),
  ])

  const localAppData = temporaryFolder()
  const windows = join(localAppData, "duckdb/lib/2.0.1/release_windows_amd64")
  mkdirSync(windows, { recursive: true })
  writeFileSync(join(windows, "duckdb.dll"), "")
  expect(installedLibraries({ platform: "win32", home, localAppData })).toEqual([
    join(windows, "duckdb.dll"),
  ])
})

test("names a library that does not load", () => {
  const folder = temporaryFolder()
  const broken = join(temporaryFolder(), libraryName)
  writeFileSync(broken, "not a library")
  // Another process, because Linux reuses a library of the same name that this one has loaded.
  const script = `
    const { loadWithLibrary } = await import("./src/native.ts")
    try {
      loadWithLibrary(${JSON.stringify(addon)}, [${JSON.stringify(broken)}], ${JSON.stringify(folder)})
      console.log("null")
    } catch ({ kind, message }) {
      console.log(JSON.stringify({ kind, message }))
    }`
  const run = Bun.spawnSync([process.execPath, "-e", script], { cwd: join(import.meta.dir, "..") })
  expect(run.stderr.toString()).toBe("")
  expect(JSON.parse(run.stdout.toString())).toEqual({
    kind: "other",
    message: expect.stringContaining(`${broken} did not load`),
  })
})

test("loads a library that is installed away from the addon, and keeps one prepared folder", () => {
  const folder = temporaryFolder()
  const elsewhere = temporaryFolder()
  const installed = join(elsewhere, libraryName)
  if (process.platform === "win32") copyFileSync(library, installed)
  else symlinkSync(library, installed)

  expect(loadWithLibrary(addon, [installed], folder).library_version()).toStartWith("v2.")
  expect(loadWithLibrary(addon, [installed], folder).library_version()).toStartWith("v2.")
  expect(readdirSync(folder)).toHaveLength(1)
})

test("says how to install DuckDB when its library is missing", () => {
  const folder = temporaryFolder()
  expect(() => loadWithLibrary(addon, [], folder)).toThrow(
    expect.objectContaining({
      kind: "other",
      message: expect.stringMatching(/^DuckDB is not installed\..*DUCKDB_INSTALL/s),
    }),
  )
})

test("DuckDB's JavaScript can start before the library is loaded, as in the built app", () => {
  // Another process, because this one may have loaded the package already.
  const script = `
    Bun.plugin({
      name: "bindings",
      setup: (build) =>
        build.onResolve({ filter: /^@duckdb\\/node-bindings$/ }, ({ importer }) =>
          importer.includes("node-api") ? { path: "${join(import.meta.dir, "../src/bindings.ts")}" } : undefined),
    })
    await import("@duckdb/node-api")
    const { loadDuckDb, loadedDuckDb } = await import("./src/native.ts")
    if (loadedDuckDb()) throw new Error("loaded too early")
    const { duckdbDriver } = await import("./src/index.ts")
    const path = ${JSON.stringify(join(temporaryFolder(), "test.duckdb"))}
    await duckdbDriver.createDatabase(path)
    const session = await duckdbDriver.connect({ path }, {}, { readOnly: false })
    if (loadDuckDb().sizeof_bool !== 1) throw new Error("bool is not one byte")
    await session.execute("CREATE TABLE t AS SELECT true AS ok").rowsAffected()
    const rows = await session.execute("SELECT ok FROM t").fetch(10)
    await session.close()
    console.log(JSON.stringify(rows))`
  const run = Bun.spawnSync([process.execPath, "-e", script], { cwd: join(import.meta.dir, "..") })
  expect(run.stderr.toString()).toBe("")
  expect(run.stdout.toString().trim()).toBe('[[{"kind":"boolean","value":true}]]')
})

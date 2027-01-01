import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Session } from "@rowhound/driver-api"
import { loadZovaNative } from "../src/native.ts"
import { zovaDriver } from "../src/index.ts"
import { zovaCall, type ZovaCall } from "../src/tools.ts"

const bytes = (text: string) => new TextEncoder().encode(text)
const hex = (text: string) => Buffer.from(text).toString("hex")

let dir: string
let path: string
let sessions: Session[]

async function open(options: { readOnly?: boolean } = {}): Promise<{ session: Session; call: ZovaCall }> {
  const readOnly = options.readOnly ?? false
  const session = await zovaDriver.connect({ path, readOnly: String(readOnly) }, {}, { readOnly })
  sessions.push(session)
  return { session, call: zovaCall((name, text) => session.extras![name]!.run(text)) }
}

const failure = (run: Promise<unknown>) => run.then(() => "nothing failed", (error) => error.message as string)

/** Changes the database the way another program would. */
function withDatabase(run: (db: any) => void) {
  const db = loadZovaNative().NativeDatabase.open(path)
  try {
    run(db)
  } finally {
    db.close()
  }
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "rowhound-zova-tools-"))
  path = join(dir, "main.zova")
  loadZovaNative().NativeDatabase.create(path).close()
  sessions = []
})

afterEach(async () => {
  for (const session of sessions) await session.close()
  rmSync(dir, { recursive: true, force: true })
})

describe("store files", () => {
  test("moves data into a store file, detaches it and attaches it again", async () => {
    withDatabase((db) => db.putObject(bytes("hello")))
    const reader = await open({ readOnly: true })
    expect(await reader.call("stores", {})).toEqual({ stores: [], inMain: ["object"] })

    const first = await open()
    const file = join(dir, "objects.zova")
    expect(await first.call("splitStore", { role: "object", path: file })).toMatchObject({ objects: 1n })
    expect(await reader.call("stores", {})).toEqual({
      stores: [{ role: "object", name: "default", path: file, schema: "object_store", missing: false }],
      inMain: [],
    })
    // The sidebar lists the store's schema on a session that was open before.
    expect(await reader.session.introspect.schemas()).toContain("object_store")

    await reader.session.close()
    await first.call("detachStore", { role: "object", name: "default" })
    await first.session.close()
    expect(existsSync(file)).toBe(true)

    const second = await open()
    expect((await second.call("stores", {})).stores).toEqual([])
    await second.call("attachStore", { role: "object", path: file, name: "pictures" })
    expect((await second.call("stores", {})).stores).toMatchObject([
      { name: "pictures", schema: "object_store_pictures" },
    ])
  })

  test("makes a new store file, and says why one cannot be added", async () => {
    const { call } = await open()
    const file = join(dir, "vectors.zova")
    await call("createStore", { role: "vector", path: file })
    expect((await call("stores", {})).stores).toMatchObject([{ role: "vector", path: file }])
    expect(await failure(call("createStore", { role: "vector", path: join(dir, "other.zova") }))).toBe(
      "There is already a vector store named default.",
    )
    // It leaves no file behind.
    expect(existsSync(join(dir, "other.zova"))).toBe(false)
    expect(await failure(call("createStore", { role: "vector", path: file, name: "more" }))).toBe(
      `A file already exists at ${file}`,
    )
    expect(await failure(call("createStore", { role: "graph", path: join(dir, "graphs.db") }))).toBe(
      "The name of a store file must end in .zova",
    )
    expect(await failure(call("createStore", { role: "graph", path: join(dir, "g.zova"), name: "My graphs" }))).toBe(
      "A store's name has up to 32 characters, starts with a letter a–z, and has only a–z, 0–9 and _.",
    )
  })

  test("refuses to add a first store while the main file has data of its kind", async () => {
    withDatabase((db) => db.putObject(bytes("hello")))
    const { call } = await open()
    const file = join(dir, "objects.zova")
    expect(await failure(call("createStore", { role: "object", path: file }))).toBe(
      "The main file holds object data. Move it into a store file first.",
    )
    expect(existsSync(file)).toBe(false)
  })

  test("a backup names the store files that it leaves out", async () => {
    withDatabase((db) => {
      db.putObject(bytes("hello"))
      db.splitStore("object", join(dir, "objects.zova"))
    })
    const { session } = await open({ readOnly: true })
    const backup = (contents: "all" | "structure", scope?: { schema: string }) =>
      session.backup!({ destinationPath: join(dir, "out.sql"), contents, scope }, {
        onProgress() {},
        signal: new AbortController().signal,
      })
    expect(await backup("all")).toEqual({
      warnings: [
        `The data in the object store "default" is not in the backup, because it is in a file of its own: ${join(dir, "objects.zova")}`,
      ],
    })
    expect(await backup("structure")).toEqual({ warnings: [] })
  })
})

test("a read-only session refuses changes, and an unknown tool is an error", async () => {
  const { call } = await open({ readOnly: true })
  expect(await failure(call("createStore", { role: "object", path: join(dir, "o.zova") }))).toBe(
    "This connection is read-only.",
  )
  expect(await failure((call as any)("constructor", {}))).toBe("Unknown Zova tool: constructor")
})

describe("objects", () => {
  test("are listed in pages, read in part, and copied from and to files", async () => {
    const reader = await open({ readOnly: true })
    expect(await reader.call("objects", { store: null, limit: 10 })).toEqual({ objects: [], more: false, count: 0 })
    const { call } = await open()
    const source = join(dir, "source.bin")
    const content = new Uint8Array(2_500_000).map((_, index) => (index * 7919) >> 3)
    writeFileSync(source, content)
    const id = await call("importObject", { store: null, path: source })
    withDatabase((db) => {
      db.putObject(bytes("a"))
      db.putObject(bytes("b"))
    })

    const first = await reader.call("objects", { store: null, limit: 2 })
    expect(first).toMatchObject({ more: true, count: 3 })
    const second = await reader.call("objects", { store: null, limit: 2, after: first.objects[1]!.id })
    expect(second.more).toBe(false)
    const all = [...first.objects, ...second.objects]
    expect(all.map(({ size }) => size).sort()).toEqual([1, 1, content.length])

    const shown = await reader.call("object", { store: null, id, limit: 5 })
    expect(shown).toMatchObject({ id, size: content.length, bytes: content.slice(0, 5) })
    expect(await reader.call("object", { store: null, id: "00".repeat(32), limit: 5 })).toBeNull()
    expect(await failure(reader.call("object", { store: null, id: "zz", limit: 5 }))).toBe(
      "An object's id has 64 hexadecimal digits.",
    )

    const copy = join(dir, "copy.bin")
    await reader.call("exportObject", { store: null, id, path: copy })
    expect(readFileSync(copy).equals(Buffer.from(content))).toBe(true)

    await call("deleteObject", { store: null, id })
    expect((await reader.call("objects", { store: null, limit: 10 })).count).toBe(2)
  })

  test("are found in a named store", async () => {
    const { call } = await open()
    await call("createStore", { role: "object", path: join(dir, "o.zova"), name: "pictures" })
    const source = join(dir, "source.txt")
    writeFileSync(source, "hello")
    const id = await call("importObject", { store: "pictures", path: source })
    expect((await call("objects", { store: "pictures", limit: 10 })).objects).toMatchObject([{ id, size: 5 }])
    expect(await failure(call("objects", { store: "gone", limit: 10 }))).toBe(
      "This database has no object store named gone.",
    )
  })
})

describe("key-value data", () => {
  test("is listed by namespace, filtered by the start of a key, changed and deleted", async () => {
    const reader = await open({ readOnly: true })
    expect(await reader.call("namespaces", {})).toEqual([])
    const { call } = await open()
    for (const [namespace, key, value] of [
      ["app", "user:1", "Ada"],
      ["app", "user:2", "Bo"],
      ["app", "version", "3"],
      ["cache", "", ""],
    ] as const) {
      await call("putValue", { namespace: hex(namespace), key: hex(key), value: hex(value) })
    }
    expect(await reader.call("namespaces", {})).toEqual([
      { namespace: bytes("app"), entries: 3, bytes: 6 },
      { namespace: bytes("cache"), entries: 1, bytes: 0 },
    ])
    const page = (args: object) => reader.call("entries", { namespace: hex("app"), limit: 2, ...args })
    const first = await page({})
    expect(first).toEqual({
      entries: [
        { key: bytes("user:1"), size: 3, start: bytes("Ada") },
        { key: bytes("user:2"), size: 2, start: bytes("Bo") },
      ],
      more: true,
    })
    expect(await page({ after: hex("user:2") })).toMatchObject({ entries: [{ key: bytes("version") }], more: false })
    expect(await page({ prefix: hex("user:"), after: hex("user:1") })).toMatchObject({
      entries: [{ key: bytes("user:2") }],
      more: false,
    })
    expect(await page({ prefix: "ffff" })).toEqual({ entries: [], more: false })

    await call("putValue", { namespace: hex("app"), key: hex("version"), value: "00ff" })
    expect(await reader.call("value", { namespace: hex("app"), key: hex("version"), limit: 1 })).toEqual({
      size: 2,
      bytes: new Uint8Array([0]),
    })
    await call("deleteValue", { namespace: hex("app"), key: hex("version") })
    expect(await reader.call("value", { namespace: hex("app"), key: hex("version"), limit: 1 })).toBeNull()
    await call("clearNamespace", { namespace: hex("app") })
    expect((await reader.call("namespaces", {})).length).toBe(1)
  })
})

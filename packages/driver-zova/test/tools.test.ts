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

describe("vectors", () => {
  test("are listed, changed and searched in each element type", async () => {
    const reader = await open({ readOnly: true })
    expect(await reader.call("collections", { store: null })).toEqual([])
    const { call } = await open()
    const at = { store: null }
    for (const elementType of ["f32", "f16", "i8"] as const) {
      const collection = `by ${elementType}'s`
      const there = { ...at, collection }
      await call("createCollection", { ...there, dimensions: 2, metric: "l2", elementType })
      await call("putVector", { ...there, id: "a'1", values: [1, 2] })
      await call("putVector", { ...there, id: "b", values: [4, 6] })
      await call("putVector", { ...there, id: "c", values: [100, 100] })
      expect(await reader.call("vector", { ...there, id: "a'1" })).toEqual([1, 2])
      expect(await reader.call("vector", { ...there, id: "gone" })).toBeNull()
      expect(await reader.call("vectors", { ...there, limit: 2 })).toEqual({ ids: ["a'1", "b"], more: true })
      expect(await reader.call("vectors", { ...there, after: "b", limit: 2 })).toEqual({ ids: ["c"], more: false })
      expect(await reader.call("searchVectors", { ...there, values: [1, 2], limit: 2 })).toEqual([
        { id: "a'1", distance: 0 },
        { id: "b", distance: 5 },
      ])
      expect(await reader.call("searchVectors", { ...there, near: "a'1", limit: 5, maxDistance: 6 })).toEqual([
        { id: "b", distance: 5 },
      ])
      expect(await failure(call("putVector", { ...there, id: "d", values: [1] }))).toBe(
        "The vectors of this collection have 2 numbers, not 1.",
      )
      await call("deleteVector", { ...there, id: "b" })
    }
    expect((await reader.call("collections", at)).map(({ name, count }) => [name, count])).toEqual([
      ["by f16's", 2],
      ["by f32's", 2],
      ["by i8's", 2],
    ])
    expect(await failure(call("putVector", { ...at, collection: "by i8's", id: "d", values: [1, 200] }))).toBe(
      "This collection holds whole numbers from -128 to 127.",
    )
    expect(await reader.call("vector", { ...at, collection: "by f16's", id: "c" })).toEqual([100, 100])
    await call("putVector", { ...at, collection: "by f32's", id: "x", values: [0.1, 1e-7] })
    expect(await reader.call("vector", { ...at, collection: "by f32's", id: "x" })).toEqual([0.1, 1e-7])
    await call("deleteCollection", { ...at, collection: "by i8's" })
    expect((await reader.call("collections", at)).length).toBe(2)
  })
})

describe("graphs", () => {
  test("are listed, changed and read from a store", async () => {
    const reader = await open({ readOnly: true })
    expect(await reader.call("graphs", { store: null })).toEqual([])
    const { call } = await open()
    await call("createStore", { role: "graph", path: join(dir, "g.zova") })
    const graph = { store: "default", graph: "people" }
    await call("createGraph", graph)
    expect(await failure(call("createGraph", { ...graph, graph: "my people" }))).toBe(
      'The name of a graph has only the letters A–Z and a–z, digits, and . _ : -, unlike "my people".',
    )
    await call("putNode", { ...graph, node: "ada", kind: "person", targetType: "none" })
    await call("putNode", { ...graph, node: "bo", kind: "person", targetType: "external", targetNamespace: "web", targetRef: "bo" })
    await call("putNode", { ...graph, node: "cy", kind: "cat", targetType: "none" })
    await call("putEdge", { ...graph, from: "ada", type: "knows", to: "bo" })
    await call("putEdge", { ...graph, from: "bo", type: "feeds", to: "cy" })
    expect(await reader.call("graphs", { store: "default" })).toEqual([{ name: "people", nodes: 3, edges: 2 }])
    expect(await reader.call("nodes", { ...graph, limit: 2 })).toEqual({
      nodes: [
        { id: "ada", kind: "person" },
        { id: "bo", kind: "person" },
      ],
      more: true,
    })
    expect(await reader.call("nodes", { ...graph, after: "bo", limit: 2 })).toEqual({
      nodes: [{ id: "cy", kind: "cat" }],
      more: false,
    })
    expect(await reader.call("node", { ...graph, node: "bo", limit: 5 })).toEqual({
      kind: "person",
      targetType: "external",
      targetNamespace: "web",
      targetRef: "bo",
      outgoing: [{ node: "cy", kind: "cat", type: "feeds" }],
      incoming: [{ node: "ada", kind: "person", type: "knows" }],
    })
    expect(await reader.call("node", { ...graph, node: "gone", limit: 5 })).toBeNull()
    expect(await reader.call("graph", { ...graph, nodes: 10, edges: 10 })).toEqual({
      nodes: [
        { id: "ada", kind: "person" },
        { id: "bo", kind: "person" },
        { id: "cy", kind: "cat" },
      ],
      edges: [
        { from: "ada", type: "knows", to: "bo" },
        { from: "bo", type: "feeds", to: "cy" },
      ],
      more: false,
    })
    // Edges to nodes that are not in it are left out.
    expect(await reader.call("graph", { ...graph, nodes: 2, edges: 10 })).toMatchObject({
      edges: [{ from: "ada", to: "bo" }],
      more: true,
    })
    await call("deleteEdge", { ...graph, from: "ada", type: "knows", to: "bo" })
    await call("deleteNode", { ...graph, node: "cy" })
    expect(await reader.call("graphs", { store: "default" })).toEqual([{ name: "people", nodes: 2, edges: 0 }])
    await call("deleteGraph", graph)
    expect(await reader.call("graphs", { store: "default" })).toEqual([])
  })
})

describe("change tracking", () => {
  const limits = { keys: 1000, bytes: 1_000_000 }

  test("keeps the changes of a table for its consumers", async () => {
    const reader = await open({ readOnly: true })
    withDatabase((db) => db.exec("CREATE TABLE t (id INTEGER PRIMARY KEY, x TEXT); CREATE TABLE \"it's\" (x); INSERT INTO t VALUES (1, 'a'), (2, 'b')"))
    expect(await reader.call("trackedTables", {})).toEqual({ tracked: [], untracked: ["it's", "t"] })
    const { call } = await open()
    await call("trackTable", { table: "t", ...limits })
    expect(await reader.call("trackedTables", {})).toMatchObject({
      tracked: [{ name: "t", dropped: false, head: 0, budgets: limits, consumers: [] }],
      untracked: ["it's"],
    })
    expect(await failure(call("addConsumer", { table: "t", consumer: "_zova_x" }))).toBe(
      "The name of a consumer cannot start with _zova_.",
    )
    await call("addConsumer", { table: "t", consumer: "copy" })
    withDatabase((db) => db.exec("UPDATE t SET x = 'z' WHERE id = 1; DELETE FROM t WHERE id = 2; INSERT INTO t VALUES (3, NULL)"))

    const first = await reader.call("changes", { table: "t", consumer: "copy", limit: 2 })
    expect(first).toMatchObject({
      columns: ["id", "x"],
      entries: [
        { revision: 1, key: [1n], row: [1n, "z"], deleted: false },
        { revision: 2, key: [2n], deleted: true },
      ],
      upTo: 2,
      head: 3,
      more: true,
    })
    const second = await reader.call("changes", { table: "t", consumer: "copy", limit: 2, after: first.cursor })
    expect(second).toMatchObject({ entries: [{ revision: 3, row: [3n, null] }], more: false })
    await call("acknowledge", { table: "t", consumer: "copy", revision: 2 })
    expect((await reader.call("trackedTables", {})).tracked[0]!.consumers).toMatchObject([{ name: "copy", revision: 2, lag: 1 }])

    await call("setTrackingLimits", { table: "t", keys: 500, bytes: 1_000_000 })
    await call("cleanUpTracking", { table: "t" })
    await call("resetTracking", { table: "t" })
    expect((await reader.call("trackedTables", {})).tracked[0]).toMatchObject({
      budgets: { keys: 500 },
      consumers: [{ stale: true }],
    })
    await call("removeConsumer", { table: "t", consumer: "copy" })
    await call("untrackTable", { table: "t" })
    expect((await reader.call("trackedTables", {})).tracked).toEqual([])
  })

  test("is listed after a table is renamed or dropped", async () => {
    const { call } = await open()
    withDatabase((db) => db.exec("CREATE TABLE a (id INTEGER PRIMARY KEY); CREATE TABLE b (id INTEGER PRIMARY KEY)"))
    await call("trackTable", { table: "a", ...limits })
    await call("trackTable", { table: "b", ...limits })
    withDatabase((db) => db.exec("ALTER TABLE a RENAME TO a2; DROP TABLE b"))
    const list = async () => (await call("trackedTables", {})).tracked.map(({ name, dropped }) => [name, dropped])
    expect(await list()).toEqual([["a2", false], ["b", true]])
    await call("untrackTable", { table: "b" })
    expect(await list()).toEqual([["a2", false]])
  })
})

describe("index builds", () => {
  const big = () =>
    withDatabase((db) =>
      db.exec(`CREATE TABLE t (id INTEGER PRIMARY KEY, x INTEGER);
        WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 50000) INSERT INTO t SELECT i, i FROM n`),
    )
  function indexes(): string[] {
    const names: string[] = []
    withDatabase((db) => {
      const statement = db.prepare("SELECT name FROM sqlite_schema WHERE type = 'index' AND name LIKE 'by%'")
      while (statement.step() === "row") names.push(statement.columnText(0))
      statement.close()
    })
    return names
  }

  test("go on in steps, also in a later session, until the index is there", async () => {
    big()
    const first = await open()
    expect(await first.call("startIndexBuild", { sql: "CREATE INDEX by_x ON t (x)" })).toBe(true)
    const step = await first.call("stepIndexBuild", { milliseconds: 0 })
    expect(step).toMatchObject({ done: false, progress: { runTotal: 50000 } })
    await first.session.close()

    const { call } = await open()
    expect(await call("indexBuilds", {})).toMatchObject([{ name: "by_x", table: "t", state: "incomplete" }])
    await call("resumeIndexBuild", { name: "by_x" })
    while (!(await call("stepIndexBuild", { milliseconds: 100 })).done);
    expect(await call("indexBuilds", {})).toEqual([])
    expect(indexes()).toEqual(["by_x"])
    expect(await call("startIndexBuild", { sql: "CREATE INDEX IF NOT EXISTS by_x ON t (x)" })).toBe(false)
    expect(await failure(call("stepIndexBuild", { milliseconds: 0 }))).toBe("No index build is open.")
  })

  test("can be cancelled", async () => {
    big()
    const { call } = await open()
    await call("startIndexBuild", { sql: "CREATE INDEX by_x ON t (x)" })
    await call("stepIndexBuild", { milliseconds: 0 })
    await call("cancelIndexBuild", { name: "by_x" })
    while (!(await call("stepIndexBuild", { milliseconds: 100 })).done);
    expect(await call("indexBuilds", {})).toEqual([])
    expect(indexes()).toEqual([])
  })

  test("name the value that breaks a unique index", async () => {
    big()
    const { call } = await open()
    await call("startIndexBuild", { sql: "CREATE UNIQUE INDEX by_x ON t (x)" })
    await call("stepIndexBuild", { milliseconds: 0 })
    withDatabase((db) => db.exec("INSERT INTO t VALUES (60000, 49000)"))
    const run = async () => {
      while (!(await call("stepIndexBuild", { milliseconds: 100 })).done);
    }
    const reason = "The index cannot be unique: several rows have the value 49000."
    expect(await failure(run())).toBe(reason)
    expect(await failure(call("startIndexBuild", { sql: "CREATE UNIQUE INDEX by_x ON t (x)" }))).toBe(reason)
    expect(await failure(call("startIndexBuild", { sql: "SELECT 1" }))).toBe(
      "Zova cannot build this. Write one CREATE INDEX or CREATE UNIQUE INDEX statement for a table of the main file.",
    )
    expect(indexes()).toEqual([])
  })
})

describe("replication", () => {
  async function values(file: string): Promise<number[]> {
    const db: any = loadZovaNative().NativeDatabase.open(file, { readOnly: true })
    const statement = db.prepare("SELECT x FROM t ORDER BY x")
    const found: number[] = []
    while (statement.step() === "row") found.push(Number(statement.columnInteger(0)))
    statement.close()
    db.close()
    return found
  }
  async function catchUp(call: ZovaCall, standby: string, name: string) {
    await call("startShipping", { path: standby, name })
    let state
    do state = await call("ship", { milliseconds: 100 })
    while (state.applied < state.target)
    await call("stopReplicating", {})
    return state
  }

  test("keeps a standby up to date, which can be promoted", async () => {
    withDatabase((db) => db.exec("CREATE TABLE t (x); INSERT INTO t VALUES (1)"))
    const standby = join(dir, "standby.zova")
    const { call, session } = await open()
    expect(await call("replication", {})).toMatchObject({ enabled: false, standby: false })
    await call("enableReplication", { policy: "retain" })
    await call("createStandby", { path: standby, name: "copy" })
    expect(existsSync(`${standby}-export`)).toBe(false)
    expect(await values(standby)).toEqual([1])
    expect(await failure(call("createStandby", { path: standby, name: "copy" }))).toContain("already exists")

    withDatabase((db) => db.exec("INSERT INTO t VALUES (2)"))
    expect((await catchUp(call, standby, "copy")).applied).toBeGreaterThan(1)
    expect(await call("replication", {})).toMatchObject({ enabled: true, producerRunning: false })
    expect(await values(standby)).toEqual([1, 2])

    const reader = await zovaDriver.connect({ path: standby }, {}, { readOnly: true })
    sessions.push(reader)
    const onStandby = zovaCall((name, text) => reader.extras![name]!.run(text))
    expect(await onStandby("replication", {})).toMatchObject({ enabled: false, standby: true })
    expect(await failure(call("promoteStandby", { path: standby }))).toBe("Another program or connection has the standby open. Close it first.")
    // The standby's own session gives it up.
    await onStandby("promoteStandby", { path: standby })
    await reader.close()
    const promoted = loadZovaNative().NativeDatabase.open(standby)
    promoted.exec("INSERT INTO t VALUES (3)")
    promoted.close()
    expect(await values(standby)).toEqual([1, 2, 3])
    expect(await failure(call("startShipping", { path: standby, name: "copy" }))).toBe("The file is not a standby.")

    await call("forgetStandby", { name: "copy" })
    await call("setReplicationOptions", { policy: "invalidate", retentionLimitBytes: 1_000_000_000 })
    await call("disableReplication", {})
    expect(await call("replication", {})).toMatchObject({ enabled: false })
    await session.close()
  })

  test("makes a standby from an exported folder, until a new history starts", async () => {
    withDatabase((db) => db.exec("CREATE TABLE t (x); INSERT INTO t VALUES (1)"))
    const { call } = await open()
    await call("enableReplication", { policy: "invalidate" })
    const folder = join(dir, "export")
    await call("exportStandby", { folder, name: "far" })
    const standby = join(dir, "far.zova")
    await call("createStandby", { path: standby, folder })
    expect(await values(standby)).toEqual([1])
    await call("newHistory", {})
    expect(await failure(call("startShipping", { path: standby, name: "far" }))).toBe(
      "The standby follows another history than this database has now. Create it again.",
    )
  })

  test("copies commits while the producer runs, and lets go when the session closes", async () => {
    withDatabase((db) => db.exec("CREATE TABLE t (x)"))
    const first = await open()
    await first.call("enableReplication", { policy: "invalidate" })
    const before = (await first.call("replication", {})).lastK
    await first.call("startProducer", {})
    withDatabase((db) => db.exec("INSERT INTO t VALUES (1)"))
    while ((await first.call("replication", {})).lastK <= before) await Bun.sleep(5)
    const second = await open()
    expect(await failure(second.call("startProducer", {}))).toBe("The producer already runs, here or in another program.")
    await first.session.close()
    expect(await second.call("replication", {})).toMatchObject({ producerRunning: false })
    expect(await failure((await open({ readOnly: true })).call("startProducer", {}))).toBe("This connection is read-only.")
  })
})

describe("prepared transactions", () => {
  test("are kept until they are committed or aborted", async () => {
    withDatabase((db) => db.exec("CREATE TABLE t (x)"))
    const reader = await open({ readOnly: true })
    const { call } = await open()
    const id = await call("prepareTransaction", { sql: "INSERT INTO t VALUES (1); INSERT INTO t VALUES (2)" })
    expect(id).toMatch(/^[0-9a-f]{32}$/)
    expect(await reader.call("preparedTransactions", {})).toEqual([id])
    expect(await reader.call("preparedOutcome", { id })).toBe("prepared")
    const other = await open()
    expect(await other.call("resolvePrepared", { id, decision: "commit" })).toBe("committed")
    expect(await reader.call("preparedTransactions", {})).toEqual([])
    expect(await call("resolvePrepared", { id, decision: "abort" })).toBe("committed")
    await call("forgetPrepared", { id })
    expect(await call("preparedOutcome", { id })).toBe("unknown")

    const own = "0123456789abcdef0123456789abcdef"
    expect(await call("prepareTransaction", { sql: "DELETE FROM t", id: own })).toBe(own)
    expect(await call("resolvePrepared", { id: own, decision: "abort" })).toBe("aborted")
    expect(await failure(call("prepareTransaction", { sql: "DELETE FROM t", id: own }))).toContain("ZOVA_PREPARED_ID_IN_USE")
  })

  test("leave nothing behind when they fail", async () => {
    withDatabase((db) => db.exec("CREATE TABLE t (x)"))
    const { call, session } = await open()
    expect(await failure(call("prepareTransaction", { sql: "INSERT INTO t VALUES (1); SELECT nothing" }))).toContain("nothing")
    expect(await session.transaction!()).toBe("idle")
    expect(await failure(call("prepareTransaction", { sql: "COMMIT" }))).toBe(
      "The statements ended the transaction, so nothing was prepared. Leave out COMMIT and ROLLBACK.",
    )
    expect(await failure(call("prepareTransaction", { sql: "DELETE FROM t", id: "x" }))).toBe(
      "The id of a prepared transaction has 32 hexadecimal digits, not all of them 0.",
    )
    expect(await call("preparedTransactions", {})).toEqual([])
  })
})

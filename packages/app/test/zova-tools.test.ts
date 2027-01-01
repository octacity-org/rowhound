import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { WorkerLike } from "@rowhound/driver-api"
import { zovaDriver } from "@rowhound/driver-zova"
import { loadZovaNative } from "../../driver-zova/src/native"
import { DEFAULT_RESULT_LIMITS } from "../src/results/result-set"
import { createWorkspace, type AskOptions, type Workspace } from "../src/workspace/workspace"
import type { FieldValues, ToolAction } from "../src/zova/page"
import type { ZovaSection, ZovaToolsController } from "../src/zova/tools"

const workerUrl = new URL("../../driver-zova/src/worker.ts", import.meta.url).href

let dir: string
let workspace: Workspace
let questions: AskOptions[]
/** Which button answers a question. */
let answer: number

const tools = (): ZovaToolsController => workspace.zovaTools()!
const page = () => {
  const { page, error } = tools().view()
  if (!page) throw new Error(error ?? "no page")
  return page
}
/** The rows of the shown page's lists, as text. */
const rows = (list = 0) => page().lists![list]!.rows.map(({ cells }) => cells)
const show = (section: ZovaSection) => tools().showSection(section)

function action(id: string): ToolAction {
  const shown = page()
  const all = [...(shown.actions ?? []), ...(shown.lists ?? []).flatMap(({ rows }) => rows.flatMap((row) => row.actions ?? []))]
  const found = all.find((candidate) => candidate.id === id)
  if (!found) throw new Error(`No action ${id}, only ${all.map(({ id }) => id).join(", ")}`)
  return found
}

/** Does what clicking an action and filling in its form does. Gives the reason if it failed. */
async function act(id: string, values?: FieldValues): Promise<string | null> {
  const chosen = action(id)
  await tools().start(chosen)
  if (chosen.fields) {
    const initial = Object.fromEntries(chosen.fields.map(({ name, kind, value }) => [name, kind === "saveFile" ? "" : (value ?? "")]))
    await tools().submit({ ...initial, ...values })
    const { form } = tools().view()
    if (form) {
      tools().closeForm()
      return form.error
    }
  }
  return tools().view().error
}

async function openRow(id: string, list = 0) {
  await tools().open(page().lists![list]!.rows.find((row) => row.id === id)!.open!)
}

async function sql(text: string) {
  const tab = workspace.activeTab()!
  const { document } = tab.highlighter
  tab.highlighter.edit([{ start: 0, end: document.text.length, text }])
  await workspace.runAll()
  const failed = tab.view().results.map(({ outcome }) => outcome()).find(({ kind }) => kind === "error")
  if (failed?.kind === "error") throw new Error(failed.message)
}

const connect = (id = "z", file = "main.zova", readOnly = "false") =>
  workspace.connect({
    id,
    name: file,
    driverId: "zova",
    config: { path: join(dir, file), readOnly },
    readOnly: false,
    confirmWrites: false,
  })

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "rowhound-zova-pane-"))
  await zovaDriver.createDatabase!(join(dir, "main.zova"))
  questions = []
  answer = 0
  workspace = createWorkspace({
    drivers: [zovaDriver],
    loadSecrets: async () => ({}),
    createWorker: () => new Worker(workerUrl) as unknown as WorkerLike,
    resultLimits: () => DEFAULT_RESULT_LIMITS,
    recordHistory: () => {},
    selectSavePath: async () => null,
    selectSqlFile: async () => null,
    async ask(options) {
      questions.push(options)
      return answer
    },
  })
  await connect()
  await workspace.openZova()
})

afterEach(async () => {
  await workspace.closeAll()
  rmSync(dir, { recursive: true, force: true })
})

describe("store files", () => {
  test("are made, detached and attached, and the tabs work on", async () => {
    const path = join(dir, "pictures.zova")
    expect(await act("store-create", { role: "object", path: path.replace(".zova", "") })).toBeNull()
    expect(rows()).toEqual([["Objects", "default", "object_store", path]])

    await workspace.newTab()
    await workspace.openZova()
    answer = 1
    await act("store-detach-object-default")
    expect(rows().length).toBe(1)
    answer = 0
    expect(await act("store-detach-object-default")).toBeNull()
    expect(questions.at(-1)!.message).toBe('Detach the store "default" (objects)?')
    expect(rows()).toEqual([])
    expect(existsSync(path)).toBe(true)
    for (const tab of workspace.tabs()) expect(tab.view().session.state).toBe("ready")
    await sql("CREATE TABLE t (id INTEGER)")

    expect(workspace.zova()).not.toBeNull()
    expect(await act("store-attach", { role: "object", path })).toBeNull()
    expect(rows().length).toBe(1)
  })

  test("a detach waits for an open transaction to end", async () => {
    await act("store-create", { role: "graph", path: join(dir, "graph.zova") })
    await sql("BEGIN")
    expect(await act("store-detach-graph-default")).toBe(
      "Query 1 has an open transaction. Commit it or roll it back first.",
    )
    expect(workspace.activeTab()!.view().session.transactionState).toBe("open")
  })
})

describe("objects", () => {
  test("are added from a file, previewed, saved and deleted", async () => {
    const text = join(dir, "note.txt")
    writeFileSync(text, "hello\nworld")
    await show("objects")
    expect(await act("object-add", { path: text })).toBeNull()
    expect(page().text).toBe("hello\nworld")
    expect(page().facts).toContainEqual(["Size", "11 bytes"])
    const id = page().facts![0]![1]
    expect(await act("object-save", { path: join(dir, "copy.txt") })).toBeNull()
    expect(readFileSync(join(dir, "copy.txt"), "utf8")).toBe("hello\nworld")
    await tools().back()
    expect(rows()).toEqual([[`${id.slice(0, 16)}…`, "11 bytes", "1"]])
    expect(await act("object-find", { id: "00".repeat(32) })).toBe("There is no object with this id.")
    expect(await act("object-find", { id })).toBeNull()
    await act("object-delete")
    expect(tools().view()).toMatchObject({ canGoBack: false, message: "Deleted the object" })
    expect(rows()).toEqual([])
  })

  test("show images from a file that is gone once they are not shown", async () => {
    const png = join(dir, "dot.png")
    const image = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
      "base64",
    )
    writeFileSync(png, image)
    await show("objects")
    await act("object-add", { path: png })
    const first = page().image!
    expect(readFileSync(first).equals(image)).toBe(true)
    workspace.closeZova()
    expect(existsSync(first)).toBe(false)
    await workspace.openZova()
    const again = page().image!
    expect(existsSync(again)).toBe(true)
    await tools().back()
    expect(existsSync(again)).toBe(false)
  })

  test("are in the store that is chosen, when there are several", async () => {
    await act("store-create", { role: "object", path: join(dir, "a.zova") })
    await act("store-create", { role: "object", path: join(dir, "b.zova"), name: "extra" })
    writeFileSync(join(dir, "x"), new Uint8Array([0, 255, 65]))
    await show("objects")
    expect(rows().map(([name]) => name)).toEqual(["default", "extra"])
    await openRow("extra")
    await act("object-add", { path: join(dir, "x") })
    expect(page().text).toBe(`00000000  ${"00 ff 41".padEnd(47)}  ..A`)
    await tools().back()
    expect(page()).toMatchObject({ title: "Objects in extra" })
    expect(rows().length).toBe(1)
    await tools().back()
    await openRow("default")
    expect(rows()).toEqual([])
  })
})

test("key-value entries are added, found, changed and deleted", async () => {
  await show("key-value")
  expect(await act("value-put", { namespace: "app", key: "user:1", value: "Ada" })).toBeNull()
  expect(await act("value-put", { namespace: "61 70 70", key: "0xff", value: "0", format: "hex" })).toBe(
    "Hexadecimal digits are 0–9 and a–f, two for each byte.",
  )
  await act("value-put", { namespace: "61 70 70", key: "0xff", value: "00", format: "hex" })
  expect(rows()).toEqual([["app", "2", "4 bytes"]])
  await openRow(Buffer.from("app").toString("hex"))
  expect(rows()).toEqual([
    ["user:1", "Ada", "3 bytes"],
    ["0xff", "0x00", "1 byte"],
  ])
  await act("entries-find", { prefix: "user" })
  expect(rows().length).toBe(1)
  await openRow(Buffer.from("user:1").toString("hex"))
  expect(page().text).toBe("Ada")
  // The form starts with the value.
  expect(await act("value-put")).toBeNull()
  expect(page().text).toBe("Ada")
  await act("value-put", { value: "Grace" })
  expect(page().text).toBe("Grace")
  await act("value-delete")
  expect(rows()).toEqual([])
  await tools().back()
  await act("namespace-clear")
  expect(rows()).toEqual([])
  expect(tools().view().message).toBe("Deleted the entries in app")
})

test("vectors are added, searched, changed and deleted", async () => {
  await show("vectors")
  expect(await act("collection-create", { collection: "words", dimensions: "two" })).toBe(
    '"Numbers in each vector" must be a whole number from 1.',
  )
  await act("collection-create", { collection: "words", dimensions: "2", metric: "l2" })
  expect(rows()).toEqual([["words", "0", "2", "Euclidean: the straight distance"]])
  await openRow("words")
  expect(await act("vector-put", { id: "a", values: "1, two" })).toBe('"two" is not a number.')
  await act("vector-put", { id: "a", values: "[1, 2]" })
  await act("vector-put", { id: "b", values: "4 6" })
  expect(rows()).toEqual([["a"], ["b"]])
  expect(await act("vector-search", { values: "1,2", maxDistance: "x" })).toBe('"x" is not a number.')
  await act("vector-search", { values: "1,2", limit: "1" })
  expect(rows()).toEqual([["a", "0"]])
  await openRow("a")
  expect(page().text).toBe("1, 2")
  await act("vector-near")
  expect(page().title).toBe("Nearest to a")
  expect(rows()).toEqual([["b", "5"]])
  await openRow("b")
  await act("vector-change", { values: "4, 6.5" })
  expect(page().text).toBe("4, 6.5")
  await act("vector-delete")
  expect(rows()).toEqual([])
})

test("graphs are made, drawn, changed and deleted", async () => {
  await show("graphs")
  await act("graph-create", { graph: "people" })
  await act("node-put", { node: "ada", kind: "person" })
  await act("node-put", { node: "bo", kind: "person", targetType: "external", targetNamespace: "web" })
  expect(await act("edge-put", { from: "ada", type: "knows", to: "cy" })).toBe("There is no node with the id cy.")
  await act("edge-put", { from: "ada", type: "knows", to: "bo" })
  expect(page().facts).toEqual([["Nodes", "2"], ["Edges", "1"]])
  await act("graph-draw")
  expect(page().graph!.summary).toBe("2 nodes, 1 edges")
  expect(page().graph!.model.links).toMatchObject([{ from: "ada", to: "bo", arrow: true }])
  await tools().back()
  await openRow("ada")
  expect([rows(0), rows(1)]).toEqual([[["bo", "person", "knows"]], []])
  await openRow("0")
  expect(page().facts).toContainEqual(["Stands for", "external, web"])
  expect(rows(1)).toEqual([["ada", "person", "knows"]])
  await act("edge-delete-to-0")
  expect(rows(1)).toEqual([])
  await act("node-delete")
  expect(rows(0)).toEqual([])
  await tools().back()
  expect(rows()).toEqual([["ada", "person"]])
  await act("graph-delete")
  expect(rows()).toEqual([])
})

test("a table's changes are kept for a consumer", async () => {
  await sql("CREATE TABLE t (id INTEGER PRIMARY KEY, x TEXT); INSERT INTO t VALUES (1, 'a'), (2, 'b')")
  await show("tracking")
  await act("table-track", { table: "t", keys: "1000" })
  expect(rows()).toEqual([["t", "0", "0", "None"]])
  await openRow("t")
  expect(await act("consumer-add", { consumer: "copy", lagLimit: "-1" })).toBe(
    '"Most changes behind" must be a whole number from 1.',
  )
  await act("consumer-add", { consumer: "copy" })
  await sql("UPDATE t SET x = NULL WHERE id = 1; DELETE FROM t WHERE id = 2")
  await tools().reload()
  expect(rows()).toEqual([["copy", "0", "2", ""]])
  await openRow("copy")
  expect(page().lists![0]!.columns).toEqual(["Number", "Change", "Key", "Row"])
  expect(rows()).toEqual([
    ["1", "Added or changed", "1", "id: 1, x: NULL"],
    ["2", "Deleted", "2", ""],
  ])
  await act("changes-acknowledge")
  expect(rows()).toEqual([])
  await tools().back()
  await act("tracking-reset")
  expect(rows()).toEqual([["copy", "2", "0", "Has to start over"]])
  await openRow("copy")
  expect(page().warnings!.length).toBe(1)
  await act("consumer-restart")
  expect(page().warnings).toEqual([])
  await act("consumer-remove")
  expect(rows()).toEqual([])
  await act("table-untrack")
  expect(rows()).toEqual([])
})

test("an index build can be stopped, resumed and cancelled", async () => {
  await sql(`CREATE TABLE t (id INTEGER PRIMARY KEY, x INTEGER);
    WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 800000) INSERT INTO t SELECT i, i FROM n`)
  await show("indexes")
  expect(await act("index-build", { sql: "SELECT 1" })).toContain("Zova cannot build this")
  const start = async () => {
    await tools().start(action("index-build"))
    const run = tools().submit({ sql: "CREATE INDEX by_x ON t (x)" })
    while (!tools().view().running?.progress) await Bun.sleep(1)
    tools().stop()
    await run
  }
  await start()
  expect(tools().view().message).toBe("Stopped. The build can go on later.")
  expect(rows()).toEqual([["by_x", "t", "Not finished", "CREATE INDEX by_x ON t (x)"]])
  await act("index-cancel-by_x")
  expect(rows()).toEqual([])
  await start()
  await act("index-resume-by_x")
  expect(tools().view().message).toBe("The index by_x is complete.")
  expect(rows()).toEqual([])
  await act("index-build", { sql: "CREATE INDEX IF NOT EXISTS by_x ON t (x)" })
  expect(tools().view().message).toBe("The index exists already.")
}, 20_000)

test("a standby is created, updated and promoted", async () => {
  await sql("CREATE TABLE t (x); INSERT INTO t VALUES (1)")
  await show("replication")
  expect(await act("replication-enable", { copyLag: "x" })).toBe(
    '"Most megabytes not yet in the history" must be a whole number from 1.',
  )
  expect(await act("replication-enable")).toBe(null)
  const standby = join(dir, "standby.zova")
  expect(await act("standby-create", { path: join(dir, "standby") })).toBe(null)
  await sql("INSERT INTO t VALUES (2)")
  expect(await act("standby-update", { path: standby })).toBe(null)
  expect(tools().view().message).toBe("The standby is up to date.")

  // It follows the database until it is stopped.
  await sql("INSERT INTO t VALUES (3)")
  await tools().start(action("standby-update"))
  const following = tools().submit({ path: standby, name: "standby", until: "stopped" })
  while (!tools().view().running?.progress?.startsWith("Up to date")) await Bun.sleep(5)
  tools().stop()
  await following
  expect(tools().view().message).toBe("Stopped. The standby is up to date.")

  const producing = tools().start(action("producer-run"))
  while (!tools().view().running?.progress) await Bun.sleep(5)
  tools().stop()
  await producing
  expect(tools().view().message).toBe("Stopped the producer")

  // Closing the connection stops the producer, which would keep the database in use.
  const last = tools().start(action("producer-run"))
  while (!tools().view().running?.progress) await Bun.sleep(5)
  await workspace.closeTab(workspace.activeTab()!)
  await last
  const { NativeDatabase } = loadZovaNative()
  const source = NativeDatabase.open(join(dir, "main.zova"))
  expect(source.replicationStatus().producerRunning).toBe(false)
  source.disableReplication()
  source.close()

  await connect("standby", "standby.zova", "true")
  await workspace.openZova()
  await show("replication")
  expect(page().actions!.map(({ id }) => id)).toEqual(["standby-promote"])
  expect(await act("standby-promote")).toBe(null)
  expect(page().notes!.at(-1)).toBe("It is off for this database.")
  await sql("SELECT x FROM t")
  expect(workspace.activeTab()!.view().results[0]!.outcome()).toMatchObject({ kind: "rows" })
}, 20_000)

test("replication can be exported, restarted and turned off", async () => {
  await show("replication")
  await act("replication-enable")
  await act("standby-export", { folder: dir, name: "far" })
  expect(existsSync(join(dir, "far-export"))).toBe(true)
  expect(await act("standby-from-folder", { folder: join(dir, "far-export"), path: join(dir, "far.zova") })).toBe(null)
  expect(await act("replication-restart")).toBe(null)
  expect(await act("standby-update", { path: join(dir, "far.zova"), name: "far" })).toContain("another history")
  expect(await act("standby-promote", { path: join(dir, "far.zova") })).toBe(null)
  expect(await act("standby-forget", { name: "far" })).toBe(null)
  expect(await act("replication-options", { policy: "retain" })).toBe(null)
  expect(await act("replication-disable")).toBe(null)
  expect(page().notes!.at(-1)).toBe("It is off for this database.")
})

test("a transaction is prepared, and committed later", async () => {
  await sql("CREATE TABLE t (x)")
  await show("prepared")
  expect(await act("transaction-prepare", { sql: "INSERT INTO t VALUES (1)" })).toBe(null)
  const id = page().facts![0]![1]
  expect(page().facts![1]![1]).toBe("Waits for a decision")
  await tools().back()
  expect(rows()).toEqual([[id]])
  await openRow(id)
  await act("transaction-commit")
  expect(page().facts![1]![1]).toBe("Committed")
  await act("transaction-forget")
  expect(rows()).toEqual([])
  expect(await act("transaction-find", { id: "x" })).toContain("32 hexadecimal digits")
  await act("transaction-find", { id })
  expect(page().facts![1]![1]).toStartWith("Unknown")
})

test("a form keeps its values after a failure, and says what is missing", async () => {
  await tools().start(action("store-create"))
  await tools().submit({ role: "object", path: " ", name: "x" })
  expect(tools().view().form?.error).toBe('"File" is empty.')
  await tools().submit({ role: "object", path: join(dir, "x.zova"), name: "No" })
  expect(tools().view().form?.error).toContain("A store's name has up to 32 characters")
  tools().closeForm()
  expect(tools().view().form).toBeNull()
})

test("the view belongs to its connection, and hides when something else needs the editor", async () => {
  expect(workspace.covered()).toBe(true)
  await workspace.openDiagram("main")
  expect(workspace.zova()).toBeNull()
  await workspace.openZova()
  expect(workspace.diagram()).toBeNull()
  workspace.closeZova()
  expect(workspace.covered()).toBe(false)

  await zovaDriver.createDatabase!(join(dir, "other.zova"))
  await connect("other", "other.zova", "true")
  await workspace.openZova()
  expect(workspace.zova()).toMatchObject({ connectionName: "other.zova", canWrite: false })
  await workspace.closeTab(workspace.activeTab()!)
  expect(workspace.zova()).toBeNull()
  await workspace.openZova()
  expect(workspace.zova()).toMatchObject({ connectionName: "main.zova", canWrite: true })
})

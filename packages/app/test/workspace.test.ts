import { connectionMenu } from "../src/workspace/connection-menu"
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createDriverError, shareWorker, type WorkerLike } from "@rowhound/driver-api"
import { createSqlDocument } from "@rowhound/sql-syntax"
import { duckdbDriver } from "@rowhound/driver-duckdb"
import { sqliteDriver } from "@rowhound/driver-sqlite"
import type { SavedConnection } from "../src/connections/store"
import { findDriverSyntaxError } from "../src/editor/syntax-error"
import type { QueryHistoryInput } from "../src/history"
import { DEFAULT_RESULT_LIMITS, type ResultLimits } from "../src/results/result-set"
import { createWorkspace, type AskOptions, type TableFacts, type Workspace } from "../src/workspace/workspace"

const duckdbWorkerUrl = new URL("../../driver-duckdb/src/worker.ts", import.meta.url).href
const sqliteWorkerUrl = new URL("../../driver-sqlite/src/worker.ts", import.meta.url).href

let dir: string
let workspace: Workspace
let questions: AskOptions[]
let answer: string | Error
let resultLimits: ResultLimits
let savePath: string | null
let suggestedNames: string[]
let sqlFile: string | null
let history: QueryHistoryInput[]
let recordHistory: (entry: QueryHistoryInput) => void

function saved(overrides: Partial<SavedConnection> = {}): SavedConnection {
  return {
    id: "c1",
    name: "Test",
    driverId: "sqlite",
    config: { path: join(dir, "test.sqlite"), busyTimeout: "100" },
    readOnly: false,
    confirmWrites: false,
    ...overrides,
  }
}

/** Runs `sql` in the active tab as if it were the whole script. */
async function run(sql: string) {
  const tab = workspace.activeTab()!
  const { document } = tab.highlighter
  tab.highlighter.edit([{ start: 0, end: document.text.length, text: sql }])
  await workspace.runAll()
  return tab.view().results
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "rowhound-workspace-"))
  const db = new Database(join(dir, "test.sqlite"))
  db.run("CREATE TABLE t (id INTEGER PRIMARY KEY, name TEXT)")
  db.run("INSERT INTO t VALUES (1, 'a'), (2, NULL)")
  db.close()
  questions = []
  answer = ""
  resultLimits = DEFAULT_RESULT_LIMITS
  savePath = join(dir, "out", "result")
  mkdirSync(join(dir, "out"))
  suggestedNames = []
  sqlFile = join(dir, "script.sql")
  history = []
  recordHistory = (entry) => history.push(entry)
  workspace = createWorkspace({
    drivers: [sqliteDriver],
    loadSecrets: async () => ({}),
    createWorker: () => new Worker(sqliteWorkerUrl) as unknown as WorkerLike,
    resultLimits: () => resultLimits,
    recordHistory: (entry) => recordHistory(entry),
    async selectSavePath(suggestedName) {
      suggestedNames.push(suggestedName)
      return savePath
    },
    selectSqlFile: async () => sqlFile,
    async ask(options) {
      questions.push(options)
      if (answer instanceof Error) throw answer
      return options.buttons.indexOf(answer)
    },
  })
})

afterEach(async () => {
  await workspace.closeAll()
  rmSync(dir, { recursive: true, force: true })
})

describe("connections", () => {
  test("opens a connection with a query tab and its schema", async () => {
    await workspace.connect(saved())
    expect(workspace.tabs().map((tab) => tab.title)).toEqual(["Query 1"])
    const { schema } = workspace.activeTab()!.connection
    expect(schema.state().schemas).toContain("main")
    await schema.toggleSchema("main")
    expect(schema.state().objectsBySchema.main!.map((object) => object.name)).toContain("t")
  })

  test("connecting again shows the open tab instead of opening another", async () => {
    await Promise.all([workspace.connect(saved()), workspace.connect(saved())])
    await workspace.connect(saved())
    expect(workspace.tabs().length).toBe(1)
  })

  test("reports why a connection failed and leaves nothing open", async () => {
    await workspace.connect(saved({ config: { path: join(dir, "missing", "x.sqlite") } }))
    expect(workspace.tabs()).toEqual([])
    expect(workspace.error()?.title).toBe("Could not connect to Test")
    expect(workspace.error()?.message).not.toContain("[object Object]")
    workspace.dismissError()
    expect(workspace.error()).toBeNull()
  })

  test("reports a driver that is not available", async () => {
    await workspace.connect(saved({ driverId: "nope" }))
    expect(workspace.error()?.message).toBe('No driver named "nope"')
  })

  test("a connection's menu acts on that connection, connecting first if needed", async () => {
    const other = saved({ id: "c2", name: "Other", readOnly: true })
    const item = (connection: SavedConnection, id: string) =>
      connectionMenu(workspace, connection).flat().find((action) => action.id === id)
    await workspace.connect(saved())
    expect(item(other, "connection.connect")).toBeDefined()
    expect(item(other, "connection.disconnect")).toBeUndefined()
    expect(item(other, "connection.import")?.disabled).toBe(true)
    expect(item(other, "connection.zova")).toBeUndefined()

    await workspace.withConnection(other, () => workspace.openBackup())
    expect(workspace.backup()?.connectionName).toBe("Other")
    workspace.closeBackup()
    await workspace.withConnection(saved(), () => workspace.newTab())
    expect(workspace.tabs().map((tab) => tab.connection.saved.id)).toEqual(["c1", "c2", "c1"])
    expect(item(other, "connection.connect")).toBeUndefined()

    await workspace.disconnect(saved())
    expect(workspace.tabs().map((tab) => tab.connection.saved.id)).toEqual(["c2"])
  })

  test("a failed connection runs no menu action", async () => {
    let ran = false
    await workspace.withConnection(saved({ driverId: "nope" }), () => {
      ran = true
    })
    expect(ran).toBe(false)
  })

  test("closes the other tabs, and stops at one that stays open", async () => {
    await workspace.connect(saved())
    await workspace.newTab()
    await workspace.newTab()
    await workspace.closeOtherTabs(workspace.tabs()[1]!)
    expect(workspace.tabs().map((tab) => tab.title)).toEqual(["Query 2"])
    await run("BEGIN")
    await workspace.newTab()
    answer = "Cancel"
    await workspace.closeOtherTabs(workspace.tabs()[1]!)
    expect(workspace.tabs().length).toBe(2)
  })

  test("closing the last tab closes the connection", async () => {
    await workspace.connect(saved())
    const { driverConnection } = workspace.activeTab()!.connection
    await workspace.newTab()
    expect(workspace.tabs().map((tab) => tab.title)).toEqual(["Query 1", "Query 2"])
    await workspace.closeTab(workspace.activeTab()!)
    expect(workspace.activeTab()!.title).toBe("Query 1")
    await workspace.closeTab(workspace.activeTab()!)
    expect(workspace.activeTab()).toBeNull()
    expect(driverConnection.openSessionCount).toBe(0)
  })
})

describe("running statements", () => {
  test("gives each statement its own result", async () => {
    await workspace.connect(saved())
    const results = await run("SELECT * FROM t; INSERT INTO t VALUES (3, 'c'); SELECT count(*) FROM t")
    expect(results.map((result) => result.outcome().kind)).toEqual(["rows", "command", "rows"])
    const [first, second] = results.map((result) => result.outcome())
    expect(first).toMatchObject({ kind: "rows" })
    if (first!.kind === "rows") {
      expect(first!.rows.columns.map((column) => column.name)).toEqual(["id", "name"])
      expect(first!.rows.view()).toMatchObject({ rowCount: 2, state: "complete" })
    }
    expect(second).toMatchObject({ kind: "command", rowsAffected: 1 })
    expect(workspace.activeTab()!.view().activeResult).toBe(results[2]!)
  })

  test("a query without rows still shows its columns", async () => {
    await workspace.connect(saved())
    const [result] = await run("SELECT * FROM t WHERE id = 99")
    const outcome = result!.outcome()
    expect(outcome.kind === "rows" && outcome.rows.columns.length).toBe(2)
  })

  test("stops at the first error", async () => {
    await workspace.connect(saved())
    const results = await run("SELECT 1; SELECT * FROM nope; SELECT 2")
    expect(results.map((result) => result.outcome().kind)).toEqual(["rows", "error"])
    const outcome = results[1]!.outcome()
    expect(outcome.kind === "error" && outcome.message).toContain("no such table: nope")
    expect(workspace.activeTab()!.view().running).toBe(false)
  })

  test("asks before writes when the connection says so", async () => {
    await workspace.connect(saved({ confirmWrites: true }))
    answer = "Cancel"
    expect(await run("DELETE FROM t")).toEqual([])
    expect(questions[0]!.detail).toContain("DELETE FROM t")
    answer = "Run"
    expect((await run("DELETE FROM t")).length).toBe(1)
    await run("SELECT 1")
    expect(questions.length).toBe(2)
  })

  test("cancels a running query and stays usable", async () => {
    await workspace.connect(saved())
    const endless =
      "WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM n) SELECT count(*) FROM n"
    const running = run(endless)
    await Bun.sleep(100)
    expect(workspace.activeTab()!.view().running).toBe(true)
    await workspace.cancel()
    const [result] = await running
    expect(result!.outcome()).toMatchObject({ kind: "error", message: "Cancelled" })
    expect((await run("SELECT 1"))[0]!.outcome().kind).toBe("rows")
  })

  test("cancelling closes earlier unfinished results, which the new session cannot continue", async () => {
    await workspace.connect(saved())
    const many = "WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM n WHERE x < 2000)"
    const running = run(
      `${many} SELECT x FROM n; WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM n) SELECT count(*) FROM n`,
    )
    await Bun.sleep(100)
    await workspace.cancel()
    const outcome = (await running)[0]!.outcome()
    if (outcome.kind !== "rows") throw new Error(outcome.kind)
    await outcome.rows.fetchPage()
    expect(outcome.rows.view()).toMatchObject({ rowCount: 100, state: "closed" })
  })

  test("a later statement closes an unfinished result, which keeps its rows", async () => {
    await workspace.connect(saved())
    const results = await run(
      `CREATE TABLE many AS WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM n WHERE x < 2000) SELECT x FROM n;
       SELECT x FROM many; DROP TABLE many`,
    )
    expect(results.map((result) => result.outcome().kind)).toEqual(["command", "rows", "command"])
    const outcome = results[1]!.outcome()
    if (outcome.kind !== "rows") throw new Error(outcome.kind)
    await outcome.rows.fetchPage()
    expect(outcome.rows.view()).toMatchObject({ rowCount: 100, state: "closed", error: null })
  })

  test("a run uses the result limits set at that time", async () => {
    await workspace.connect(saved())
    const many =
      "WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM n WHERE x < 2000) SELECT x FROM n"
    resultLimits = { rows: 70, bytes: 1e6, page: 50 }
    const limited = (await run(many))[0]!.outcome()
    if (limited.kind !== "rows") throw new Error(limited.kind)
    await limited.rows.fetchPage()
    await limited.rows.fetchPage()
    resultLimits = DEFAULT_RESULT_LIMITS
    const full = (await run(many))[0]!.outcome()
    if (full.kind !== "rows") throw new Error(full.kind)
    expect(limited.rows.view()).toMatchObject({ rowCount: 70, state: "row-limit" })
    expect(limited.rows.limits.rows).toBe(70)
    expect(full.rows.view()).toMatchObject({ rowCount: 100, state: "partial" })
  })

  test("says when cancelling lost an open transaction", async () => {
    await workspace.connect(saved())
    await run("BEGIN; INSERT INTO t VALUES (9, 'x')")
    expect(workspace.activeTab()!.view().session.transactionState).toBe("open")
    const running = run(
      "WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM n) SELECT count(*) FROM n",
    )
    await Bun.sleep(100)
    await workspace.cancel()
    await running
    expect(workspace.activeTab()!.view().session.transactionState).toBe("idle")
    expect(workspace.notice()).toContain("transaction was rolled back")
  })

  test("runs a generated query in the empty tab, then in a new one", async () => {
    await workspace.connect(saved())
    await workspace.openQuery("SELECT * FROM t LIMIT 100;")
    expect(workspace.tabs().length).toBe(1)
    expect(workspace.activeTab()!.view().results[0]!.outcome().kind).toBe("rows")
    await workspace.openQuery("SELECT 2;")
    expect(workspace.tabs().length).toBe(2)
    expect(workspace.activeTab()!.highlighter.document.text).toBe("SELECT 2;")
  })
})

describe("opening a table", () => {
  const table = { schema: "main", name: "t", kind: "table" } as const

  test("shows its newest rows first in the empty tab, which takes its name", async () => {
    await workspace.connect(saved())
    await workspace.openTable(table)
    const tab = workspace.activeTab()!
    expect(workspace.tabs().length).toBe(1)
    expect(tab.title).toBe("t")
    expect(tab.view()).toMatchObject({ dirty: false, session: { title: "t" } })
    const outcome = tab.view().results[0]!.outcome()
    expect(outcome.kind === "rows" && outcome.rows.rows.map(([id]) => id)).toEqual([
      { kind: "integer", value: 2 },
      { kind: "integer", value: 1 },
    ])
  })

  test("does not keep others from writing while rows are left", async () => {
    const db = new Database(join(dir, "test.sqlite"))
    try {
      db.run("WITH RECURSIVE n(x) AS (SELECT 3 UNION ALL SELECT x + 1 FROM n WHERE x < 250) INSERT INTO t SELECT x, 'n' FROM n")
      await workspace.connect(saved())
      await workspace.openTable(table)
      const outcome = workspace.activeTab()!.view().results[0]!.outcome()
      if (outcome.kind !== "rows") throw new Error(outcome.kind)
      expect(outcome.rows.view()).toMatchObject({ rowCount: 100, state: "partial" })
      await Bun.sleep(700)
      db.run("PRAGMA busy_timeout = 0")
      db.run("INSERT INTO t VALUES (1000, 'new')")
      expect(await outcome.rows.fetchPage()).toMatchObject({ rowCount: 200, state: "partial", error: null })
      expect(outcome.rows.rows[100]![0]).toEqual({ kind: "integer", value: 150 })
    } finally {
      db.close()
    }
  })

  test("again shows the same tab with fresh rows, but not one that was edited", async () => {
    await workspace.connect(saved())
    await workspace.openTable(table)
    const first = workspace.activeTab()!
    await workspace.openQuery("INSERT INTO t VALUES (3, 'c')")
    await workspace.openDiagram()
    await workspace.openTable(table)
    expect(workspace.diagram()).toBeNull()
    expect(workspace.activeTab()).toBe(first)
    const outcome = first.view().results[0]!.outcome()
    expect(outcome.kind === "rows" && outcome.rows.view().rowCount).toBe(3)
    first.highlighter.edit([{ start: 0, end: 0, text: "-- mine\n" }])
    await workspace.openTable(table)
    expect(workspace.tabs().map((tab) => tab.title)).toEqual(["t", "Query 1", "t 2"])
  })

  test("says what went wrong", async () => {
    await workspace.openTable(table)
    expect(workspace.notice()).toBe("Connect to a database first")
    await workspace.connect(saved())
    await workspace.openTable({ ...table, schema: "nope" })
    expect(workspace.error()?.title).toBe("Could not open t")
    expect(workspace.tabs().map((tab) => tab.title)).toEqual(["Query 1"])
  })
})

describe("history (#25)", () => {
  const many = (rows: number) =>
    `WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM n WHERE x < ${rows}) SELECT x FROM n`

  test("records every statement that ran, with its outcome", async () => {
    await workspace.connect(saved())
    const before = Date.now()
    await run("SELECT * FROM t; UPDATE t SET name = 'b'; SELECT * FROM nope; SELECT 2")
    expect(history).toMatchObject([
      { connectionId: "c1", sql: "SELECT * FROM t", rowCount: 2, status: "ok" },
      { connectionId: "c1", sql: "UPDATE t SET name = 'b'", rowCount: 2, status: "ok" },
      { connectionId: "c1", sql: "SELECT * FROM nope", rowCount: null, status: "error" },
    ])
    const startedAt = Date.parse(history[0]!.startedAt)
    expect(startedAt).toBeGreaterThanOrEqual(before)
    expect(startedAt).toBeLessThanOrEqual(Date.now())
    expect(history[0]!.durationMs).toBeGreaterThan(0)
  })

  test("leaves out the row count while more rows may come", async () => {
    await workspace.connect(saved())
    await run(many(2000))
    expect(history).toMatchObject([{ rowCount: null, status: "ok" }])
  })

  test("records a cancelled statement as cancelled", async () => {
    await workspace.connect(saved())
    const running = run(many(1e12).replace("SELECT x FROM n", "SELECT count(*) FROM n"))
    await Bun.sleep(100)
    await workspace.cancel()
    await running
    expect(history).toMatchObject([{ rowCount: null, status: "cancelled" }])
  })

  test("a history that cannot be written does not fail the query, and says so", async () => {
    await workspace.connect(saved())
    recordHistory = () => {
      throw new Error("disk full")
    }
    expect((await run("SELECT 1"))[0]!.outcome().kind).toBe("rows")
    expect(workspace.notice()).toBe("The query history could not be saved: disk full")
  })

  test("reopens text in the empty tab, then in a new one, without running it", async () => {
    await workspace.connect(saved())
    await workspace.editQuery("DELETE FROM t")
    await workspace.editQuery("DROP TABLE t")
    expect(workspace.tabs().map((tab) => tab.highlighter.document.text)).toEqual([
      "DELETE FROM t",
      "DROP TABLE t",
    ])
    expect(workspace.activeTab()!.view().results).toEqual([])
    expect(history).toEqual([])
  })

  test("reopens text on the connection it ran on", async () => {
    await workspace.editQuery("SELECT 1")
    expect(workspace.notice()).toBe("Connect to a database first")
    await workspace.connect(saved())
    await workspace.editQuery("SELECT 2", saved({ id: "c2", name: "Other" }))
    const tab = workspace.activeTab()!
    expect(tab.connection.saved.id).toBe("c2")
    expect(tab.highlighter.document.text).toBe("SELECT 2")
    // A failed connection leaves the text out of the other connections' tabs.
    const broken = saved({ id: "c3", config: { path: join(dir, "missing", "x.sqlite") } })
    await workspace.editQuery("SELECT 3", broken)
    expect(workspace.tabs().length).toBe(2)
  })
})

describe("export (#26)", () => {
  const numbers = (rows: number) =>
    `WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM n WHERE x < ${rows}) SELECT x FROM n`

  test("writes every row, also those the grid did not load", async () => {
    await workspace.connect(saved())
    const [result] = await run(numbers(2000))
    await workspace.exportResult(workspace.activeTab()!, result!, "csv")
    const lines = readFileSync(savePath!, "utf8").trimEnd().split("\r\n")
    expect(lines).toEqual(["x", ...Array.from({ length: 2000 }, (_, i) => String(i + 1))])
    expect(workspace.notice()).toBe(`Exported 2,000 rows to ${savePath}`)
    expect(workspace.activeTab()!.view()).toMatchObject({ running: false, exportedRows: null })
  })

  test("writes a complete result again, after other statements ran", async () => {
    await workspace.connect(saved())
    const [first] = await run("SELECT * FROM t; DELETE FROM t")
    await workspace.exportResult(workspace.activeTab()!, first!, "json")
    await workspace.exportResult(workspace.activeTab()!, first!, "json")
    expect(JSON.parse(readFileSync(savePath!, "utf8"))).toEqual([
      { id: 1, name: "a" },
      { id: 2, name: null },
    ])
  })

  test("does nothing when no file is chosen", async () => {
    await workspace.connect(saved())
    const [result] = await run(numbers(2000))
    savePath = null
    await workspace.exportResult(workspace.activeTab()!, result!, "csv")
    const outcome = result!.outcome()
    expect(outcome.kind === "rows" && outcome.rows.view().state).toBe("partial")
  })

  test("cancelling leaves no file and keeps the open transaction", async () => {
    await workspace.connect(saved())
    const results = await run(`BEGIN; DELETE FROM t; ${numbers(1e12)}`)
    const tab = workspace.activeTab()!
    const exporting = workspace.exportResult(tab, results[2]!, "csv")
    await Bun.sleep(200)
    expect(tab.view().running).toBe(true)
    expect(tab.view().exportedRows).toBeGreaterThan(500)
    await workspace.cancel()
    await exporting
    expect(workspace.notice()).toBe("Export cancelled")
    expect(existsSync(savePath!)).toBe(false)
    expect(readdirSync(join(dir, "out"))).toEqual([])
    expect(tab.view().session.transactionState).toBe("open")
  })

  test("says why an export failed", async () => {
    await workspace.connect(saved())
    const [result] = await run("SELECT * FROM t")
    savePath = join(dir, "missing", "result")
    await workspace.exportResult(workspace.activeTab()!, result!, "csv")
    expect(workspace.error()?.title).toBe("Export failed")
    expect(workspace.activeTab()!.view().running).toBe(false)
  })
})

describe("transactions", () => {
  test("commits and rolls back the active tab", async () => {
    await workspace.connect(saved())
    await run("BEGIN; DELETE FROM t")
    await workspace.rollback()
    expect(workspace.activeTab()!.view().session.transactionState).toBe("idle")
    await run("BEGIN; DELETE FROM t WHERE id = 1")
    await workspace.commit()
    const [result] = await run("SELECT id FROM t")
    const outcome = result!.outcome()
    expect(outcome.kind === "rows" && outcome.rows.rows.length).toBe(1)
  })

  const states = () => workspace.tabs().map((tab) => tab.view().session.transactionState)

  test("manual commit starts a transaction before the first statement", async () => {
    await workspace.connect(saved())
    workspace.setAutoCommit(false)
    await run("DELETE FROM t")
    expect(states()).toEqual(["open"])
    await workspace.rollback()
    const [result] = await run("SELECT id FROM t")
    const outcome = result!.outcome()
    expect(outcome.kind === "rows" && outcome.rows.rows.length).toBe(2)
    expect(states()).toEqual(["open"])
    // The open transaction waits for a decision; only the next statement commits itself.
    workspace.setAutoCommit(true)
    expect(states()).toEqual(["open"])
    await workspace.commit()
    await run("DELETE FROM t")
    expect(states()).toEqual(["idle"])
  })

  test("manual commit leaves the script's own transaction control and VACUUM alone", async () => {
    await workspace.connect(saved())
    workspace.setAutoCommit(false)
    const kinds = async (sql: string) => (await run(sql)).map((r) => r.outcome().kind)
    expect(await kinds("-- start\nBEGIN; DELETE FROM t; COMMIT")).toEqual([
      "command",
      "command",
      "command",
    ])
    expect(await kinds("/* tidy */ VACUUM; PRAGMA foreign_keys = ON")).not.toContain("error")
    expect(states()).toEqual(["idle"])
  })

  test("cancelling an SSH question is not shown as an error", async () => {
    workspace = createWorkspace({
      drivers: [{ ...sqliteDriver, network: { hostField: "host", portField: "port" } }],
      loadSecrets: async () => ({}),
      createWorker: () => new Worker(sqliteWorkerUrl) as unknown as WorkerLike,
      createSshTunnel: async () => {
        throw createDriverError("cancelled", "SSH connection cancelled")
      },
      resultLimits: () => resultLimits,
      recordHistory,
      selectSavePath: async () => null,
      ask: async () => 0,
    })
    await workspace.connect(saved({ ssh: { enabled: true, host: "bastion" } }))
    expect(workspace.error()).toBeNull()
    expect(workspace.notice()).toBe("Test: SSH connection cancelled")
  })

  test("closing the window asks about every open transaction before ending any", async () => {
    await workspace.connect(saved())
    expect(await workspace.confirmQuit()).toBe(true)
    expect(questions).toEqual([])
    await run("BEGIN; DELETE FROM t WHERE id = 1")
    await workspace.newTab()
    await run("BEGIN; SELECT * FROM t")

    answer = "Cancel"
    expect(await workspace.confirmQuit()).toBe(false)
    expect(questions.length).toBe(1)
    expect(states()).toEqual(["open", "open"])

    answer = "Roll back"
    expect(await workspace.confirmQuit()).toBe(true)
    expect(questions.map((question) => question.message)).toEqual([
      "Query 1 has an open transaction",
      "Query 1 has an open transaction",
      "Query 2 has an open transaction",
    ])
    expect(states()).toEqual(["idle", "idle"])
  })

  test("quitting while the closing question is open does not ask again", async () => {
    await workspace.connect(saved())
    await run("BEGIN; DELETE FROM t WHERE id = 1")
    answer = "Roll back"
    expect(await Promise.all([workspace.confirmQuit(), workspace.confirmQuit()])).toEqual([true, true])
    expect(questions.length).toBe(1)
    // The answer is not kept for the next time.
    await run("BEGIN")
    answer = "Cancel"
    expect(await workspace.confirmQuit()).toBe(false)
    expect(questions.length).toBe(2)
  })

  test("quitting does nothing while another question is open", async () => {
    await workspace.connect(saved())
    await run("BEGIN; DELETE FROM t WHERE id = 1")
    // Solo shows one alert at a time and rejects the next.
    answer = new Error("an alert is already open")
    expect(await workspace.confirmQuit()).toBe(false)
    expect(states()).toEqual(["open"])
  })

  test("closing the window waits for a running statement in a transaction", async () => {
    await workspace.connect(saved())
    await run("BEGIN")
    const running = run(
      "WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM n) SELECT count(*) FROM n",
    )
    await Bun.sleep(50)
    expect(await workspace.confirmQuit()).toBe(false)
    expect(workspace.notice()).toContain("is running a query")
    await workspace.cancel()
    await running
  })

  test("quitting stops a running statement, which would keep the app from ending", async () => {
    await workspace.connect(saved())
    const running = run(
      "WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM n) SELECT count(*) FROM n; SELECT 1",
    )
    await Bun.sleep(50)
    expect(await workspace.confirmQuit()).toBe(true)
    await running
    expect(workspace.activeTab()!.view().running).toBe(false)
    expect(workspace.activeTab()!.view().results).toHaveLength(1)
  })

  test("closing a tab with an open transaction asks what to do with it", async () => {
    await workspace.connect(saved())
    await workspace.newTab()
    await run("BEGIN; DELETE FROM t WHERE id = 1")
    answer = "Cancel"
    await workspace.closeTab(workspace.activeTab()!)
    expect(workspace.tabs().length).toBe(2)
    expect(questions[0]!.buttons).toEqual(["Commit", "Roll back", "Cancel"])
    answer = "Commit"
    await workspace.closeTab(workspace.activeTab()!)
    expect(workspace.tabs().length).toBe(1)
    const [result] = await run("SELECT id FROM t")
    const outcome = result!.outcome()
    expect(outcome.kind === "rows" && outcome.rows.rows.length).toBe(1)
  })
})

describe("saving queries (#61)", () => {
  function setEditorText(text: string) {
    const { document } = workspace.activeTab()!.highlighter
    workspace.activeTab()!.highlighter.edit([{ start: 0, end: document.text.length, text }])
  }

  test("reports a notice when saving with no active tab", async () => {
    expect(await workspace.saveQuery()).toBe(false)
    expect(workspace.notice()).toBe("Connect to a database first")
  })

  test("saves to a .sql file, appends missing extension, and reuses the path on next save", async () => {
    const calls: Array<{ suggestedName: string; initialDirectory?: string }> = []
    let nextPath: string | null = join(dir, "out", "users")
    const ws = createWorkspace({
      drivers: [sqliteDriver],
      loadSecrets: async () => ({}),
      createWorker: () => new Worker(sqliteWorkerUrl) as unknown as WorkerLike,
      resultLimits: () => resultLimits,
      recordHistory: (entry) => recordHistory(entry),
      selectSavePath: async (suggestedName, initialDirectory) => {
        calls.push({ suggestedName, initialDirectory })
        return nextPath
      },
      async ask(options) {
        questions.push(options)
        if (answer instanceof Error) throw answer
        return options.buttons.indexOf(answer)
      },
    })
    workspace = ws

    await ws.connect(saved())
    const tab = ws.activeTab()!
    expect(tab.view().filePath).toBeNull()
    expect(tab.view().dirty).toBe(false)

    tab.highlighter.edit([{ start: 0, end: 0, text: "SELECT * FROM t;\n" }])
    expect(tab.view().dirty).toBe(true)

    // Cancel leaves state untouched and writes nothing.
    nextPath = null
    expect(await ws.saveQuery()).toBe(false)
    expect(tab.view().filePath).toBeNull()
    expect(tab.view().dirty).toBe(true)
    expect(readdirSync(join(dir, "out"))).toEqual([])

    // Missing extension gets ".sql".
    const expectedPath = join(dir, "out", "users.sql")
    nextPath = join(dir, "out", "users")
    expect(await ws.saveQuery()).toBe(true)
    expect(calls.at(-1)).toEqual({ suggestedName: "Query 1.sql", initialDirectory: undefined })
    expect(tab.view().filePath).toBe(expectedPath)
    expect(tab.view().dirty).toBe(false)
    expect(readFileSync(expectedPath, "utf8")).toBe("SELECT * FROM t;\n")
    expect(ws.notice()).toBe(`Saved to ${expectedPath}`)

    // Editing marks dirty; reverting clears dirty.
    tab.highlighter.edit([{ start: tab.highlighter.document.text.length, end: tab.highlighter.document.text.length, text: "SELECT 2;" }])
    expect(tab.view().dirty).toBe(true)
    tab.highlighter.edit([{ start: "SELECT * FROM t;\n".length, end: tab.highlighter.document.text.length, text: "" }])
    expect(tab.view().dirty).toBe(false)

    // Subsequent save overwrites in place without reopening the dialog.
    const callsBefore = calls.length
    tab.highlighter.edit([{ start: 0, end: tab.highlighter.document.text.length, text: "SELECT id FROM t;" }])
    expect(await ws.saveQuery()).toBe(true)
    expect(calls.length).toBe(callsBefore)
    expect(readFileSync(expectedPath, "utf8")).toBe("SELECT id FROM t;")
    expect(tab.view().dirty).toBe(false)

    // Save As opens the dialog seeded with the current file name and folder, preserving explicit extension.
    const otherPath = join(dir, "out", "report.pgsql")
    nextPath = otherPath
    expect(await ws.saveQuery({ saveAs: true })).toBe(true)
    expect(calls.at(-1)).toEqual({ suggestedName: "users.sql", initialDirectory: join(dir, "out") })
    expect(tab.view().filePath).toBe(otherPath)
    expect(readFileSync(otherPath, "utf8")).toBe("SELECT id FROM t;")
  })

  test("preserves existing file path and dirty state when saving fails", async () => {
    const validPath = join(dir, "out", "good.sql")
    const missingDirPath = join(dir, "does-not-exist", "bad.sql")
    let nextPath: string | null = validPath
    workspace = createWorkspace({
      drivers: [sqliteDriver],
      loadSecrets: async () => ({}),
      createWorker: () => new Worker(sqliteWorkerUrl) as unknown as WorkerLike,
      resultLimits: () => resultLimits,
      recordHistory: (entry) => recordHistory(entry),
      selectSavePath: async () => nextPath,
      async ask(options) {
        questions.push(options)
        return options.buttons.indexOf(answer)
      },
    })

    await workspace.connect(saved())
    setEditorText("SELECT 1;")
    expect(await workspace.saveQuery()).toBe(true)

    setEditorText("SELECT 2;")
    nextPath = missingDirPath
    expect(await workspace.saveQuery({ saveAs: true })).toBe(false)
    expect(workspace.error()?.title).toBe("Save failed")
    expect(workspace.activeTab()!.view().filePath).toBe(validPath)
    expect(workspace.activeTab()!.view().dirty).toBe(true)
    expect(readFileSync(validPath, "utf8")).toBe("SELECT 1;")
  })

  test("prompts before closing or quitting a tab with unsaved changes to a saved file", async () => {
    savePath = join(dir, "out", "work.sql")
    await workspace.connect(saved())
    const tab = workspace.activeTab()!

    // Untouched scratch tab closes without prompting when dirty.
    setEditorText("SELECT 1;")
    await workspace.closeTab(tab)
    expect(questions).toEqual([])
    expect(workspace.tabs()).toEqual([])

    // Saved file with edits prompts on close and quit.
    await workspace.connect(saved())
    const fileTab = workspace.activeTab()!
    setEditorText("SELECT 1;")
    expect(await workspace.saveQuery()).toBe(true)
    setEditorText("SELECT 2;")

    answer = "Cancel"
    await workspace.closeTab(fileTab)
    expect(workspace.tabs()).toHaveLength(1)
    expect(questions.at(-1)!.buttons).toEqual(["Save", "Don't save", "Cancel"])
    expect(readFileSync(savePath, "utf8")).toBe("SELECT 1;")

    answer = "Cancel"
    expect(await workspace.confirmQuit()).toBe(false)
    expect(readFileSync(savePath, "utf8")).toBe("SELECT 1;")

    answer = "Save"
    await workspace.closeTab(fileTab)
    expect(workspace.tabs()).toEqual([])
    expect(readFileSync(savePath, "utf8")).toBe("SELECT 2;")

    // Don't save discards edits and leaves the file as last saved.
    await workspace.connect(saved())
    setEditorText("SELECT 10;")
    expect(await workspace.saveQuery()).toBe(true)
    setEditorText("SELECT 20;")
    answer = "Don't save"
    await workspace.closeTab(workspace.activeTab()!)
    expect(workspace.tabs()).toEqual([])
    expect(readFileSync(savePath, "utf8")).toBe("SELECT 10;")
  })

  test("asks before replacing an existing file created by appending .sql", async () => {
    const existing = join(dir, "out", "users.sql")
    writeFileSync(existing, "PRECIOUS", "utf8")
    savePath = join(dir, "out", "users")

    await workspace.connect(saved())
    const tab = workspace.activeTab()!
    setEditorText("SELECT 1;")

    answer = "Cancel"
    expect(await workspace.saveQuery()).toBe(false)
    expect(questions.at(-1)).toMatchObject({
      message: "users.sql already exists",
      buttons: ["Replace", "Cancel"],
    })
    expect(readFileSync(existing, "utf8")).toBe("PRECIOUS")
    expect(tab.view().filePath).toBeNull()
    expect(tab.view().dirty).toBe(true)

    answer = "Replace"
    expect(await workspace.saveQuery()).toBe(true)
    expect(readFileSync(existing, "utf8")).toBe("SELECT 1;")
    expect(tab.view().filePath).toBe(existing)
    expect(tab.view().dirty).toBe(false)

    // When the dialog itself returned the full .sql path, do not ask a second time.
    questions = []
    savePath = existing
    setEditorText("SELECT 2;")
    expect(await workspace.saveQuery({ saveAs: true })).toBe(true)
    expect(questions).toEqual([])
    expect(readFileSync(existing, "utf8")).toBe("SELECT 2;")
  })

  test("preserves a symbolic link and updates the file it points to", async () => {
    const targetDir = join(dir, "real-dir")
    mkdirSync(targetDir)
    const realPath = join(targetDir, "real.sql")
    const linkPath = join(dir, "out", "link.sql")
    writeFileSync(realPath, "OLD", "utf8")
    try {
      symlinkSync(realPath, linkPath)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EPERM") return
      throw error
    }

    savePath = linkPath
    await workspace.connect(saved())
    setEditorText("SELECT 'updated';")
    expect(await workspace.saveQuery()).toBe(true)
    expect(lstatSync(linkPath).isSymbolicLink()).toBe(true)
    expect(readFileSync(realPath, "utf8")).toBe("SELECT 'updated';")
    expect(workspace.activeTab()!.view().filePath).toBe(linkPath)
  })

  test.skipIf(process.platform === "win32")("preserves permissions of an existing file", async () => {
    const privatePath = join(dir, "out", "private.sql")
    writeFileSync(privatePath, "OLD", "utf8")
    chmodSync(privatePath, 0o600)

    savePath = privatePath
    await workspace.connect(saved())
    setEditorText("SELECT 'secret';")
    expect(await workspace.saveQuery()).toBe(true)
    expect(readFileSync(privatePath, "utf8")).toBe("SELECT 'secret';")
    expect(statSync(privatePath).mode & 0o777).toBe(0o600)
  })
})

describe("DuckDB", () => {
  const duckdb = () => saved({ id: "duck", driverId: "duckdb", config: { path: join(dir, "test.duckdb") } })

  beforeEach(async () => {
    await duckdbDriver.createDatabase!(join(dir, "test.duckdb"))
    const createWorker = shareWorker(() => new Worker(duckdbWorkerUrl) as unknown as WorkerLike)
    workspace = createWorkspace({
      drivers: [duckdbDriver],
      loadSecrets: async () => ({}),
      createWorker,
      resultLimits: () => resultLimits,
      recordHistory: (entry) => recordHistory(entry),
      selectSavePath: async () => savePath,
      ask: async () => 0,
    })
  })

  test("runs statements in tabs that share the file, and browses it", async () => {
    await workspace.connect(duckdb())
    await run("CREATE TABLE t (id INTEGER); INSERT INTO t SELECT * FROM range(3)")
    expect(workspace.activeTab()!.view().results.map((each) => each.outcome())).toMatchObject([
      { kind: "command", rowsAffected: null },
      { kind: "command", rowsAffected: 3 },
    ])
    await workspace.newTab()
    const [result] = await run("FROM t SELECT * EXCLUDE (id), id * 2 AS twice")
    const outcome = result!.outcome()
    expect(outcome.kind === "rows" && outcome.rows.rows.length).toBe(3)

    const session = await workspace.activeTab()!.connection.driverConnection.metadata()
    expect(await session.introspect.objects("main")).toEqual([
      { schema: "main", name: "t", kind: "table" },
    ])
  })

  test("commits only when asked in manual commit mode", async () => {
    await workspace.connect(duckdb())
    await run("CREATE TABLE t (id INTEGER)")
    workspace.setAutoCommit(false)
    await run("INSERT INTO t VALUES (1)")
    expect(workspace.activeTab()!.view().session.transactionState).toBe("open")
    await workspace.rollback()
    expect(workspace.activeTab()!.view().session.transactionState).toBe("idle")
    const [result] = await run("SELECT * FROM t")
    const outcome = result!.outcome()
    expect(outcome.kind === "rows" && outcome.rows.rows.length).toBe(0)
  })

  test("points at an error in the script", async () => {
    await workspace.connect(duckdb())
    const results = await run("SELECT 1;\nSELECT 'é' FROM missing")
    expect(results.at(-1)!.outcome()).toMatchObject({
      kind: "error",
      message: expect.stringContaining("(line 2, column 17)"),
    })
  })

  test("finds the syntax error of the statement at the caret with DuckDB's parser", async () => {
    await workspace.connect(duckdb())
    const { connection } = workspace.activeTab()!
    const find = async (text: string, offset = text.length) => {
      const document = createSqlDocument(duckdbDriver.dialect, text)
      const error = await findDriverSyntaxError(connection, document, offset)
      return error && { ...error, marked: text.slice(error.from, error.to) }
    }
    expect(await find("SELECT 1;\nSELECT 'é😀' form t;")).toMatchObject({
      marked: "t",
      message: expect.stringContaining("syntax error"),
    })
    expect(await find("SELECT 1;\nSELECT 'é' form t;", 3)).toBeNull()
    expect(await find("FROM missing SELECT * EXCLUDE (id)")).toBeNull()
    expect(await find("")).toBeNull()
  })
})

describe("backing up to SQL", () => {
  /** Enough rows for a backup to be still running when the test acts on it. */
  async function connectToLargeDatabase() {
    await workspace.connect(saved())
    await run(
      "WITH RECURSIVE n(x) AS (SELECT 10 UNION ALL SELECT x + 1 FROM n WHERE x < 500000) INSERT INTO t SELECT x, 'row' FROM n",
    )
  }

  test("asks for a file and writes the chosen part to it", async () => {
    await workspace.connect(saved({ name: "Shop: a/b" }))
    workspace.openBackup({ schema: "main", table: "t" })
    expect(workspace.backup()).toMatchObject({
      scope: { schema: "main", table: "t" },
      status: { kind: "ready" },
    })
    await workspace.startBackup("structure")
    const path = join(dir, "out", "result.sql")
    expect(suggestedNames).toEqual(["Shop- a-b main.t.sql"])
    expect(workspace.backup()!.status).toEqual({ kind: "done", path, warnings: [] })
    expect(readFileSync(path, "utf8")).toContain("CREATE TABLE t")
    expect(readFileSync(path, "utf8")).not.toContain("INSERT INTO")
    workspace.closeBackup()
    expect(workspace.backup()).toBeNull()
  })

  test("goes back to the choice when no file is chosen, and shows why a backup failed", async () => {
    await workspace.connect(saved())
    workspace.openBackup()
    savePath = null
    await workspace.startBackup("all")
    expect(workspace.backup()!.status).toEqual({ kind: "ready" })
    savePath = join(dir, "missing", "b.sql")
    await workspace.startBackup("all")
    expect(workspace.backup()!.status).toEqual({
      kind: "failed",
      message: expect.stringContaining("ENOENT"),
    })
  })

  test("does not replace a file that the save dialog did not ask about", async () => {
    await workspace.connect(saved())
    const path = join(dir, "out", "result.sql")
    writeFileSync(path, "old")
    workspace.openBackup()
    answer = "Cancel"
    await workspace.startBackup("all")
    expect(questions[0]!.message).toBe("result.sql already exists")
    expect(workspace.backup()!.status).toEqual({ kind: "ready" })
    expect(readFileSync(path, "utf8")).toBe("old")
  })

  test("shows progress, stays open while it runs, and can be cancelled", async () => {
    await connectToLargeDatabase()
    workspace.openBackup()
    const running = workspace.startBackup("all")
    const status = () => workspace.backup()!.status
    for (;;) {
      const now = status()
      if (now.kind === "running" && now.progress?.rowsWritten) break
      await Bun.sleep(1)
    }
    expect(status()).toMatchObject({ progress: { object: "t" } })
    workspace.closeBackup()
    expect(status().kind).toBe("running")
    // Queries go on meanwhile.
    expect((await run("SELECT 1"))[0]!.outcome().kind).toBe("rows")
    workspace.cancelBackup()
    await running
    expect(status()).toEqual({ kind: "ready" })
    expect(readdirSync(join(dir, "out"))).toEqual([])
  })

  test("quitting asks before it stops a backup", async () => {
    await connectToLargeDatabase()
    workspace.openBackup()
    const running = workspace.startBackup("all")
    while (workspace.backup()!.status.kind !== "running") await Bun.sleep(1)
    answer = "Cancel"
    expect(await workspace.confirmQuit()).toBe(false)
    expect(workspace.backup()!.status.kind).toBe("running")
    answer = "Stop backup"
    expect(await workspace.confirmQuit()).toBe(true)
    expect(questions.map(({ message }) => message)).toEqual(Array(2).fill("A backup is running"))
    await running
    expect(readdirSync(join(dir, "out"))).toEqual([])
  })

  test("needs a connection", () => {
    workspace.openBackup()
    expect(workspace.backup()).toBeNull()
    expect(workspace.notice()).toBe("Connect to a database first")
  })
})

describe("importing from SQL", () => {
  test("runs the chosen file and shows its new tables", async () => {
    await workspace.connect(saved())
    const { schema } = workspace.activeTab()!.connection
    await schema.loadSchemas()
    await schema.toggleSchema("main")
    writeFileSync(sqlFile!, "CREATE TABLE imported (x);\nINSERT INTO imported VALUES (1);")
    await workspace.openImport()
    expect(workspace.sqlImport()).toEqual({ connectionName: "Test", path: sqlFile!, status: { kind: "ready" } })
    await workspace.startImport("undo")
    expect(workspace.sqlImport()!.status).toEqual({ kind: "done", statements: 2, warnings: [] })
    while (!schema.state().objectsBySchema.main?.some(({ name }) => name === "imported")) await Bun.sleep(5)
    workspace.closeImport()
    expect(workspace.sqlImport()).toBeNull()
  })

  test("shows an error, and can run the file again", async () => {
    await workspace.connect(saved())
    writeFileSync(sqlFile!, "CREATE TABLE a (x);\nnonsense;")
    await workspace.openImport()
    await workspace.startImport("undo")
    expect(workspace.sqlImport()!.status).toEqual({
      kind: "failed",
      message: 'Line 2: near "nonsense": syntax error. Nothing was imported.',
    })
    writeFileSync(sqlFile!, "CREATE TABLE a (x);")
    await workspace.startImport("undo")
    expect(workspace.sqlImport()!.status.kind).toBe("done")
  })

  test("opens nothing without a file, a connection or the right to write", async () => {
    await workspace.openImport()
    expect(workspace.notice()).toBe("Connect to a database first")
    await workspace.connect(saved())
    sqlFile = null
    await workspace.openImport()
    expect(workspace.sqlImport()).toBeNull()
    await workspace.connect(saved({ id: "c2", name: "Locked", readOnly: true }))
    await workspace.openImport()
    expect(workspace.notice()).toBe("Locked is read-only")
    expect(workspace.sqlImport()).toBeNull()
  })

  test("quitting asks before it stops an import", async () => {
    await workspace.connect(saved())
    writeFileSync(sqlFile!, "INSERT INTO t (name) VALUES ('row');\n".repeat(500_000))
    await workspace.openImport()
    const running = workspace.startImport("undo")
    answer = "Cancel"
    expect(await workspace.confirmQuit()).toBe(false)
    workspace.closeImport()
    expect(workspace.sqlImport()!.status.kind).toBe("running")
    answer = "Stop import"
    expect(await workspace.confirmQuit()).toBe(true)
    expect(questions.map(({ message }) => message)).toEqual(Array(2).fill("An import is running"))
    await running
    expect(workspace.sqlImport()!.status).toEqual({
      kind: "failed",
      message: "Import stopped. Nothing was imported.",
    })
    expect((await run("SELECT count(*) FROM t"))[0]!.outcome().kind).toBe("rows")
  })
})

describe("generating data", () => {
  test("lists the tables and adds rows", async () => {
    await workspace.connect(saved())
    await workspace.openGenerate({ schema: "main", table: "t" })
    expect(workspace.generate()).toEqual({
      connectionName: "Test",
      schemas: ["main"],
      schema: "main",
      tables: ["t"],
      table: "t",
      status: { kind: "ready" },
    })
    await workspace.startGenerate([{ name: "t", rows: 50 }])
    expect(workspace.generate()!.status).toEqual({
      kind: "done",
      result: { tables: [{ name: "t", rows: 50 }], warnings: [] },
    })
    workspace.closeGenerate()
    expect(workspace.generate()).toBeNull()
    await workspace.openGenerate()
    expect(workspace.generate()!.tables).toEqual(["t"])
  })

  test("needs a connection that can write, and shows an error", async () => {
    await workspace.openGenerate()
    expect(workspace.notice()).toBe("Connect to a database first")
    await workspace.connect(saved({ id: "c2", name: "Locked", readOnly: true }))
    await workspace.openGenerate()
    expect(workspace.notice()).toBe("Locked is read-only")
    expect(workspace.generate()).toBeNull()
    await workspace.connect(saved())
    await workspace.openGenerate()
    await workspace.startGenerate([{ name: "gone", rows: 1 }])
    expect(workspace.generate()!.status).toMatchObject({ kind: "failed", message: expect.stringContaining("gone") })
  })

  test("quitting asks before it stops", async () => {
    await workspace.connect(saved())
    await workspace.openGenerate()
    const running = workspace.startGenerate([{ name: "t", rows: 1_000_000 }])
    answer = "Cancel"
    expect(await workspace.confirmQuit()).toBe(false)
    answer = "Stop"
    expect(await workspace.confirmQuit()).toBe(true)
    await running
    expect(workspace.generate()!.status).toEqual({ kind: "failed", message: "Stopped. No rows were added." })
  })
})

describe("the diagram", () => {
  test("reads a table's details, newest rows and row count", async () => {
    await workspace.connect(saved())
    await workspace.openDiagram()
    const seen: TableFacts[] = []
    await workspace.inspectTable({ schema: "main", name: "t", kind: "table" }, (facts) => seen.push(facts), new AbortController().signal)
    expect(seen.at(-1)).toMatchObject({ rowCount: 2, error: null, detail: { columns: [{ name: "id" }, { name: "name" }] } })
    expect(seen.at(-1)!.preview!.rows[0]).toEqual([{ kind: "integer", value: 2 }, { kind: "null" }])
    // Each part shows as soon as it is there.
    expect(seen.map(({ detail, preview, rowCount }) => [detail, preview, rowCount].map((part) => part !== null))).toEqual([
      [true, false, false],
      [true, true, false],
      [true, true, true],
    ])
    await workspace.inspectTable({ schema: "nope", name: "t", kind: "table" }, (facts) => seen.push(facts), new AbortController().signal)
    expect(seen.at(-1)!.error).toContain("nope")
  })

  test("stops reading about a table that is no longer shown", async () => {
    const db = new Database(join(dir, "test.sqlite"))
    db.run("CREATE VIEW slow AS WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM n) SELECT x FROM n")
    db.close()
    await workspace.connect(saved())
    const controller = new AbortController()
    const seen: TableFacts[] = []
    const reading = workspace.inspectTable({ schema: "main", name: "slow", kind: "view" }, (facts) => seen.push(facts), controller.signal)
    while (!seen.at(-1)?.preview) await Bun.sleep(10)
    controller.abort()
    await reading
    expect(seen.at(-1)).toMatchObject({ rowCount: null, error: null })
  })

  test("shows the tables of a schema until something else needs the editor", async () => {
    await workspace.openDiagram()
    expect(workspace.notice()).toBe("Connect to a database first")
    await workspace.connect(saved())
    await workspace.openDiagram()
    const { schema, status } = workspace.diagram()!
    expect(schema).toBe("main")
    expect(status.kind === "ready" && status.model.tables.map(({ name }) => name)).toEqual(["t"])
    workspace.closeDiagram()
    expect(workspace.diagram()).toBeNull()
    await workspace.openDiagram("main")
    await workspace.openQuery("SELECT 1")
    expect(workspace.diagram()).toBeNull()
    const loading = workspace.openDiagram("main")
    workspace.closeDiagram()
    await loading
    expect(workspace.diagram()).toBeNull()
  })
})

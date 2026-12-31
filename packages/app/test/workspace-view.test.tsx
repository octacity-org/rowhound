import { afterEach, beforeEach, describe, expect, test, vi } from "vitest"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { flush } from "solid-js"
import { encodeValue, type Driver, type QueryHandle, type Row } from "@rowhound/driver-api"
import type { DataGridProps } from "@solo/solid"
import type { SavedConnection } from "../src/connections/store"
import { DEFAULT_RESULT_LIMITS } from "../src/results/result-set"
import { getShellTheme } from "../src/shell/theme"
import { createWorkspace, type Workspace } from "../src/workspace/workspace"
import {
  EditorPane,
  ResultsPane,
  SchemaPane,
  StatusLine,
  WorkspaceHeader,
} from "../src/workspace/WorkspaceView"
import { findByTestId, mountApp, subtreeText, type TestMockRenderer } from "./test-renderer"

/** The props of the grid created last: the mock renderer cannot send native events. */
const grid = vi.hoisted(() => ({ props: null as DataGridProps | null }))
/** Every button's latest click handler, by test id. */
const clicks = vi.hoisted(() => new Map<string, () => void>())
/** The context menu created last. */
const menu = vi.hoisted(() => ({
  labels: [] as string[],
  select: (_id: string) => {},
}))

vi.mock("@solo/solid", async (original) => {
  const solo = await original<typeof import("@solo/solid")>()
  return {
    ...solo,
    measureText: (texts: string[]) => texts.map((text) => text.length * 7),
    createContextMenu: (items: { id: string; label: string }[], select: (id: string) => void) => {
      menu.labels = items.map((item) => item.label)
      menu.select = select
      return { show: async () => null, dismiss() {}, dispose() {} }
    },
    Button: (props: Parameters<typeof solo.Button>[0]) => {
      if (props.testId) clicks.set(props.testId, () => props.onClick?.({} as never))
      return solo.Button(props)
    },
    DataGrid: (props: DataGridProps) => {
      grid.props = props
      return solo.DataGrid(props)
    },
  }
})

function query(sql: string): QueryHandle {
  executed.push(sql)
  if (sql.startsWith("EXPLAIN")) {
    let rows: Row[] | null = planRows(sql.includes("ANALYZE"))
    return {
      async columns() {
        const position = sql.indexOf("BAD") + 1
        if (position > 0) throw { kind: "syntax", message: "syntax error at BAD", position }
        return [{ name: "QUERY PLAN", type: "json" }]
      },
      async fetch() {
        const page = rows
        rows = null
        return page
      },
      rowsAffected: async () => null,
    }
  }
  const total = Number(/^SELECT (\d+)/.exec(sql)?.[1] ?? 0)
  let next = 0
  return {
    async columns() {
      if (sql === "BAD") throw { kind: "other", message: "syntax error at BAD", position: 1 }
      return total > 0 ? [{ name: "id", type: "" }] : []
    },
    async fetch(maxRows) {
      if (next >= total) return null
      const rows: Row[] = []
      while (rows.length < maxRows && next < total) rows.push([{ kind: "integer", value: next++ }])
      return rows
    },
    rowsAffected: async () => 4,
  }
}

let transactionState: "idle" | "open" | "failed" = "idle"
let savePaths: string[] = []
let executed: string[] = []
let questions: string[] = []
let answer = 0

function planRows(analyzed: boolean): Row[] {
  const actual = (ms: number, rows: number) =>
    analyzed ? { "Actual Total Time": ms, "Actual Rows": rows, "Actual Loops": 1 } : {}
  const scan = {
    "Node Type": "Seq Scan",
    "Relation Name": "orders",
    Alias: "o",
    "Total Cost": 90,
    "Plan Rows": 5000,
    ...actual(30, 5000),
  }
  const plan = [
    {
      Plan: { "Node Type": "Sort", "Total Cost": 125, "Plan Rows": 500, ...actual(40, 480), Plans: [scan] },
      ...(analyzed ? { "Planning Time": 0.45, "Execution Time": 40.8 } : {}),
    },
  ]
  return [[encodeValue(plan)]]
}

const driver: Driver = {
  id: "fake",
  displayName: "Fake",
  connectionFields: [],
  dialect: { base: "sqlite", quoteIdentifier: (name) => `"${name}"` },
  async connect() {
    return {
      introspect: {
        schemas: async () => ["main"],
        objects: async () => [],
        describe: async () => ({ columns: [], indexes: [], constraints: [] }),
      },
      execute: (sql) => query(sql),
      transaction: async () => transactionState,
      close: async () => {},
    }
  },
}

const saved: SavedConnection = {
  id: "c1",
  name: "Fake DB",
  driverId: "fake",
  config: {},
  readOnly: false,
  confirmWrites: false,
}

/** Runs the driver behind the real Worker protocol, on this thread. */
async function createInProcessWorker() {
  const { serveDriver } = await import("@rowhound/driver-api")
  return () => {
    const { port1, port2 } = new MessageChannel()
    const stop = serveDriver(driver, port2 as never)
    port1.start()
    port2.start()
    return {
      postMessage: (message: unknown) => port1.postMessage(message),
      addEventListener: (type: string, listener: never) => port1.addEventListener(type, listener),
      removeEventListener: (type: string, listener: never) =>
        port1.removeEventListener(type, listener),
      terminate: () => {
        stop()
        port1.close()
      },
    }
  }
}

describe("workspace panes", () => {
  let workspace: Workspace
  let root: { renderer: TestMockRenderer; unmount: () => void }

  const text = (testId: string) => {
    const element = findByTestId(root.renderer, testId)
    return element && subtreeText(root.renderer, element)
  }

  beforeEach(async () => {
    transactionState = "idle"
    savePaths = []
    executed = []
    questions = []
    answer = 0
    const createWorker = await createInProcessWorker()
    workspace = createWorkspace({
      drivers: [driver, { ...driver, id: "postgres" }],
      loadSecrets: async () => ({}),
      createWorker: createWorker as never,
      resultLimits: () => DEFAULT_RESULT_LIMITS,
      recordHistory: () => {},
      selectSavePath: async (name) => {
        savePaths.push(name)
        return null
      },
      ask: async ({ message }) => {
        questions.push(message)
        return answer
      },
    })
    const theme = () => getShellTheme("dark")
    root = mountApp(() => (
      <>
        <WorkspaceHeader workspace={workspace} theme={theme} />
        <SchemaPane workspace={workspace} theme={theme} />
        <EditorPane workspace={workspace} theme={theme} />
        <ResultsPane workspace={workspace} theme={theme} />
        <StatusLine workspace={workspace} theme={theme} />
      </>
    ))
  })

  afterEach(async () => {
    await workspace.closeAll()
    root.unmount()
  })

  async function run(sql: string) {
    const { highlighter } = workspace.activeTab()!
    highlighter.edit([{ start: 0, end: highlighter.document.text.length, text: sql }])
    await workspace.runAll()
    flush()
  }

  test("shows the schema and an editor once connected", async () => {
    expect(text("status-text")).toBe("Ready")
    await workspace.connect(saved)
    flush()
    expect(findByTestId(root.renderer, "schema-node-main")).toBeDefined()
    expect(findByTestId(root.renderer, "sql-editor-tab-1")?.type).toBe("textarea")
    expect(text("query-tab-tab-1")).toBe("Query 1 · Fake DB")
    expect(text("status-text")).toBe("Fake DB")
  })

  test("the grid gets the fetched rows, and one empty row while more can come", async () => {
    await workspace.connect(saved)
    await run("SELECT 700")
    const element = findByTestId(root.renderer, "result-grid")!
    expect(element.customProps.rowCount).toBe(501)
    expect(element.customProps.columns).toEqual([
      { key: "0", title: "id", width: 60, align: "end" },
    ])
    expect(root.renderer.elementCalls).toEqual([
      expect.objectContaining({ id: element.id, method: "setRows" }),
    ])
    expect(text("result-summary")).toMatch(/^500 rows fetched, scroll down for more · \d+ ms$/)

    const outcome = workspace.activeTab()!.view().results[0]!.outcome()
    if (outcome.kind !== "rows") throw new Error(outcome.kind)
    await outcome.rows.fetchPage()
    flush()
    expect(text("result-summary")).toMatch(/^700 rows · /)
    expect(findByTestId(root.renderer, "result-grid")!.customProps.rowCount).toBe(700)
  })

  test("double-clicking a cell opens its whole value", async () => {
    await workspace.connect(saved)
    await run("SELECT 20")
    expect(findByTestId(root.renderer, "cell-viewer-text")).toBeUndefined()
    grid.props!.onCellDoubleClick!({ row: 7, column: 0, x: 0, y: 0 })
    expect(findByTestId(root.renderer, "cell-viewer-text")?.customProps.value).toBe("7")
  })

  test("the export button offers the formats, and asks where to save", async () => {
    await workspace.connect(saved)
    await run("SELECT 20")
    clicks.get("export-button")!()
    expect(menu.labels).toEqual(["Export as CSV…", "Export as JSON…", "Export as JSON Lines…"])
    menu.select("jsonl")
    await vi.waitFor(() => expect(savePaths).toEqual(["Query 1.jsonl"]))
  })

  describe("query plan (#27)", () => {
    const planOutcome = () => workspace.activeTab()!.view().results[0]!.outcome()
    async function explain(sql: string) {
      const { highlighter, editor } = workspace.activeTab()!
      highlighter.edit([{ start: 0, end: highlighter.document.text.length, text: sql }])
      // The mock renderer has no caret.
      if (editor) editor.getSelections = () => [{ anchor: 0, head: 0 }]
      await workspace.explain()
      flush()
    }

    test("only PostgreSQL connections offer it", async () => {
      await workspace.connect(saved)
      flush()
      expect(findByTestId(root.renderer, "explain-button")).toBeUndefined()
      await workspace.connect({ ...saved, id: "pg", driverId: "postgres" })
      flush()
      expect(findByTestId(root.renderer, "explain-button")).toBeDefined()
    })

    test("shows the tree with costs, and runs the query only once ANALYZE is on", async () => {
      await workspace.connect({ ...saved, driverId: "postgres" })
      await explain("SELECT 1")
      expect(executed).toEqual(["EXPLAIN (FORMAT JSON) SELECT 1"])
      expect(text("plan-node-0")).toContain("Sort")
      expect(text("plan-node-1")).toContain("Seq Scan on orders o")
      expect(text("plan-node-1")).toContain("90")
      expect(text("plan-node-1")).toContain("5,000")
      expect(text("plan-summary")).toBe("Estimates only, the query did not run")
      expect(findByTestId(root.renderer, "plan-slowest-1")).toBeDefined()
      expect(findByTestId(root.renderer, "plan-slowest-0")).toBeUndefined()

      await workspace.analyzePlan(workspace.activeTab()!, true)
      flush()
      expect(executed[1]).toBe("EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) SELECT 1")
      expect(text("plan-node-1")).toContain("30.0 ms")
      expect(text("plan-summary")).toBe("Planning 0.5 ms · Execution 40.8 ms")
      expect(questions).toEqual([])
    })

    test("asks before ANALYZE runs a statement that writes", async () => {
      await workspace.connect({ ...saved, driverId: "postgres" })
      await explain("DELETE FROM t")
      executed = []
      answer = 1
      await workspace.analyzePlan(workspace.activeTab()!, true)
      expect(questions).toEqual(["Run this on Fake DB?"])
      expect(executed).toEqual([])
      expect(planOutcome().kind).toBe("plan")
      answer = 0
      await workspace.analyzePlan(workspace.activeTab()!, true)
      expect(executed).toEqual(["EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) DELETE FROM t"])
    })

    test("a read-only connection has no ANALYZE", async () => {
      await workspace.connect({ ...saved, driverId: "postgres", readOnly: true })
      await explain("SELECT 1")
      expect(findByTestId(root.renderer, "plan-tree")).toBeDefined()
      expect(findByTestId(root.renderer, "analyze-switch")).toBeUndefined()
    })

    test("an error points into the statement, not into the EXPLAIN before it", async () => {
      await workspace.connect({ ...saved, driverId: "postgres" })
      await explain("BAD")
      expect(text("result-error")).toBe("syntax error at BAD (line 1, column 1)")
    })
  })

  test("a tab shows its open and failed transactions", async () => {
    await workspace.connect(saved)
    transactionState = "open"
    await run("SELECT 1")
    expect(text("tab-state-tab-1")).toBe("transaction open")
    transactionState = "failed"
    await run("SELECT 1")
    expect(text("tab-state-tab-1")).toBe("transaction failed")
    transactionState = "idle"
    await run("SELECT 1")
    expect(findByTestId(root.renderer, "tab-state-tab-1")).toBeUndefined()
  })

  test("the auto-commit switch changes the tab's mode", async () => {
    await workspace.connect(saved)
    flush()
    expect(findByTestId(root.renderer, "auto-commit-switch")).toBeDefined()
    workspace.setAutoCommit(false)
    flush()
    expect(text("status-text")).toBe("Fake DB · manual commit")
  })

  test("shows a tab per statement, and an error with its position", async () => {
    await workspace.connect(saved)
    await run("DELETE FROM t;\nBAD")
    expect(text("result-tab-1")).toBe("1: DELETE FROM t")
    expect(text("result-command")).toMatch(/^Done, 4 rows affected · /)
    expect(text("result-error")).toBe("syntax error at BAD (line 2, column 1)")
  })

  test("updates the tab label with the saved file name and dirty indicator", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rowhound-save-view-"))
    const target = join(dir, "users.sql")
    const theme = () => getShellTheme("dark")
    const ws = createWorkspace({
      drivers: [driver],
      loadSecrets: async () => ({}),
      createWorker: (await createInProcessWorker()) as never,
      resultLimits: () => DEFAULT_RESULT_LIMITS,
      recordHistory: () => {},
      selectSavePath: async () => target,
      ask: async () => 0,
    })
    const local = mountApp(() => <EditorPane workspace={ws} theme={theme} />)
    try {
      await ws.connect(saved)
      flush()
      const label = () => subtreeText(local.renderer, findByTestId(local.renderer, "query-tab-tab-1")!)
      expect(label()).toBe("Query 1 · Fake DB")

      ws.activeTab()!.highlighter.edit([{ start: 0, end: 0, text: "SELECT 1;" }])
      flush()
      expect(label()).toBe("Query 1 • · Fake DB")

      expect(await ws.saveQuery()).toBe(true)
      flush()
      expect(label()).toBe("users.sql · Fake DB")
      expect(readFileSync(target, "utf8")).toBe("SELECT 1;")

      ws.activeTab()!.highlighter.edit([{ start: 9, end: 9, text: " -- note" }])
      flush()
      expect(label()).toBe("users.sql • · Fake DB")
    } finally {
      await ws.closeAll()
      local.unmount()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

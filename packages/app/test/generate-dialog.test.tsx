import { describe, expect, test } from "vitest"
import { findByTestId, mountApp, subtreeText } from "./test-renderer"
import { getShellTheme } from "../src/shell/theme"
import { GenerateDialog, readTableRows } from "../src/workspace/GenerateDialog"
import type { GenerateView } from "../src/workspace/workspace"

// The mock renderer delivers no events. The workspace's tests cover what the buttons do.
describe("GenerateDialog", () => {
  function shown(view: Partial<GenerateView>) {
    const generate = {
      connectionName: "Shop",
      schemas: ["main"],
      schema: "main",
      tables: ["users", "orders"],
      status: { kind: "ready" as const },
      ...view,
    }
    const nothing = () => {}
    const root = mountApp(() => (
      <GenerateDialog
        generate={generate}
        onSchema={nothing}
        onStart={nothing}
        onCancel={nothing}
        onClose={nothing}
        theme={() => getShellTheme("dark")}
      />
    ))
    const { renderer } = root
    try {
      const ids = ["schema", "rows-users", "rows-orders", "start", "cancel"].filter((name) =>
        findByTestId(renderer, `generate-${name}`),
      )
      return { ids, text: subtreeText(renderer, renderer.elements.get(renderer.rootId!)!) }
    } finally {
      root.unmount()
    }
  }

  test("shows the tables, then progress, the result and an error", () => {
    expect(shown({}).ids).toEqual(["rows-users", "rows-orders", "start"])
    expect(shown({ schemas: ["main", "b"] }).ids).toContain("schema")
    const progress = { table: "users", rows: 1500, totalRows: 2000 }
    const running = shown({ status: { kind: "running", progress } })
    expect(running.text).toContain("1,500 of 2,000 rows, now users")
    expect(running.ids).toEqual(["cancel"])
    const result = { tables: [{ name: "users", rows: 1 }], warnings: ["Fewer"] }
    const done = shown({ status: { kind: "done", result } })
    expect(done.text).toContain("Added 1 row to users")
    expect(done.text).toContain("Fewer")
    const failed = shown({ status: { kind: "failed", message: "users: bad" } })
    expect(failed.text).toContain("users: bad")
    expect(failed.ids).toContain("start")
  })

  test("reads the numbers of rows", () => {
    const read = (rows: Record<string, string>) => readTableRows(Object.keys(rows), (table) => rows[table]!)
    expect(read({ a: "1,500", b: "", c: "0" })).toEqual([{ name: "a", rows: 1500 }])
    expect(() => read({ a: "x" })).toThrow("Rows for a must be a whole number up to 1,000,000")
    expect(() => read({ a: "1000001" })).toThrow("Rows for a")
    expect(() => read({ a: "0" })).toThrow("Give at least one table some rows")
  })
})

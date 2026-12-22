import { describe, expect, test, vi } from "vitest"
import type { QueryHistoryEntry } from "../src/history"
import { HistoryDialog } from "../src/workspace/HistoryDialog"
import { getShellTheme } from "../src/shell/theme"
import { findByTestId, mountApp, subtreeText } from "./test-renderer"

const entry = (overrides: Partial<QueryHistoryEntry>): QueryHistoryEntry => ({
  id: 1,
  connectionId: "c1",
  sql: "SELECT 1",
  startedAt: "2026-01-02T03:04:05.000Z",
  durationMs: 12,
  rowCount: 1,
  status: "ok",
  ...overrides,
})

function mount(search: (query: string) => QueryHistoryEntry[]) {
  const onOpen = vi.fn()
  const onClose = vi.fn()
  const root = mountApp(() => (
    <HistoryDialog
      open
      search={search}
      connectionName={(id) => (id === "c1" ? "Local" : undefined)}
      onOpen={onOpen}
      onClose={onClose}
      theme={() => getShellTheme("dark")}
    />
  ))
  return { root, onOpen, onClose }
}

describe("history dialog (#25)", () => {
  test("lists entries with their connection and outcome", () => {
    const { root } = mount(() => [
      entry({ id: 7 }),
      entry({ id: 6, connectionId: "gone", status: "error", rowCount: null }),
      entry({ id: 5, status: "cancelled", rowCount: null }),
    ])
    try {
      const text = (id: number) =>
        subtreeText(root.renderer, findByTestId(root.renderer, `history-entry-${id}`)!)
      expect(findByTestId(root.renderer, "history-search")?.type).toBe("input")
      expect(text(7)).toContain("SELECT 1")
      expect(text(7)).toContain("Local")
      expect(text(7)).toContain("1 row · 12 ms")
      expect(text(6)).toContain("Deleted connection")
      expect(text(6)).toContain("Failed")
      expect(text(5)).toContain("Cancelled")
    } finally {
      root.unmount()
    }
  })

  test("says when nothing is found, and why the history cannot be read", () => {
    const empty = mount(() => [])
    expect(findByTestId(empty.root.renderer, "history-empty")).toBeDefined()
    empty.root.unmount()
    const broken = mount(() => {
      throw new Error("file is not a database")
    })
    expect(
      subtreeText(broken.root.renderer, findByTestId(broken.root.renderer, "history-error")!),
    ).toContain("file is not a database")
    broken.root.unmount()
  })
})

import { expect, test } from "vitest"
import { getShellTheme } from "../src/shell/theme"
import { buildGraph } from "../src/diagram/diagram"
import { ZovaPane } from "../src/zova/ZovaPane"
import type { ZovaView } from "../src/zova/tools"
import { findByTestId, mountApp, subtreeText } from "./test-renderer"

const VIEW: ZovaView = {
  connectionName: "Shop",
  canWrite: true,
  section: "stores",
  canGoBack: false,
  page: null,
  loading: false,
  error: null,
  message: null,
  form: null,
  running: null,
}

// The mock renderer has no layout and delivers no events. zova-tools.test.ts covers the actions.
function shown(view: Partial<ZovaView>, testIds: string[] = []) {
  const root = mountApp(() => (
    <ZovaPane
      view={{ ...VIEW, ...view }}
      tools={() => null}
      selectFile={async () => null}
      selectFolder={async () => null}
      selectSavePath={async () => null}
      onClose={() => {}}
      theme={() => getShellTheme("dark")}
    />
  ))
  try {
    return {
      text: subtreeText(root.renderer, findByTestId(root.renderer, "zova")!),
      found: testIds.filter((testId) => findByTestId(root.renderer, testId)),
    }
  } finally {
    root.unmount()
  }
}

test("shows a page, without the actions that a read-only connection cannot do", () => {
  const run = async () => {}
  const page = {
    title: "Two things",
    notes: ["About them."],
    warnings: ["Careful."],
    facts: [["Size", "2 B"]] as const,
    actions: [
      { id: "add", label: "Add…", writes: true, run },
      { id: "look", label: "Look", run },
    ],
    lists: [
      {
        columns: ["Name", "Size"],
        empty: "None.",
        rows: [{ id: "a", cells: ["first", "1 B"], actions: [{ id: "drop-a", label: "Drop…", writes: true, run }] }],
      },
      { title: "Others", columns: ["Name"], empty: "No others.", rows: [] },
    ],
  }
  const actions = ["add", "look", "drop-a", "zova-back"]
  const editable = shown({ page, canGoBack: true }, actions)
  for (const text of ["Two things", "About them.", "Careful.", "2 B", "Name", "first", "1 B", "Others", "No others."]) {
    expect(editable.text).toContain(text)
  }
  expect(editable.found).toEqual(actions)
  const readOnly = shown({ page, canWrite: false }, actions)
  expect(readOnly.text).toContain("This connection is read-only")
  expect(readOnly.found).toEqual(["look"])
})

test("shows what is happening", () => {
  const action = { id: "a", label: "Build…", canStop: true, async run() {} }
  expect(shown({ loading: true }).text).toContain("Loading…")
  expect(shown({ error: "disk full" }).text).toContain("disk full")
  expect(shown({ message: "Moved 1 object" }).text).toContain("Moved 1 object")
  const running = shown({ running: { action, progress: "3 of 4" } }, ["zova-stop"])
  expect(running.text).toContain("3 of 4")
  expect(running.found).toEqual(["zova-stop"])
})

test("shows text and images", () => {
  const previews = ["zova-text", "zova-image"]
  expect(shown({ page: { title: "Note", text: "hello" } }, previews).found).toEqual(["zova-text"])
  expect(shown({ page: { title: "Dot", image: "/tmp/dot.png" } }, previews).found).toEqual(["zova-image"])
})

test("shows a graph with what is in it", () => {
  const model = buildGraph([{ id: "a", kind: "person" }], [])
  const { text, found } = shown({ page: { title: "People", graph: { model, summary: "1 of 9 nodes" } } }, ["diagram-canvas"])
  expect(text).toContain("1 of 9 nodes")
  expect(found).toEqual(["diagram-canvas"])
})

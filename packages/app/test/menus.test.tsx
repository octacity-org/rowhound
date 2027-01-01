import { beforeEach, describe, expect, test, vi } from "vitest"
import type { EventPayload, TextareaController, ViewProps } from "@solo/solid"
import type { Driver } from "@rowhound/driver-api"
import { ConnectionManager } from "../src/connections/ConnectionManager"
import type { ConnectionFolder, ConnectionStore, SavedConnection } from "../src/connections/store"
import { editMenu } from "../src/editor/edit-menu"
import { getShellTheme } from "../src/shell/theme"
import { showMenu } from "../src/ui/context-menu"
import { ErrorDialog } from "../src/ui/ErrorDialog"
import { findByTestId, mountApp, subtreeText } from "./test-renderer"

const solo = vi.hoisted(() => ({
  labels: [] as string[],
  select: (_id: string) => {},
  clipboard: "",
  /** Every view's mouse-down handler and every button's click handler, by test id. */
  mouseDown: new Map<string, (event: unknown) => void>(),
  clicks: new Map<string, () => void>(),
}))

vi.mock("@solo/solid", async (original) => {
  const real = await original<typeof import("@solo/solid")>()
  return {
    ...real,
    createContextMenu: (items: { id?: string; label?: string }[], select: (id: string) => void) => {
      solo.labels = items.map((item) => item.label ?? "-")
      solo.select = select
      return { show: async () => null, dismiss() {}, dispose() {} }
    },
    readClipboardText: () => solo.clipboard,
    writeClipboardText: (text: string) => {
      solo.clipboard = text
    },
    View: (props: ViewProps) => {
      const { testId, onMouseDown } = props as { testId?: string; onMouseDown?: (event: unknown) => void }
      if (testId && onMouseDown) solo.mouseDown.set(testId, onMouseDown)
      return real.View(props)
    },
    Button: (props: Parameters<typeof real.Button>[0]) => {
      if (props.testId) solo.clicks.set(props.testId, () => props.onClick?.({} as never))
      return real.Button(props)
    },
  }
})

const RIGHT = { button: 2, x: 5, y: 5 } as unknown as EventPayload
const theme = () => getShellTheme("dark")
const settle = () => new Promise((resolve) => setTimeout(resolve, 0))

beforeEach(() => {
  solo.labels = []
  solo.clipboard = ""
})

describe("showMenu", () => {
  test("separates the sections that have items, and runs the chosen one", () => {
    const run = vi.fn()
    showMenu(RIGHT, [[{ id: "a", label: "A", run }], [], [{ id: "b", label: "B", run: () => {} }]])
    expect(solo.labels).toEqual(["A", "-", "B"])
    solo.select("a")
    expect(run).toHaveBeenCalledOnce()
  })
})

describe("the editor's menu", () => {
  function editor(text: string, anchor: number, head: number) {
    const state = { text, selections: [{ anchor, head }] }
    const controller = {
      revision: () => 1,
      getSelections: () => state.selections,
      setSelections: (next: typeof state.selections) => {
        state.selections = next
      },
      getText: () => state.text,
      applyEdits: (_: number, [edit]: { start: number; end: number; text: string }[], options: { selections: typeof state.selections }) => {
        state.text = state.text.slice(0, edit!.start) + edit!.text + state.text.slice(edit!.end)
        state.selections = options.selections
      },
    } as unknown as TextareaController
    const run = (id: string) => editMenu(controller).find((item) => item.id === id)!.run()
    return { state, run, controller }
  }

  test("cuts, copies and pastes at the selection, also one made backwards", () => {
    const { state, run } = editor("select one", 10, 7)
    run("edit.copy")
    expect(solo.clipboard).toBe("one")
    run("edit.cut")
    expect(state.text).toBe("select ")
    solo.clipboard = "two"
    run("edit.paste")
    expect(state.text).toBe("select two")
    expect(state.selections).toEqual([{ anchor: 10, head: 10 }])
    run("edit.selectAll")
    expect(state.selections).toEqual([{ anchor: 0, head: 10 }])
  })

  test("offers no cut or copy without a selection", () => {
    const disabled = editMenu(editor("x", 1, 1).controller).filter((item) => item.disabled)
    expect(disabled.map((item) => item.id)).toEqual(["edit.cut", "edit.copy"])
  })
})

describe("the error dialog", () => {
  test("shows the error and copies its text", () => {
    const onClose = vi.fn()
    const { renderer, unmount } = mountApp(() => (
      <ErrorDialog error={{ title: "Export failed", message: "disk full" }} onClose={onClose} theme={theme} />
    ))
    try {
      expect(subtreeText(renderer, findByTestId(renderer, "error-dialog")!)).toContain("Export failed")
      expect(subtreeText(renderer, findByTestId(renderer, "error-message")!)).toBe("disk full")
      solo.clicks.get("error-copy")!()
      expect(solo.clipboard).toBe("disk full")
      solo.clicks.get("error-close")!()
      expect(onClose).toHaveBeenCalledOnce()
    } finally {
      unmount()
    }
  })
})

describe("menus of saved connections", () => {
  const driver = {
    id: "sqlite",
    displayName: "SQLite",
    connectionFields: [{ name: "path", label: "Database file", kind: "file", required: true }],
    secretFields: ["password"],
    dialect: { base: "sqlite", quoteIdentifier: (name: string) => name },
  } as unknown as Driver
  const connection: SavedConnection = {
    id: "c1",
    name: "Shop",
    driverId: "sqlite",
    config: { path: "/data/shop.sqlite" },
    readOnly: false,
    confirmWrites: false,
  }

  function mount(answer = 0) {
    let connections = [connection]
    let folders: ConnectionFolder[] = [{ id: "f1", name: "Work", closed: false }]
    const secrets: Record<string, Record<string, string>> = { c1: { password: "test-only" } }
    const store: ConnectionStore = {
      filePath: "/tmp/connections.json",
      load: async () => connections,
      async saveConnection(saved, given = {}) {
        connections = [...connections.filter(({ id }) => id !== saved.id), saved]
        secrets[saved.id] = given
      },
      loadSecrets: async (id) => secrets[id] ?? {},
      async deleteConnection(id) {
        connections = connections.filter((saved) => saved.id !== id)
      },
      loadFolders: async () => folders,
      saveFolder: async () => {},
      async deleteFolder(id) {
        folders = folders.filter((folder) => folder.id !== id)
      },
    }
    const ask = vi.fn(async () => answer)
    const { unmount } = mountApp(() => (
      <ConnectionManager
        theme={theme}
        drivers={[driver]}
        store={store}
        connections={[connection]}
        onConnectionsChange={() => {}}
        menuActions={() => [[{ id: "connection.connect", label: "Connect", run: () => {} }]]}
        ask={ask}
      />
    ))
    return { unmount, ask, secrets, saved: () => connections, folders: () => folders }
  }

  test("offers the workspace's actions and its own", async () => {
    const { unmount, secrets, saved } = mount()
    try {
      solo.mouseDown.get("connection-item-c1")!({ button: 0 })
      expect(solo.labels).toEqual([])
      solo.mouseDown.get("connection-item-c1")!(RIGHT)
      expect(solo.labels).toEqual(["Connect", "-", "Edit…", "Duplicate", "Copy file path", "-", "Delete…"])
      solo.select("connection.copyPath")
      expect(solo.clipboard).toBe("/data/shop.sqlite")
      solo.select("connection.duplicate")
      await settle()
      const copy = saved().find(({ id }) => id !== "c1")!
      expect(copy).toMatchObject({ name: "Shop copy", config: connection.config })
      expect(secrets[copy.id]).toEqual({ password: "test-only" })
    } finally {
      unmount()
    }
  })

  test.each([[0, 0], [1, 1]])("deletes only after a yes (button %i)", async (answer, left) => {
    const { unmount, ask, saved, folders } = mount(answer)
    try {
      await settle()
      solo.mouseDown.get("connection-item-c1")!(RIGHT)
      solo.select("connection.delete")
      await settle()
      expect(ask).toHaveBeenCalledOnce()
      expect(saved().length).toBe(left)
      solo.mouseDown.get("folder-heading-f1")!(RIGHT)
      expect(solo.labels).toEqual(["Edit folder…", "-", "Delete folder…"])
      solo.select("folder.delete")
      await settle()
      expect(folders().length).toBe(left)
    } finally {
      unmount()
    }
  })
})

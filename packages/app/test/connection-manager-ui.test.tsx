import { describe, expect, test } from "vitest"
import { createSignal } from "solid-js"
import type { SystemAppearance } from "@solo/solid"
import type { Driver } from "@rowhound/driver-api"
import { findByTestId, mountApp, subtreeText } from "./test-renderer"
import { ConnectionManager } from "../src/connections/ConnectionManager"
import type { ConnectionStore, SavedConnection } from "../src/connections/store"
import { AppShell } from "../src/shell/AppShell"

const mockSqliteDriver: Driver = {
  id: "sqlite",
  displayName: "SQLite",
  connectionFields: [
    { name: "path", label: "Database file", kind: "file", required: true },
    { name: "busyTimeout", label: "Busy timeout (ms)", kind: "number", defaultValue: "5000" },
  ],
  dialect: {
    base: "sqlite",
    quoteIdentifier: (n) => `"${n}"`,
  },
  async connect() {
    throw new Error("not used in UI render test")
  },
}

const mockPgDriver: Driver = {
  id: "postgres",
  displayName: "PostgreSQL",
  connectionFields: [
    { name: "host", label: "Host", kind: "text", required: true, defaultValue: "localhost" },
    { name: "password", label: "Password", kind: "password" },
  ],
  secretFields: ["password"],
  network: { hostField: "host", portField: "port" },
  dialect: {
    base: "postgres",
    quoteIdentifier: (n) => `"${n}"`,
  },
  async connect() {
    throw new Error("not used in UI render test")
  },
}

function createFakeStore(initial: SavedConnection[]): ConnectionStore {
  let list = [...initial]
  return {
    filePath: "/tmp/connections.json",
    async load() {
      return [...list]
    },
    async saveConnection(conn) {
      const idx = list.findIndex((c) => c.id === conn.id)
      if (idx === -1) list.push(conn)
      else list[idx] = conn
    },
    async loadSecrets() {
      return {}
    },
    async deleteConnection(id) {
      list = list.filter((c) => c.id !== id)
    },
  }
}

describe("ConnectionManager UI (#19)", () => {
  test("renders interactive inputs, file browse, edit/delete actions, and file drop listener inside AppShell", () => {
    const saved: SavedConnection = {
      id: "conn-1",
      name: "Local DB",
      driverId: "sqlite",
      config: { path: "/tmp/local.sqlite" },
      label: "DEV",
      readOnly: true,
      confirmWrites: false,
    }
    const [connections, setConnections] = createSignal<SavedConnection[]>([saved])
    const [appearance] = createSignal<SystemAppearance>("dark")
    const store = createFakeStore([saved])

    const root = mountApp(() => (
      <AppShell
        appearance={appearance}
        platform="linux"
        connections={
          <ConnectionManager
            drivers={[mockSqliteDriver, mockPgDriver]}
            store={store}
            connections={connections()}
            onConnectionsChange={setConnections}
          />
        }
      />
    ))

    try {
      const mgr = findByTestId(root.renderer, "connection-manager")
      expect(mgr).toBeDefined()
      expect(mgr?.events.has("fileDrop")).toBe(true)

      // Saved connection row shows label, name, RO badge, Edit and Delete buttons
      const item = findByTestId(root.renderer, "connection-item-conn-1")
      expect(item).toBeDefined()
      const itemText = subtreeText(root.renderer, item!)
      expect(itemText).toContain("[DEV]")
      expect(itemText).toContain("Local DB")
      expect(itemText).toContain("(RO)")
      expect(findByTestId(root.renderer, "edit-connection-conn-1")).toBeDefined()
      expect(findByTestId(root.renderer, "delete-connection-conn-1")).toBeDefined()

      // Interactive <input> elements are wired with onChange listeners
      const nameInput = findByTestId(root.renderer, "connection-name-input")
      expect(nameInput?.type).toBe("input")
      expect(nameInput?.events.has("change")).toBe(true)

      const pathInput = findByTestId(root.renderer, "field-input-path")
      expect(pathInput?.type).toBe("input")
      expect(pathInput?.events.has("change")).toBe(true)
      expect(findByTestId(root.renderer, "field-browse-path")).toBeDefined()

      // Test, Save, New, and Open file buttons are present
      expect(findByTestId(root.renderer, "test-connection-button")).toBeDefined()
      expect(findByTestId(root.renderer, "save-connection-button")).toBeDefined()
      expect(findByTestId(root.renderer, "new-connection-button")).toBeDefined()
      expect(findByTestId(root.renderer, "open-db-file-button")).toBeDefined()
    } finally {
      root.unmount()
    }
  })
})

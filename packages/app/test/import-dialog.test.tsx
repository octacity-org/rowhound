import { beforeEach, describe, expect, test, vi } from "vitest"
import { flush } from "solid-js"
import { flushMutations } from "@solo/solid"
import type { Driver } from "@rowhound/driver-api"
import {
  ConnectionManager,
  type ConnectionManagerActions,
} from "../src/connections/ConnectionManager"
import type { ConnectionStore, SavedConnection } from "../src/connections/store"
import type { ImportableConnection } from "../src/import-connections"
import { getShellTheme } from "../src/shell/theme"
import type { ActionButtonProps, TextFieldProps } from "../src/ui/controls"
import { findByTestId, mountApp, subtreeText } from "./test-renderer"

/** The latest props by test id: the mock renderer cannot send native events. */
const buttons = vi.hoisted(() => new Map<string, ActionButtonProps>())
const fields = vi.hoisted(() => new Map<string, TextFieldProps>())

vi.mock("../src/ui/controls", async (original) => {
  const controls = await original<typeof import("../src/ui/controls")>()
  return {
    ...controls,
    ActionButton: (props: ActionButtonProps) => {
      if (props.testId) buttons.set(props.testId, props)
      return controls.ActionButton(props)
    },
    TextField: (props: TextFieldProps) => {
      if (props.testId) fields.set(props.testId, props)
      return controls.TextField(props)
    },
  }
})

const dialect: Driver["dialect"] = { base: "postgres", quoteIdentifier: (n) => `"${n}"` }
const connect = async () => {
  throw new Error("not used")
}
const drivers: Driver[] = [
  { id: "sqlite", displayName: "SQLite", connectionFields: [], dialect, connect },
  {
    id: "postgres",
    displayName: "PostgreSQL",
    connectionFields: [
      { name: "host", label: "Host", kind: "text", defaultValue: "localhost" },
      { name: "port", label: "Port", kind: "number", defaultValue: "5432" },
      { name: "password", label: "Password", kind: "password" },
    ],
    secretFields: ["password"],
    dialect,
    connect,
    parseUrl(url) {
      const { protocol, hostname, password } = new URL(url)
      if (protocol !== "postgres:") throw new Error(`bad URL ${url}`)
      return { config: { host: hostname }, secrets: { password } }
    },
  },
]

let saves: { connection: SavedConnection; secrets?: Record<string, string> }[]
let listed: SavedConnection[]

const store = {
  filePath: "",
  load: async () => saves.map((save) => save.connection),
  saveConnection: async (connection: SavedConnection, secrets?: Record<string, string>) => {
    saves.push({ connection, secrets })
  },
  loadSecrets: async () => ({}),
  loadFolders: async () => [],
} as unknown as ConnectionStore

function mount(find: () => ImportableConnection[] = () => []) {
  let actions!: ConnectionManagerActions
  const root = mountApp(() => (
    <ConnectionManager
      theme={() => getShellTheme("dark")}
      drivers={drivers}
      store={store}
      connections={[]}
      onConnectionsChange={(connections) => {
        listed = connections
      }}
      onReady={(ready) => {
        actions = ready
      }}
      findImportable={find}
    />
  ))
  const update = () => {
    flush()
    flushMutations(root.renderer)
  }
  const text = (testId: string) => {
    const element = findByTestId(root.renderer, testId)
    return element && subtreeText(root.renderer, element)
  }
  return { root, actions, update, text }
}

beforeEach(() => {
  saves = []
  listed = []
  buttons.clear()
  fields.clear()
})

describe("importing connections (#20)", () => {
  test("a pasted URL fills in the form", () => {
    const { root, actions, update } = mount()
    try {
      actions.newConnection()
      update()
      fields.get("connection-url-input")!.onChange("postgres://ann:pw@db.example.com/shop")
      update()
      buttons.get("fill-from-url-button")!.onClick()
      update()
      expect(fields.get("connection-name-input")!.value).toBe("db.example.com")
      expect(fields.get("field-input-host")!.value).toBe("db.example.com")
      expect(fields.get("field-input-port")!.value).toBe("5432")
      expect(fields.get("field-input-password")!.value).toBe("pw")
      expect(fields.get("field-input-password")!.masked).toBe(true)
      expect(fields.get("field-input-host")!.masked).toBeFalsy()
      // The URL holds the password, so it does not stay on screen.
      expect(fields.get("connection-url-input")!.value).toBe("")
    } finally {
      root.unmount()
    }
  })

  test("a URL no driver reads gives an error without its password", () => {
    const { root, actions, update, text } = mount()
    try {
      actions.newConnection()
      update()
      fields.get("connection-url-input")!.onChange("mysql://ann:hunter2@db/shop")
      update()
      buttons.get("fill-from-url-button")!.onClick()
      update()
      expect(text("form-errors")).toBe("No registered driver can parse this connection URL")
    } finally {
      root.unmount()
    }
  })

  test("reads the files only on request, and saves the chosen entries with their passwords", async () => {
    const entry = (name: string, alreadySaved: boolean): ImportableConnection => ({
      connection: {
        driverId: "postgres",
        name,
        config: { host: name, user: "ann" },
        secrets: { password: `pw-${name}` },
      },
      source: "/home/ann/.pgpass",
      alreadySaved,
    })
    const find = vi.fn(() => [entry("new", false), entry("known", true)])
    const { root, actions, update, text } = mount(find)
    try {
      expect(find).not.toHaveBeenCalled()
      actions.importConnections()
      update()
      expect(text("import-entry-0")).toContain("ann@new")
      expect(text("import-entry-1")).toContain("already saved")
      expect(text("import-dialog-content")).not.toContain("pw-")
      expect(buttons.get("import-button")!.label).toBe("Import 1 connection")
      buttons.get("import-button")!.onClick()
      await vi.waitFor(() => expect(listed.length).toBe(1))
      expect(saves).toMatchObject([
        {
          connection: { name: "new", driverId: "postgres", config: { host: "new", user: "ann" } },
          secrets: { password: "pw-new" },
        },
      ])
      update()
      expect(findByTestId(root.renderer, "import-dialog-content")).toBeUndefined()
    } finally {
      root.unmount()
    }
  })

  test("says when there is nothing to import", () => {
    const { root, actions, update } = mount()
    try {
      actions.importConnections()
      update()
      expect(findByTestId(root.renderer, "import-empty")).toBeDefined()
    } finally {
      root.unmount()
    }
  })
})

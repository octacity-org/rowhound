import { createSignal } from "solid-js"
import { render } from "@solo/solid"
import type { WorkerLike } from "@rowhound/driver-api"
import { postgresDriver } from "@rowhound/driver-postgres"
import { sqliteDriver } from "@rowhound/driver-sqlite"
// @ts-expect-error Vite `?worker&inline` virtual module
import SqliteWorker from "../driver-sqlite/src/worker.ts?worker&inline"
// @ts-expect-error Vite `?worker&inline` virtual module
import PostgresWorker from "../driver-postgres/src/worker.ts?worker&inline"
import { ConnectionManager } from "./src/connections/ConnectionManager"
import { createConnectionStore, type SavedConnection } from "./src/connections/store"
import { AppShell } from "./src/shell/AppShell"

const DRIVERS = [sqliteDriver, postgresDriver] as const

function createWorkerForDriver(driverId: string): WorkerLike | undefined {
  if (driverId === "sqlite") {
    return new SqliteWorker() as unknown as WorkerLike
  }
  if (driverId === "postgres") {
    return new PostgresWorker() as unknown as WorkerLike
  }
  return undefined
}

function RowhoundApp() {
  const store = createConnectionStore()
  const [connections, setConnections] = createSignal<SavedConnection[]>([])

  // Load and migrate connections.json on startup (#19).
  void store
    .load()
    .then(setConnections)
    .catch((error) => {
      console.error("Failed to load connections.json:", error)
    })

  return (
    <AppShell
      connections={
        <ConnectionManager
          drivers={DRIVERS}
          store={store}
          connections={connections()}
          onConnectionsChange={setConnections}
          createWorkerForDriver={createWorkerForDriver}
        />
      }
    />
  )
}

render(() => <RowhoundApp />, {
  appId: "org.octacity.rowhound",
  title: "Rowhound",
  width: 1200,
  height: 800,
})

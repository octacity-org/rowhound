import { createSignal } from "solid-js"
import { join } from "node:path"
import { appPaths, createSystemAppearance, render, selectSavePath, showAlert } from "@solo/solid"
import type { WorkerLike } from "@rowhound/driver-api"
import { postgresDriver } from "@rowhound/driver-postgres"
import { sqliteDriver } from "@rowhound/driver-sqlite"
import { zovaDriver } from "@rowhound/driver-zova"
// @ts-expect-error Vite `?worker&inline` virtual module
import SqliteWorker from "../driver-sqlite/src/worker.ts?worker&inline"
// @ts-expect-error Vite `?worker&inline` virtual module
import PostgresWorker from "../driver-postgres/src/worker.ts?worker&inline"
// @ts-expect-error Vite `?worker&inline` virtual module
import ZovaWorker from "../driver-zova/src/worker.ts?worker&inline"
import {
  ConnectionManager,
  type ConnectionManagerActions,
} from "./src/connections/ConnectionManager"
import { createSshPrompts, promptingSshTunnel } from "./src/connections/ssh-prompts"
import { SshPromptDialog } from "./src/connections/SshPromptDialog"
import { createConnectionStore, type SavedConnection } from "./src/connections/store"
import { openQueryHistory, type QueryHistoryStore } from "./src/history"
import { SettingsDialog } from "./src/settings/SettingsDialog"
import {
  createSettingsStore,
  DEFAULT_SETTINGS,
  resultLimits,
  type Settings,
} from "./src/settings/settings"
import { AppShell } from "./src/shell/AppShell"
import { connectionHex, getShellTheme, mixColours } from "./src/shell/theme"
import { Welcome } from "./src/shell/Welcome"
import { HistoryDialog } from "./src/workspace/HistoryDialog"
import { canExplain, createWorkspace } from "./src/workspace/workspace"
import {
  EditorPane,
  ResultsPane,
  SchemaPane,
  StatusLine,
  WorkspaceHeader,
} from "./src/workspace/WorkspaceView"

const DRIVERS = [sqliteDriver, postgresDriver, zovaDriver] as const

function createWorkerForDriver(driverId: string): WorkerLike | undefined {
  if (driverId === "sqlite") {
    return new SqliteWorker() as unknown as WorkerLike
  }
  if (driverId === "postgres") {
    return new PostgresWorker() as unknown as WorkerLike
  }
  if (driverId === "zova") {
    return new ZovaWorker() as unknown as WorkerLike
  }
  return undefined
}

/**
 * Asks about open transactions before the window closes or the app quits. Set
 * once the app has its workspace.
 */
let confirmQuit = async () => true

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

  const settingsStore = createSettingsStore()
  let settings: Settings = DEFAULT_SETTINGS
  try {
    settings = settingsStore.load()
  } catch (error) {
    console.error("Failed to load settings.json, using the defaults:", error)
  }
  const [settingsOpen, setSettingsOpen] = createSignal(false)

  const historyPath = join(appPaths().data, "history.sqlite")
  let historyStore: QueryHistoryStore | undefined
  /** Opened, and migrated, on startup. After a failure the next use tries again and reports why. */
  const history = () => (historyStore ??= openQueryHistory(historyPath))
  try {
    history()
  } catch (error) {
    console.error("Failed to open history.sqlite:", error)
  }
  const [historyOpen, setHistoryOpen] = createSignal(false)

  const sshPrompts = createSshPrompts()
  const workspace = createWorkspace({
    drivers: DRIVERS,
    loadSecrets: store.loadSecrets,
    createWorker: createWorkerForDriver,
    createSshTunnel: promptingSshTunnel(sshPrompts.ask),
    resultLimits: () => resultLimits(settings),
    recordHistory: (entry) => history().record(entry),
    selectSavePath: (suggestedName) => selectSavePath({ suggestedName }),
    ask: (options) => showAlert({ ...options, level: "warning" }),
  })
  confirmQuit = workspace.confirmQuit
  const appearance = createSystemAppearance()
  const theme = () => getShellTheme(appearance())
  let connectionActions: ConnectionManagerActions | undefined
  const headerColour = () => {
    const colour = connectionHex(workspace.activeTab()?.connection.saved.colour)
    return colour ? mixColours(colour, theme().bg, 0.22) : theme().bg
  }

  return (
    <AppShell
      appearance={appearance}
      handlers={{
        onNewConnection: () => connectionActions?.newConnection(),
        onNewDatabaseFile: () => connectionActions?.newDatabaseFile(),
        onOpenDatabaseFile: () => connectionActions?.openDatabaseFiles(),
        onImportConnections: () => connectionActions?.importConnections(),
        onOpenSettings: () => setSettingsOpen(true),
        onOpenHistory: () => setHistoryOpen(true),
        onNewQueryTab: () => void workspace.newTab(),
        onRunStatement: () => void workspace.runStatement(),
        onRunAllStatements: () => void workspace.runAll(),
        onExplainStatement: () => void workspace.explain(),
        onCancelQuery: () => void workspace.cancel(),
        onCommitTransaction: () => void workspace.commit(),
        onRollbackTransaction: () => void workspace.rollback(),
      }}
      availability={{
        canRunQuery: () => workspace.activeTab()?.view().running === false,
        canExplainQuery: () => {
          const tab = workspace.activeTab()
          return Boolean(tab && canExplain(tab.connection) && !tab.view().running)
        },
        canCancelQuery: () => workspace.activeTab()?.view().running === true,
        canManageTransaction: () => {
          const view = workspace.activeTab()?.view()
          return Boolean(view && !view.running && view.session.transactionState !== "idle")
        },
      }}
      connections={(compact) => (
        <ConnectionManager
          theme={theme}
          compact={compact()}
          activeConnectionId={workspace.activeTab()?.connection.saved.id}
          drivers={DRIVERS}
          store={store}
          connections={connections()}
          onConnectionsChange={setConnections}
          createWorkerForDriver={createWorkerForDriver}
          onConnect={(connection) => void workspace.connect(connection)}
          onReady={(actions) => {
            connectionActions = actions
          }}
        />
      )}
      schema={<SchemaPane workspace={workspace} theme={theme} />}
      header={<WorkspaceHeader workspace={workspace} theme={theme} />}
      headerColour={headerColour}
      welcome={() =>
        workspace.tabs().length > 0 ? null : (
          <Welcome
            theme={theme}
            hasConnections={connections().length > 0}
            onNewConnection={() => connectionActions?.newConnection()}
            onNewDatabaseFile={() => connectionActions?.newDatabaseFile()}
            onOpenDatabaseFile={() => connectionActions?.openDatabaseFiles()}
          />
        )
      }
      editor={<EditorPane workspace={workspace} theme={theme} />}
      results={<ResultsPane workspace={workspace} theme={theme} />}
      status={<StatusLine workspace={workspace} theme={theme} />}
      dialogs={
        <>
          <SettingsDialog
            open={settingsOpen()}
            settings={settings}
            onSave={(next) => {
              settingsStore.save(next)
              settings = next
            }}
            onClose={() => setSettingsOpen(false)}
            theme={theme}
          />
          <HistoryDialog
            open={historyOpen()}
            search={(query) => history().search({ query })}
            connectionName={(id) => connections().find((saved) => saved.id === id)?.name}
            onOpen={(entry) => {
              setHistoryOpen(false)
              const saved = connections().find(({ id }) => id === entry.connectionId)
              void workspace.editQuery(entry.sql, saved)
            }}
            onClose={() => setHistoryOpen(false)}
            theme={theme}
          />
          <SshPromptDialog prompts={sshPrompts} theme={theme} />
        </>
      }
    />
  )
}

const root = render(() => <RowhoundApp />, {
  appId: "org.octacity.rowhound",
  title: "Rowhound",
  width: 1200,
  height: 800,
  minWidth: 760,
  minHeight: 480,
  async onCloseRequest() {
    if (await confirmQuit()) root.closeWindow()
  },
  // Cmd+Q, Quit menu items, and logging out of macOS.
  async onQuitRequest() {
    if (await confirmQuit()) root.quitApplication()
  },
  // The app draws its own title bar on macOS. Elsewhere this would remove the window's buttons.
  ...(process.platform === "darwin"
    ? { titlebarTransparent: true, appOwnsTitlebarDrag: true, trafficLightX: 16, trafficLightY: 16 }
    : {}),
})

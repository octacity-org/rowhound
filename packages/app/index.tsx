import { createSignal, Show } from "solid-js"
import { join } from "node:path"
import { appPaths, createSystemAppearance, render, selectFiles, selectSavePath, showAlert } from "@solo/solid"
import { shareWorker, type WorkerLike } from "@rowhound/driver-api"
import { duckdbDriver } from "@rowhound/driver-duckdb"
import { postgresDriver } from "@rowhound/driver-postgres"
import { sqliteDriver } from "@rowhound/driver-sqlite"
import { zovaDriver } from "@rowhound/driver-zova"
// @ts-expect-error Vite `?worker&inline` virtual module
import SqliteWorker from "../driver-sqlite/src/worker.ts?worker&inline"
// @ts-expect-error Vite `?worker&inline` virtual module
import DuckDbWorker from "../driver-duckdb/src/worker.ts?worker&inline"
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
import { buildSelectTop100Sql } from "./src/schema/schema-tree"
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
import { BackupDialog } from "./src/workspace/BackupDialog"
import { DiagramPane } from "./src/diagram/DiagramPane"
import { GenerateDialog } from "./src/workspace/GenerateDialog"
import { SqlImportDialog } from "./src/workspace/SqlImportDialog"
import { HistoryDialog } from "./src/workspace/HistoryDialog"
import { connectionMenu } from "./src/workspace/connection-menu"
import {
  canExplain,
  createWorkspace,
  hasZovaTools,
  type AskOptions,
} from "./src/workspace/workspace"
import { ErrorDialog } from "./src/ui/ErrorDialog"
import { ZovaPane } from "./src/zova/ZovaPane"
import {
  EditorPane,
  ResultsPane,
  SchemaPane,
  StatusLine,
  WorkspaceHeader,
} from "./src/workspace/WorkspaceView"

const DRIVERS = [sqliteDriver, duckdbDriver, postgresDriver, zovaDriver] as const

// Where a package puts DuckDB's addon, to load it with the library that the user installed.
Bun.env.ROWHOUND_DUCKDB_FOLDER = join(appPaths().data, "duckdb")

/** DuckDB lets a file be open once per program, so all its sessions run in one Worker. */
const createDuckDbWorker = shareWorker(() => new DuckDbWorker() as unknown as WorkerLike)

function createWorkerForDriver(driverId: string): WorkerLike | undefined {
  if (driverId === "sqlite") {
    return new SqliteWorker() as unknown as WorkerLike
  }
  if (driverId === "duckdb") {
    return createDuckDbWorker()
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

const [fullscreen, setFullscreen] = createSignal(false)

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
  const ask = (options: AskOptions) => showAlert({ ...options, level: "warning" })
  const workspace = createWorkspace({
    drivers: DRIVERS,
    loadSecrets: store.loadSecrets,
    createWorker: createWorkerForDriver,
    createSshTunnel: promptingSshTunnel(sshPrompts.ask),
    resultLimits: () => resultLimits(settings),
    recordHistory: (entry) => history().record(entry),
    selectSavePath: (suggestedName, initialDirectory) =>
      selectSavePath({ suggestedName, ...(initialDirectory ? { initialDirectory } : {}) }),
    selectSqlFile: async () =>
      (await selectFiles({ multiple: false, prompt: "Import" }))?.[0] ?? null,
    ask,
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
      fullscreen={fullscreen}
      handlers={{
        onNewConnection: () => connectionActions?.newConnection(),
        onNewDatabaseFile: () => connectionActions?.newDatabaseFile(),
        onOpenDatabaseFile: () => connectionActions?.openDatabaseFiles(),
        onImportConnections: () => connectionActions?.importConnections(),
        onBackUp: () => workspace.openBackup(),
        onImportSql: () => void workspace.openImport(),
        onGenerateData: () => void workspace.openGenerate(),
        onShowDiagram: () => void workspace.openDiagram(),
        onShowZova: () => void workspace.openZova(),
        onOpenSettings: () => setSettingsOpen(true),
        onOpenHistory: () => setHistoryOpen(true),
        onNewQueryTab: () => void workspace.newTab(),
        onSaveQuery: () => void workspace.saveQuery(),
        onSaveQueryAs: () => void workspace.saveQuery({ saveAs: true }),
        onRunStatement: () => void workspace.runStatement(),
        onRunAllStatements: () => void workspace.runAll(),
        onExplainStatement: () => void workspace.explain(),
        onCancelQuery: () => void workspace.cancel(),
        onCommitTransaction: () => void workspace.commit(),
        onRollbackTransaction: () => void workspace.rollback(),
      }}
      availability={{
        canSaveQuery: () => workspace.activeTab() !== null,
        canBackUp: () => workspace.activeTab() !== null,
        canImportSql: () => workspace.activeTab()?.connection.saved.readOnly === false,
        canGenerateData: () => workspace.activeTab()?.connection.saved.readOnly === false,
        canShowDiagram: () => workspace.activeTab() !== null,
        canShowZova: () => {
          const connection = workspace.activeTab()?.connection
          return connection !== undefined && hasZovaTools(connection)
        },
        canRunQuery: () => !workspace.covered() && workspace.activeTab()?.view().running === false,
        canExplainQuery: () => {
          const tab = workspace.activeTab()
          return Boolean(tab && !workspace.covered() && canExplain(tab.connection) && !tab.view().running)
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
          menuActions={(connection) => connectionMenu(workspace, connection)}
          ask={ask}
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
      covered={workspace.covered}
      cover={
        <>
          <Show when={workspace.diagram()}>
            <DiagramPane
              diagram={workspace.diagram()!}
              onSchema={(schema) => void workspace.openDiagram(schema)}
              onSelectTop100={(table) => {
                const quote = workspace.activeTab()!.connection.driver.dialect.quoteIdentifier
                const sql = buildSelectTop100Sql(workspace.diagram()!.schema, table, quote)
                void workspace.openQuery(sql)
              }}
              onClose={workspace.closeDiagram}
              theme={theme}
            />
          </Show>
          <Show when={workspace.zova()}>
            <ZovaPane
              view={workspace.zova()!}
              tools={workspace.zovaTools}
              selectFile={async () => (await selectFiles({ multiple: false }))?.[0] ?? null}
              selectFolder={async () => (await selectFiles({ multiple: false, directories: true }))?.[0] ?? null}
              selectSavePath={(suggestedName) => selectSavePath({ suggestedName })}
              onClose={workspace.closeZova}
              theme={theme}
            />
          </Show>
        </>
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
          <BackupDialog
            backup={workspace.backup()}
            onStart={(contents) => void workspace.startBackup(contents)}
            onCancel={workspace.cancelBackup}
            onClose={workspace.closeBackup}
            theme={theme}
          />
          <SqlImportDialog
            sqlImport={workspace.sqlImport()}
            onStart={(onError) => void workspace.startImport(onError)}
            onCancel={workspace.cancelImport}
            onClose={workspace.closeImport}
            theme={theme}
          />
          <GenerateDialog
            generate={workspace.generate()}
            onSchema={(schema) => void workspace.selectGenerateSchema(schema)}
            onStart={(tables) => void workspace.startGenerate(tables)}
            onCancel={workspace.cancelGenerate}
            onClose={workspace.closeGenerate}
            theme={theme}
          />
          <SshPromptDialog prompts={sshPrompts} theme={theme} />
          <ErrorDialog error={workspace.error()} onClose={workspace.dismissError} theme={theme} />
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
  onPlacementChange: () => setFullscreen(root.isFullscreen()),
  // The app draws its own title bar on macOS. Elsewhere this would remove the window's buttons.
  ...(process.platform === "darwin"
    ? { titlebarTransparent: true, appOwnsTitlebarDrag: true, trafficLightX: 16, trafficLightY: 16 }
    : {}),
})

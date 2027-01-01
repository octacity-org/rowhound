import {
  chmodSync,
  lstatSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { dirname, extname, join } from "node:path"
import { createSignal, type Accessor } from "solid-js"
import {
  createDriverError,
  toDriverError,
  type BackupContents,
  type BackupOptions,
  type BackupProgress,
  type GenerateOptions,
  type GenerateProgress,
  type GenerateResult,
  type ImportOptions,
  type ObjectDetail,
  type ImportProgress,
  type Column,
  type Driver,
  type DriverError,
  type DriverQueryHandle,
  type DriverSession,
  type ExportFormat,
  type Row,
  type SshTunnelFactory,
  type WorkerLike,
} from "@rowhound/driver-api"
import type { StatementRange } from "@rowhound/sql-syntax"
import type { TextareaController } from "@solo/solid"
import { buildDiagram, type DiagramModel } from "../diagram/diagram"
import { createOpenConnection, type OpenConnection } from "../connections/open-connection"
import { SSH_SECRET_FIELDS, type SavedConnection } from "../connections/store"
import { createZovaClient } from "../zova/client"
import { createZovaTools, type ZovaToolsController, type ZovaView } from "../zova/tools"
import { createHighlighter, type Highlighter } from "../editor/highlight"
import { errorOffset, lineAndColumn, statementsToRun } from "../editor/statements"
import type { QueryHistoryInput } from "../history"
import { parsePostgresQueryPlan, type QueryPlan } from "../query-plan"
import { createResultSet, type ResultLimits, type ResultSet } from "../results/result-set"
import { describeBusyLock, evaluateQuerySafeguards } from "../safeguards"
import { tableQuery, type TableRef } from "../schema/table-query"
import type { TabSessionSnapshot } from "../session-manager"
import type { ShownError } from "../ui/ErrorDialog"

export type StatementOutcome =
  | { kind: "running" }
  | { kind: "rows"; rows: ResultSet; durationMs: number }
  | { kind: "command"; rowsAffected: number | null; durationMs: number }
  | { kind: "plan"; plan: QueryPlan; statement: StatementRange; durationMs: number }
  | { kind: "error"; message: string; durationMs: number }

/** What one statement of a run gave. */
export interface StatementResult {
  readonly sql: string
  outcome: Accessor<StatementOutcome>
}

export interface TabView {
  running: boolean
  /** Rows written by the export that is running. */
  exportedRows: number | null
  /** Path of the `.sql` file associated with this tab, once saved. */
  filePath: string | null
  /** Whether the editor text differs from the last saved content (or empty for an unsaved tab). */
  dirty: boolean
  session: TabSessionSnapshot
  /** The latest run, one result per statement. */
  results: readonly StatementResult[]
  activeResult: StatementResult | null
}

export interface QueryTab {
  readonly id: string
  readonly title: string
  readonly connection: OpenConnection
  /** Holds the script, kept in step with the editor. */
  readonly highlighter: Highlighter
  /** The mounted editor, set by its component. */
  editor: TextareaController | null
  view: Accessor<TabView>
}

export type BackupStatus =
  | { kind: "ready" }
  | { kind: "running"; progress: BackupProgress | null }
  | { kind: "done"; path: string; warnings: readonly string[] }
  | { kind: "failed"; message: string }

export type ImportStatus =
  | { kind: "ready" }
  | { kind: "running"; progress: ImportProgress | null }
  | { kind: "done"; statements: number; warnings: readonly string[] }
  | { kind: "failed"; message: string }

/** The import dialog's state. */
export interface ImportView {
  readonly connectionName: string
  readonly path: string
  readonly status: ImportStatus
}

export type GenerateStatus =
  | { kind: "loading" }
  | { kind: "ready" }
  | { kind: "running"; progress: GenerateProgress | null }
  | { kind: "done"; result: GenerateResult }
  | { kind: "failed"; message: string }

/** The state of the dialog that generates data. */
export interface GenerateView {
  readonly connectionName: string
  readonly schemas: readonly string[]
  readonly schema: string
  readonly tables: readonly string[]
  /** The table it was opened for. */
  readonly table?: string
  readonly status: GenerateStatus
}

/** The state of the diagram of a schema's tables. */
export interface DiagramView {
  readonly connectionName: string
  readonly schemas: readonly string[]
  readonly schema: string
  readonly status:
    | { kind: "loading" }
    | { kind: "ready"; model: DiagramModel }
    | { kind: "failed"; message: string }
}

/** What the diagram tells about a table. A part is `null` until it is read. */
export interface TableFacts {
  readonly detail: ObjectDetail | null
  /** Its newest rows. */
  readonly preview: { readonly columns: readonly Column[]; readonly rows: readonly Row[] } | null
  readonly rowCount: number | null
  readonly error: string | null
}

/** The backup dialog's state. */
export interface BackupView {
  readonly connectionName: string
  readonly scope?: BackupOptions["scope"]
  readonly status: BackupStatus
}

export interface AskOptions {
  message: string
  detail: string
  buttons: string[]
}

export interface WorkspaceOptions {
  drivers: readonly Driver[]
  loadSecrets: (connectionId: string, fields: readonly string[]) => Promise<Record<string, string>>
  createWorker: (driverId: string) => WorkerLike | undefined
  createSshTunnel?: SshTunnelFactory
  /** The limits for the next result. */
  resultLimits: () => ResultLimits
  /** Saves a statement that ran. It may throw; the query's result stands either way. */
  recordHistory: (entry: QueryHistoryInput) => void
  /** Asks where to save a file, and resolves to `null` when the user cancels. */
  selectSavePath: (suggestedName: string, initialDirectory?: string) => Promise<string | null>
  /** Asks for an SQL file to import. */
  selectSqlFile: () => Promise<string | null>
  /** Shows a question and resolves to the index of the clicked button. */
  ask: (options: AskOptions) => Promise<number>
}

export interface Workspace {
  tabs: Accessor<readonly QueryTab[]>
  activeTab: Accessor<QueryTab | null>
  /** What failed last, until `dismissError`. */
  error: Accessor<ShownError | null>
  dismissError(): void
  /** A short message about the last action, for the status bar. */
  notice: Accessor<string | null>
  /** Shows a saved connection's open tab, or connects and opens one. */
  connect(saved: SavedConnection): Promise<void>
  /** Shows the connection's tab, connecting if needed, then runs `action`. A failure runs nothing. */
  withConnection(saved: SavedConnection, action: () => unknown): Promise<void>
  /** Closes the connection's tabs, until one stays open. */
  disconnect(saved: SavedConnection): Promise<void>
  activate(tab: QueryTab): void
  newTab(): Promise<void>
  /** Runs a generated query in the active tab if it is empty, otherwise in a new one. */
  openQuery(sql: string): Promise<void>
  /** Shows all rows of a table or view of the active connection, newest first. */
  openTable(table: TableRef): Promise<void>
  /**
   * Like `openQuery`, but leaves running it to the user. With `saved`, the tab
   * is one of that connection, which connects if needed.
   */
  editQuery(sql: string, saved?: SavedConnection): Promise<void>
  closeTab(tab: QueryTab): Promise<void>
  /** Closes the tabs other than `tab`, until one stays open. */
  closeOtherTabs(tab: QueryTab): Promise<void>
  reconnect(tab: QueryTab): Promise<void>
  showResult(tab: QueryTab, result: StatementResult): void
  /** Asks for a file and writes all rows of the result to it, also those not loaded yet. */
  exportResult(tab: QueryTab, result: StatementResult, format: ExportFormat): Promise<void>
  /** The open backup dialog, or `null`. */
  backup: Accessor<BackupView | null>
  /** Opens the dialog for the active connection's database, or for a part of it. */
  openBackup(scope?: BackupOptions["scope"]): void
  /** Asks for a file and writes the backup to it. */
  startBackup(contents: BackupContents): Promise<void>
  cancelBackup(): void
  /** Does nothing while the backup runs. */
  closeBackup(): void
  /** The open import dialog, or `null`. */
  sqlImport: Accessor<ImportView | null>
  /** Asks for a file and opens the import dialog for the active connection. */
  openImport(): Promise<void>
  startImport(onError: ImportOptions["onError"]): Promise<void>
  cancelImport(): void
  /** Does nothing while the import runs. */
  closeImport(): void
  /** The open dialog for generating data, or `null`. */
  generate: Accessor<GenerateView | null>
  /** Opens the dialog for the active connection's tables, or for a part of them. */
  openGenerate(scope?: { schema: string; table?: string }): Promise<void>
  selectGenerateSchema(schema: string): Promise<void>
  startGenerate(tables: GenerateOptions["tables"]): Promise<void>
  cancelGenerate(): void
  /** Does nothing while rows are being added. */
  closeGenerate(): void
  /** The open diagram, which hides the editor, or `null`. */
  diagram: Accessor<DiagramView | null>
  /** Shows a schema of the active connection as a diagram. */
  openDiagram(schema?: string): Promise<void>
  closeDiagram(): void
  /** Reads about a table of the active connection, and calls `show` after each part, until `signal`. */
  inspectTable(table: TableRef, show: (facts: TableFacts) => void, signal: AbortSignal): Promise<void>
  /** The open view of Zova's own features, which hides the editor, or `null`. */
  zova: Accessor<ZovaView | null>
  /** What the open view does, or `null`. */
  zovaTools(): ZovaToolsController | null
  /** Shows the view for the active connection, as it was left. */
  openZova(): Promise<void>
  closeZova(): void
  /** Whether something hides the editor and the results. */
  covered: Accessor<boolean>
  /**
   * Saves the active tab's SQL to its associated `.sql` file, or asks where to
   * save it first. With `saveAs`, always asks for a destination path.
   */
  saveQuery(options?: { saveAs?: boolean }): Promise<boolean>
  /** Runs the selection, or the statement at the caret. */
  runStatement(): Promise<void>
  runAll(): Promise<void>
  /** Shows the query plan of the selected statement, or the one at the caret, without running it. */
  explain(): Promise<void>
  /** Gets the shown plan again. With `analyze`, this runs the statement to measure it. */
  analyzePlan(tab: QueryTab, analyze: boolean): Promise<void>
  cancel(): Promise<void>
  commit(): Promise<void>
  rollback(): Promise<void>
  /** Off, a transaction starts before the active tab's next statement. */
  setAutoCommit(on: boolean): void
  /**
   * Asks what to do with every open transaction, then does it. Resolves to
   * whether the app may quit.
   */
  confirmQuit(): Promise<boolean>
  /** Closes every connection without asking. */
  closeAll(): Promise<void>
}

/** A tab with the state its view signal publishes. */
interface TabRecord extends QueryTab {
  title: string
  running: boolean
  saving: boolean
  exportedRows: number | null
  filePath: string | null
  savedText: string
  dirty: boolean
  results: StatementResult[]
  activeResult: StatementResult | null
  /** The results that may still fetch. */
  openRows: ResultSet[]
  /** The statement now running, for Cancel. */
  handle: DriverQueryHandle | null
  cancelled: boolean
  /** The query that Rowhound wrote to open a table in this tab. */
  tableSql: string | null
  publish(): void
}

/** How many tables a diagram asks the database about at the same time. */
const DESCRIBED_AT_ONCE = 20
const PREVIEW_ROWS = 5
const CONFIRM_TEXT_LIMIT = 500
const QUIT_CANCEL_WAIT_MS = 2000

/** A statement without the semicolon at its end. */
const withoutEnd = (sql: string) => sql.trim().replace(/;$/, "")

/** Extracts the file name from either POSIX or Windows paths. */
export function fileNameFromPath(filePath: string): string {
  const parts = filePath.split(/[\\/]/)
  return parts[parts.length - 1] || filePath
}

function ensureSqlExtension(filePath: string): string {
  return extname(filePath) === "" ? `${filePath}.sql` : filePath
}

function pathExists(filePath: string): boolean {
  try {
    lstatSync(filePath)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false
    throw error
  }
}

function writeQueryFile(filePath: string, text: string): void {
  let targetPath = filePath
  let mode: number | undefined
  if (pathExists(filePath)) {
    targetPath = realpathSync(filePath)
    mode = statSync(targetPath).mode & 0o7777
  }
  const tmpPath = join(dirname(targetPath), `.rowhound-query.${crypto.randomUUID()}.tmp`)
  try {
    writeFileSync(tmpPath, text, mode !== undefined ? { encoding: "utf8", mode } : "utf8")
    if (mode !== undefined) chmodSync(tmpPath, mode)
    renameSync(tmpPath, targetPath)
  } catch (error) {
    rmSync(tmpPath, { force: true })
    throw error
  }
}

/** Whether `parsePostgresQueryPlan` can read the plans of this connection's database. */
export function canExplain(connection: OpenConnection): boolean {
  return connection.saved.driverId === "postgres"
}

/** Whether the connection's database has the features that the Zova view shows. */
export function hasZovaTools(connection: OpenConnection): boolean {
  return connection.saved.driverId === "zova"
}

type ExplainMode = "estimate" | "analyze"

// Run as statements rather than through the driver's extras, which cannot be cancelled.
const EXPLAIN_PREFIX: Record<ExplainMode, string> = {
  estimate: "EXPLAIN (FORMAT JSON) ",
  analyze: "EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ",
}

export function createWorkspace(options: WorkspaceOptions): Workspace {
  // Plain state is the source of truth, because a signal shows a new value
  // only after Solid's next flush. Signals carry it to the views.
  let tabs: TabRecord[] = []
  let active: TabRecord | null = null
  let lastTabId = 0
  const connecting = new Set<string>()
  /** The query behind each result, for exporting it. */
  const queries = new WeakMap<ResultSet, DriverQueryHandle>()

  const [tabsView, setTabsView] = createSignal<readonly QueryTab[]>([])
  const [activeView, setActiveView] = createSignal<QueryTab | null>(null)
  const [error, setError] = createSignal<ShownError | null>(null)
  const [notice, setNotice] = createSignal<string | null>(null)

  /** Shows a failure in a dialog, in place of the last notice. */
  function showError(title: string, cause: unknown) {
    setNotice(null)
    setError({ title, message: toDriverError(cause).message })
  }

  let backup: { connection: OpenConnection; view: BackupView; controller: AbortController } | null = null
  let choosingBackupFile = false
  /** The last backup's end, which is after its unfinished file is gone. */
  let backupRun: Promise<void> = Promise.resolve()
  const [backupView, setBackupView] = createSignal<BackupView | null>(null)

  let sqlImport: { connection: OpenConnection; view: ImportView; controller: AbortController } | null = null
  let choosingImportFile = false
  let importRun: Promise<void> = Promise.resolve()
  const [importView, setImportView] = createSignal<ImportView | null>(null)

  let generate: { connection: OpenConnection; view: GenerateView; controller: AbortController } | null = null
  let generateRun: Promise<void> = Promise.resolve()
  const [generateView, setGenerateView] = createSignal<GenerateView | null>(null)

  let diagram: DiagramView | null = null
  const [diagramView, setDiagramView] = createSignal<DiagramView | null>(null)
  function showDiagram(next: DiagramView | null) {
    diagram = next
    setDiagramView(next)
    hideZova()
  }

  /** Each is kept while its connection is open, since an action can go on while the view is closed. */
  const zovaTools = new Map<OpenConnection, ZovaToolsController>()
  let zova: OpenConnection | null = null
  const [zovaView, setZovaView] = createSignal<ZovaView | null>(null)
  function hideZova() {
    const shown = zova
    zova = null
    setZovaView(null)
    if (shown) zovaTools.get(shown)?.hide()
  }

  function publishTabs() {
    setTabsView([...tabs])
    setActiveView(active)
  }

  function activate(tab: TabRecord) {
    active = tab
    showDiagram(null)
    publishTabs()
  }

  function unusedTitle(titleFor: (number: number) => string): string {
    const used = new Set(tabs.map((tab) => tab.title))
    let number = 1
    while (used.has(titleFor(number))) number++
    return titleFor(number)
  }

  async function openTab(connection: OpenConnection): Promise<TabRecord> {
    const title = unusedTitle((number) => `Query ${number}`)
    const id = `tab-${++lastTabId}`

    let session = await connection.sessions.openTab(id, title)
    const rawHighlighter = createHighlighter(connection.driver.dialect)
    const highlighter: Highlighter = {
      document: rawHighlighter.document,
      edit(edits) {
        const update = rawHighlighter.edit(edits)
        const nextDirty = rawHighlighter.document.text !== tab.savedText
        if (nextDirty !== tab.dirty) {
          tab.dirty = nextDirty
          tab.publish()
        }
        return update
      },
      setError: (error) => rawHighlighter.setError(error),
    }
    const snapshot = (): TabView => ({
      running: tab.running,
      exportedRows: tab.exportedRows,
      filePath: tab.filePath,
      dirty: tab.dirty,
      session,
      results: [...tab.results],
      activeResult: tab.activeResult,
    })
    const tab: TabRecord = {
      id,
      title,
      connection,
      highlighter,
      editor: null,
      running: false,
      saving: false,
      exportedRows: null,
      filePath: null,
      savedText: "",
      dirty: false,
      results: [],
      activeResult: null,
      openRows: [],
      handle: null,
      cancelled: false,
      tableSql: null,
      view: () => view(),
      publish() {
        session = connection.sessions.getTab(id) ?? session
        setView(snapshot())
      },
    }
    const [view, setView] = createSignal<TabView>(snapshot())
    tabs = [...tabs, tab]
    activate(tab)
    return tab
  }

  async function connect(saved: SavedConnection): Promise<void> {
    const open = tabs.find((tab) => tab.connection.saved.id === saved.id)
    if (open) {
      showDiagram(null)
      if (active?.connection !== open.connection) activate(open)
      return
    }
    if (connecting.has(saved.id)) return
    connecting.add(saved.id)
    setNotice(`Connecting to ${saved.name}…`)

    let connection: OpenConnection | null = null
    try {
      const driver = options.drivers.find((candidate) => candidate.id === saved.driverId)
      if (!driver) throw new Error(`No driver named "${saved.driverId}"`)
      const secrets = await options.loadSecrets(saved.id, [
        ...(driver.secretFields ?? []),
        ...SSH_SECRET_FIELDS,
      ])
      const opened = createOpenConnection({
        saved,
        driver,
        secrets,
        createWorker: options.createWorker,
        createSshTunnel: options.createSshTunnel,
        onSessionLost() {
          for (const tab of tabs) if (tab.connection === opened) tab.publish()
        },
      })
      connection = opened
      await openTab(opened)
      setNotice(null)
      await opened.schema.loadSchemas()
    } catch (error) {
      const { kind, message } = toDriverError(error)
      // Only the user cancels here, so that is no error to show.
      if (kind === "cancelled") setNotice(`${saved.name}: ${message}`)
      else showError(`Could not connect to ${saved.name}`, error)
      await connection?.driverConnection.close().catch(() => undefined)
    } finally {
      connecting.delete(saved.id)
    }
  }

  async function withConnection(saved: SavedConnection, action: () => unknown): Promise<void> {
    await connect(saved)
    if (active?.connection.saved.id === saved.id) await action()
  }

  async function newTab(): Promise<void> {
    if (!active) {
      setNotice("Connect to a database first")
      return
    }
    try {
      await openTab(active.connection)
      setNotice(null)
    } catch (error) {
      showError("Could not open a query tab", error)
    }
  }

  function errorMessage(tab: TabRecord, statement: StatementRange, error: DriverError): string {
    if (tab.cancelled && error.kind === "cancelled") return "Cancelled"
    const { sessions } = tab.connection
    const message = describeBusyLock(error, tab.id, sessions.listTabs())
    if (error.position === undefined) return message
    const offset = errorOffset(statement, error.position)
    const { line, column } = lineAndColumn(tab.highlighter.document.text, offset)
    return `${message} (line ${line}, column ${column})`
  }

  /**
   * Stops the tab's results from fetching. Needed before its session is
   * replaced, where an old query's number may belong to a new query.
   */
  function closeResults(tab: TabRecord) {
    for (const rows of tab.openRows) rows.close()
    tab.openRows = []
  }

  function recordHistory(tab: TabRecord, entry: Omit<QueryHistoryInput, "connectionId">) {
    try {
      options.recordHistory({ connectionId: tab.connection.saved.id, ...entry })
    } catch (error) {
      setNotice(`The query history could not be saved: ${toDriverError(error).message}`)
    }
  }

  /** Runs one statement up to its first page. Returns whether it succeeded. */
  async function runOne(
    tab: TabRecord,
    statement: StatementRange,
    explain?: ExplainMode,
  ): Promise<boolean> {
    const prefix = explain ? EXPLAIN_PREFIX[explain] : ""
    const [outcome, setOutcome] = createSignal<StatementOutcome>({ kind: "running" })
    const result: StatementResult = { sql: statement.text, outcome }
    tab.results.push(result)
    tab.activeResult = result
    tab.publish()

    const startedAt = new Date().toISOString()
    const started = performance.now()
    const durationMs = () => performance.now() - started
    const record = (status: QueryHistoryInput["status"], rowCount: number | null) => {
      // An estimate does not run the statement.
      if (explain === "estimate") return
      recordHistory(tab, {
        sql: statement.text,
        startedAt,
        durationMs: durationMs(),
        rowCount,
        status,
      })
    }
    try {
      const handle = await tab.connection.sessions.execute(tab.id, prefix + statement.text, {
        isWrite: explain !== "estimate" && statement.kind !== "read",
        resumable: withoutEnd(statement.text) === tab.tableSql,
      })
      tab.handle = handle
      if (tab.cancelled) await handle.cancel()
      // The Worker forgets a query when a fetch finds its end, so read the columns first.
      const columns = await handle.columns()
      if (columns.length === 0) {
        const rowsAffected = await handle.rowsAffected()
        setOutcome({ kind: "command", rowsAffected, durationMs: durationMs() })
        record("ok", rowsAffected)
        return true
      }
      if (explain) {
        const cell = (await handle.fetch(1))?.[0]?.[0]
        const plan = parsePostgresQueryPlan(cell?.kind === "json" ? cell.value : null)
        setOutcome({ kind: "plan", plan, statement, durationMs: durationMs() })
        record("ok", null)
        return true
      }
      const rows = createResultSet(columns, handle, options.resultLimits())
      queries.set(rows, handle)
      tab.openRows.push(rows)
      const { state, rowCount, error } = await rows.fetchPage()
      if (error) throw error
      if (state === "closed" && rowCount === 0) throw createDriverError("cancelled", "Cancelled")
      setOutcome({ kind: "rows", rows, durationMs: durationMs() })
      record("ok", state === "complete" ? rowCount : null)
      return true
    } catch (cause) {
      const error = toDriverError(cause)
      if (error.position !== undefined) error.position -= prefix.length
      const message = errorMessage(tab, statement, error)
      setOutcome({ kind: "error", message, durationMs: durationMs() })
      record(error.kind === "cancelled" ? "cancelled" : "error", null)
      return false
    } finally {
      tab.handle = null
      tab.publish()
    }
  }

  async function run(
    tab: TabRecord,
    statements: readonly StatementRange[],
    explain?: ExplainMode,
  ): Promise<void> {
    if (tab.running) {
      setNotice("A query is already running in this tab")
      return
    }
    // Claimed before the question below, so that a second run cannot start meanwhile.
    tab.running = true
    tab.cancelled = false
    setNotice(null)
    try {
      // An estimate runs nothing. ANALYZE always asks, as nobody expects a plan to write.
      const { requiresConfirmation, flaggedStatements } = evaluateQuerySafeguards(
        explain === "estimate" ? [] : statements,
        explain ? { readOnly: false, confirmWrites: true } : tab.connection.saved,
      )
      if (requiresConfirmation) {
        const text = flaggedStatements.map((statement) => statement.text).join(";\n")
        const clicked = await options.ask({
          message: `Run this on ${tab.connection.saved.name}?`,
          detail:
            text.length > CONFIRM_TEXT_LIMIT ? `${text.slice(0, CONFIRM_TEXT_LIMIT)}…` : text,
          buttons: ["Run", "Cancel"],
        })
        if (clicked !== 0) return
      }

      closeResults(tab)
      tab.results = []
      const hadTransaction = tab.connection.sessions.getTab(tab.id)!.transactionState !== "idle"
      for (const statement of statements) {
        if (!(await runOne(tab, statement, explain)) || tab.cancelled) break
      }
      const { transactionState } = tab.connection.sessions.getTab(tab.id)!
      if (tab.cancelled && hadTransaction && transactionState === "idle") {
        setNotice("Cancelling restarted the session, so its open transaction was rolled back")
      }
    } finally {
      tab.running = false
      tab.publish()
    }
  }

  /** The selected statements, or the one at the caret. */
  function selected(tab: TabRecord): StatementRange[] {
    const selection = tab.editor?.getSelections().at(-1) ?? { anchor: 0, head: 0 }
    return statementsToRun(tab.highlighter.document, selection)
  }

  async function runActive(select: (tab: TabRecord) => StatementRange[], empty: string) {
    if (!active) {
      setNotice("Connect to a database first")
      return
    }
    const statements = select(active)
    if (statements.length === 0) setNotice(empty)
    else await run(active, statements)
  }

  /** Puts `sql` in the active tab if it is empty, otherwise in a new one. */
  async function placeQuery(sql: string): Promise<TabRecord | null> {
    showDiagram(null)
    if (!active) return null
    let tab = active
    if (tab.running || tab.highlighter.document.text !== "") {
      await newTab()
      if (active === tab) return null
      tab = active
    }
    if (tab.editor) {
      // The editor's change event brings the text into the highlighter.
      tab.editor.applyEdits(tab.editor.revision(), [{ start: 0, end: 0, text: sql }])
    } else {
      tab.highlighter.edit([{ start: 0, end: 0, text: sql }])
    }
    return tab
  }

  async function openQuery(sql: string): Promise<void> {
    const tab = await placeQuery(sql)
    if (tab) await run(tab, [{ from: 0, to: sql.length, text: sql, kind: "read" }])
  }

  /** The details of a table, and the query for its rows. */
  async function describeTable(connection: OpenConnection, table: TableRef, limit?: number) {
    const { introspect } = await connection.driverConnection.metadata()
    const detail = await introspect.describe(table.schema, table.name)
    if (detail.columns.length === 0) throw new Error("This table does not exist any more.")
    const { quoteIdentifier } = connection.driver.dialect
    const sql = tableQuery(table, detail, { driverId: connection.saved.driverId, quoteIdentifier }, limit)
    return { detail, sql }
  }

  async function openTable(table: TableRef): Promise<void> {
    if (!active) {
      setNotice("Connect to a database first")
      return
    }
    const { connection } = active
    let sql: string
    try {
      sql = (await describeTable(connection, table)).sql
    } catch (error) {
      showError(`Could not open ${table.name}`, error)
      return
    }
    if (active?.connection !== connection) return
    let tab = tabs.find((tab) => tab.connection === connection && tab.highlighter.document.text === sql)
    if (tab) {
      activate(tab)
      if (tab.running) return
    } else {
      const placed = await placeQuery(sql)
      if (!placed) return
      tab = placed
      tab.title = unusedTitle((number) => (number === 1 ? table.name : `${table.name} ${number}`))
      connection.sessions.renameTab(tab.id, tab.title)
      // Nothing was typed here, so there is nothing to save.
      tab.savedText = sql
      tab.dirty = false
      tab.tableSql = withoutEnd(sql)
      tab.publish()
    }
    await run(tab, [{ from: 0, to: sql.length, text: sql, kind: "read" }])
  }

  async function exportResult(
    tab: TabRecord,
    result: StatementResult,
    format: ExportFormat,
  ): Promise<void> {
    const outcome = result.outcome()
    if (outcome.kind !== "rows") return
    const destinationPath = await options.selectSavePath(`${tab.title}.${format}`)
    if (destinationPath === null) return
    if (tab.running) {
      setNotice("A query is already running in this tab")
      return
    }
    tab.running = true
    tab.cancelled = false
    tab.exportedRows = 0
    setNotice(null)
    tab.publish()
    try {
      const fetched = await outcome.rows.takeForExport()
      const handle = queries.get(outcome.rows)!
      tab.handle = handle
      if (tab.cancelled) throw createDriverError("cancelled", "Export cancelled")
      const { rowsWritten } = await handle.export({
        format,
        destinationPath,
        fetched,
        onProgress(rows) {
          tab.exportedRows = rows
          tab.publish()
        },
      })
      const count = `${rowsWritten.toLocaleString("en-US")} ${rowsWritten === 1 ? "row" : "rows"}`
      setNotice(`Exported ${count} to ${destinationPath}`)
    } catch (error) {
      if (tab.cancelled) setNotice("Export cancelled")
      else showError("Export failed", error)
    } finally {
      tab.running = false
      tab.exportedRows = null
      tab.handle = null
      tab.publish()
    }
  }

  /** Asks where to save a `.sql` file. Resolves to `null` when the user cancels. */
  async function askSqlPath(suggestedName: string, directory?: string): Promise<string | null> {
    const chosen = await options.selectSavePath(suggestedName, directory)
    if (chosen === null) return null
    const path = ensureSqlExtension(chosen)
    // The save dialog asked about the name without the extension.
    if (path !== chosen && pathExists(path)) {
      const buttons = ["Replace", "Cancel"]
      const clicked = await options.ask({
        message: `${fileNameFromPath(path)} already exists`,
        detail: "Replacing it overwrites the existing file.",
        buttons,
      })
      if (buttons[clicked] !== "Replace") return null
    }
    return path
  }

  function setBackupStatus(status: BackupStatus) {
    if (!backup) return
    backup.view = { ...backup.view, status }
    setBackupView(backup.view)
  }

  function openBackup(scope?: BackupOptions["scope"]) {
    if (backup) return
    if (!active) {
      setNotice("Connect to a database first")
      return
    }
    const { connection } = active
    backup = {
      connection,
      view: { connectionName: connection.saved.name, scope, status: { kind: "ready" } },
      controller: new AbortController(),
    }
    setBackupView(backup.view)
  }

  async function startBackup(contents: BackupContents): Promise<void> {
    if (!backup) return
    const { connection, view } = backup
    const { scope } = view
    const part = scope ? ` ${[scope.schema, scope.table].filter((name) => name !== undefined).join(".")}` : ""
    const name = `${view.connectionName}${part}`.replace(/[\\/:*?"<>|]/g, "-")
    choosingBackupFile = true
    try {
      const destinationPath = await askSqlPath(`${name}.sql`)
      if (destinationPath === null || !backup) return
      const controller = new AbortController()
      backup.controller = controller
      setBackupStatus({ kind: "running", progress: null })
      try {
        const { warnings } = await connection.driverConnection.backup(
          { destinationPath, contents, scope },
          {
            onProgress: (progress) => setBackupStatus({ kind: "running", progress }),
            signal: controller.signal,
          },
        )
        setBackupStatus({ kind: "done", path: destinationPath, warnings })
      } catch (error) {
        setBackupStatus(
          controller.signal.aborted
            ? { kind: "ready" }
            : { kind: "failed", message: toDriverError(error).message },
        )
      }
    } catch (error) {
      // The save dialog or the question could not be shown.
      setBackupStatus({ kind: "failed", message: toDriverError(error).message })
    } finally {
      choosingBackupFile = false
    }
  }

  function setImportStatus(status: ImportStatus) {
    if (!sqlImport) return
    sqlImport.view = { ...sqlImport.view, status }
    setImportView(sqlImport.view)
  }

  async function openImport(): Promise<void> {
    if (sqlImport || choosingImportFile) return
    if (!active) {
      setNotice("Connect to a database first")
      return
    }
    const { connection } = active
    if (connection.saved.readOnly) {
      setNotice(`${connection.saved.name} is read-only`)
      return
    }
    choosingImportFile = true
    try {
      const path = await options.selectSqlFile()
      if (path === null) return
      sqlImport = {
        connection,
        view: { connectionName: connection.saved.name, path, status: { kind: "ready" } },
        controller: new AbortController(),
      }
      setImportView(sqlImport.view)
    } catch (error) {
      showError("Could not choose a file", error)
    } finally {
      choosingImportFile = false
    }
  }

  async function startImport(onError: ImportOptions["onError"]): Promise<void> {
    if (!sqlImport) return
    const { connection, view } = sqlImport
    const controller = new AbortController()
    sqlImport.controller = controller
    setImportStatus({ kind: "running", progress: null })
    try {
      const { statements, warnings } = await connection.driverConnection.import(
        { sourcePath: view.path, onError },
        {
          onProgress: (progress) => setImportStatus({ kind: "running", progress }),
          signal: controller.signal,
        },
      )
      setImportStatus({ kind: "done", statements, warnings })
    } catch (error) {
      setImportStatus({ kind: "failed", message: toDriverError(error).message })
    }
    void connection.schema.refresh()
  }

  function updateGenerate(changes: Partial<GenerateView>) {
    if (!generate) return
    generate.view = { ...generate.view, ...changes }
    setGenerateView(generate.view)
  }

  async function openDiagram(schema?: string): Promise<void> {
    if (!active) {
      setNotice("Connect to a database first")
      return
    }
    const { connection } = active
    let shown: DiagramView = {
      connectionName: connection.saved.name,
      schemas: diagram?.schemas ?? [],
      schema: schema ?? "",
      status: { kind: "loading" },
    }
    showDiagram(shown)
    /** Does nothing once another diagram, or none, is shown. */
    const update = (changes: Partial<DiagramView>) => {
      if (diagram !== shown) return false
      shown = { ...shown, ...changes }
      showDiagram(shown)
      return true
    }
    try {
      const { introspect } = await connection.driverConnection.metadata()
      const schemas = await introspect.schemas()
      const usual = schemas.find((name) => name === "public" || name === "main")
      const chosen = schema ?? usual ?? schemas[0] ?? ""
      if (!update({ schemas, schema: chosen })) return
      const objects = await introspect.objects(chosen)
      const names = objects.filter(({ kind }) => kind === "table").map(({ name }) => name)
      const details = new Map<string, ObjectDetail>()
      for (let at = 0; at < names.length; at += DESCRIBED_AT_ONCE) {
        const some = names.slice(at, at + DESCRIBED_AT_ONCE)
        const found = await Promise.all(some.map((name) => introspect.describe(chosen, name)))
        if (diagram !== shown) return
        some.forEach((name, index) => details.set(name, found[index]!))
      }
      update({ status: { kind: "ready", model: buildDiagram(chosen, details) } })
    } catch (error) {
      update({ status: { kind: "failed", message: toDriverError(error).message } })
    }
  }

  async function inspectTable(
    table: TableRef,
    show: (facts: TableFacts) => void,
    signal: AbortSignal,
  ): Promise<void> {
    if (!active) return
    const { connection } = active
    let facts: TableFacts = { detail: null, preview: null, rowCount: null, error: null }
    const add = (more: Partial<TableFacts>) => {
      facts = { ...facts, ...more }
      if (!signal.aborted) show(facts)
    }
    try {
      const { detail, sql } = await describeTable(connection, table, PREVIEW_ROWS)
      add({ detail })
      const { quoteIdentifier } = connection.driver.dialect
      const name = `${quoteIdentifier(table.schema)}.${quoteIdentifier(table.name)}`
      // On a session of its own, so that a slow table does not keep the sidebar waiting.
      await connection.driverConnection.withSession(
        async (session, stopped) => {
          const read = async (sql: string, rows: number) => {
            if (stopped.aborted) throw createDriverError("cancelled", "Stopped")
            const handle = await session.execute(sql)
            const cancel = () => void handle.cancel().catch(() => undefined)
            stopped.addEventListener("abort", cancel)
            try {
              return { columns: await handle.columns(), rows: (await handle.fetch(rows)) ?? [] }
            } finally {
              stopped.removeEventListener("abort", cancel)
            }
          }
          add({ preview: await read(sql, PREVIEW_ROWS) })
          const count = (await read(`SELECT count(*) FROM ${name}`, 1)).rows[0]?.[0]
          add({ rowCount: count?.kind === "integer" ? Number(count.value) : null })
        },
        { readOnly: true, signal },
      )
    } catch (error) {
      add({ error: toDriverError(error).message })
    }
  }

  /** Closes the connection's other sessions while `run` works, then reconnects its tabs. */
  async function withDatabaseAlone<T>(
    connection: OpenConnection,
    run: (session: DriverSession) => Promise<T>,
  ): Promise<T> {
    const own = tabs.filter((tab) => tab.connection === connection)
    for (const tab of own) {
      if (tab.running) {
        throw createDriverError("busy", `${tab.title} is running a query. Wait for it to finish, or cancel it.`)
      }
      if (connection.sessions.checkClose(tab.id).needsConfirmation) {
        throw createDriverError("busy", `${tab.title} has an open transaction. Commit it or roll it back first.`)
      }
    }
    const work = connection.driverConnection.exclusive(run)
    // The new sessions open once the work is done.
    const reconnected = own.map(async (tab) => {
      closeResults(tab)
      const reconnecting = connection.sessions.reconnectTab(tab.id)
      tab.publish()
      await reconnecting.catch(() => undefined)
      tab.publish()
    })
    try {
      return await work
    } finally {
      await Promise.all(reconnected)
    }
  }

  async function openZova(): Promise<void> {
    if (!active || !hasZovaTools(active.connection)) return
    const { connection } = active
    const { saved, driverConnection } = connection
    let tools = zovaTools.get(connection)
    if (!tools) {
      tools = createZovaTools({
        client: createZovaClient({
          connection: driverConnection,
          path: saved.config.path!,
          // A Zova file opens read-only unless its connection says otherwise.
          canWrite: !saved.readOnly && saved.config.readOnly === "false",
          alone: (run) => withDatabaseAlone(connection, run),
        }),
        connectionName: saved.name,
        ask: options.ask,
        publish() {
          if (zova === connection) setZovaView(zovaTools.get(connection)!.view())
        },
        onChanged: () => void connection.schema.refresh(),
      })
      zovaTools.set(connection, tools)
    }
    showDiagram(null)
    zova = connection
    await tools.reload()
  }

  async function openGenerate(scope?: { schema: string; table?: string }): Promise<void> {
    if (generate) return
    if (!active) {
      setNotice("Connect to a database first")
      return
    }
    const { connection } = active
    if (connection.saved.readOnly) {
      setNotice(`${connection.saved.name} is read-only`)
      return
    }
    const opened = {
      connection,
      view: {
        connectionName: connection.saved.name,
        schemas: scope ? [scope.schema] : [],
        schema: scope?.schema ?? "",
        tables: [],
        table: scope?.table,
        status: { kind: "loading" as const },
      },
      controller: new AbortController(),
    }
    generate = opened
    setGenerateView(opened.view)
    try {
      const { introspect } = await connection.driverConnection.metadata()
      const schemas = await introspect.schemas()
      if (generate !== opened) return
      updateGenerate({ schemas })
      const usual = schemas.find((name) => name === "public" || name === "main")
      await selectGenerateSchema(scope?.schema ?? usual ?? schemas[0] ?? "")
    } catch (error) {
      if (generate === opened) updateGenerate({ status: { kind: "failed", message: toDriverError(error).message } })
    }
  }

  async function selectGenerateSchema(schema: string): Promise<void> {
    const opened = generate
    if (!opened) return
    updateGenerate({ schema, tables: [], status: { kind: "loading" } })
    const isCurrent = () => generate === opened && opened.view.schema === schema
    try {
      const { introspect } = await opened.connection.driverConnection.metadata()
      const objects = await introspect.objects(schema)
      if (!isCurrent()) return
      const tables = objects.filter(({ kind }) => kind === "table").map(({ name }) => name)
      updateGenerate({ tables, status: { kind: "ready" } })
    } catch (error) {
      if (isCurrent()) updateGenerate({ status: { kind: "failed", message: toDriverError(error).message } })
    }
  }

  async function startGenerate(tables: GenerateOptions["tables"]): Promise<void> {
    if (!generate) return
    const { connection, view } = generate
    const controller = new AbortController()
    generate.controller = controller
    updateGenerate({ status: { kind: "running", progress: null } })
    try {
      const result = await connection.driverConnection.generate(
        { schema: view.schema, tables },
        {
          onProgress: (progress) => updateGenerate({ status: { kind: "running", progress } }),
          signal: controller.signal,
        },
      )
      updateGenerate({ status: { kind: "done", result } })
    } catch (error) {
      updateGenerate({ status: { kind: "failed", message: toDriverError(error).message } })
    }
  }

  async function saveTab(tab: TabRecord, saveAs: boolean): Promise<boolean> {
    if (tab.saving) return false
    tab.saving = true
    try {
      let destinationPath = saveAs ? null : tab.filePath
      if (destinationPath === null) {
        const suggestedName = tab.filePath ? fileNameFromPath(tab.filePath) : `${tab.title}.sql`
        const initialDirectory = tab.filePath ? dirname(tab.filePath) : undefined
        destinationPath = await askSqlPath(suggestedName, initialDirectory)
        if (destinationPath === null) return false
      }
      const text = tab.highlighter.document.text
      writeQueryFile(destinationPath, text)
      tab.filePath = destinationPath
      tab.savedText = text
      tab.dirty = tab.highlighter.document.text !== tab.savedText
      setNotice(`Saved to ${destinationPath}`)
      tab.publish()
      return true
    } catch (error) {
      showError("Save failed", error)
      return false
    } finally {
      tab.saving = false
    }
  }

  /** Asks what to do with unsaved changes to a saved `.sql` file. */
  async function askUnsavedChanges(
    tab: TabRecord,
    detail: string,
  ): Promise<"save" | "discard" | null> {
    const name = tab.filePath ? fileNameFromPath(tab.filePath) : tab.title
    const buttons = ["Save", "Don't save", "Cancel"]
    const clicked = await options.ask({
      message: `${name} has unsaved changes`,
      detail,
      buttons,
    })
    if (buttons[clicked] === "Save") return "save"
    return buttons[clicked] === "Don't save" ? "discard" : null
  }

  /** Asks how to end the tab's open transaction. Resolves to `null` when the user cancels. */
  async function askResolution(
    tab: TabRecord,
    detail: string,
  ): Promise<"commit" | "rollback" | null> {
    // A failed transaction can only be rolled back.
    const { transactionState } = tab.connection.sessions.checkClose(tab.id)
    const buttons =
      transactionState === "open" ? ["Commit", "Roll back", "Cancel"] : ["Roll back", "Cancel"]
    const clicked = await options.ask({
      message: `${tab.title} has an open transaction`,
      detail,
      buttons,
    })
    if (buttons[clicked] === "Commit") return "commit"
    return buttons[clicked] === "Roll back" ? "rollback" : null
  }

  /** Closing the window and quitting can both ask at once; they share one answer. */
  let quitting: Promise<boolean> | undefined
  function confirmQuit(): Promise<boolean> {
    quitting ??= endTransactions().finally(() => {
      quitting = undefined
    })
    return quitting
  }

  async function endTransactions(): Promise<boolean> {
    const open = tabs.filter((tab) => tab.connection.sessions.checkClose(tab.id).needsConfirmation)
    const resolutions: ["commit" | "rollback", TabRecord][] = []
    for (const tab of open) {
      activate(tab)
      if (tab.running) {
        setNotice(`${tab.title} is running a query. Cancel it before quitting.`)
        return false
      }
      // Solo rejects an alert while another is open. That one needs an answer first.
      const resolution = await askResolution(tab, "Quitting ends the transaction.").catch(() => null)
      if (!resolution) return false
      resolutions.push([resolution, tab])
    }
    for (const tab of tabs) {
      if (tab.saving) {
        activate(tab)
        setNotice(`${tab.title} is saving a file. Wait for it to finish before quitting.`)
        return false
      }
      if (tab.filePath === null || !tab.dirty) continue
      activate(tab)
      const answer = await askUnsavedChanges(
        tab,
        "Quitting discards changes made since the last save.",
      ).catch(() => null)
      if (!answer) return false
      if (answer === "save" && !(await saveTab(tab, false))) return false
    }
    if (backup?.view.status.kind === "running") {
      const buttons = ["Stop backup", "Cancel"]
      const clicked = await options
        .ask({
          message: "A backup is running",
          detail: "Quitting stops it, and its file is not written.",
          buttons,
        })
        .catch(() => 1)
      if (buttons[clicked] !== "Stop backup") return false
      backup.controller.abort()
    }
    if (sqlImport?.view.status.kind === "running") {
      const buttons = ["Stop import", "Cancel"]
      const clicked = await options
        .ask({
          message: "An import is running",
          detail: "Quitting stops it before the end of the file.",
          buttons,
        })
        .catch(() => 1)
      if (buttons[clicked] !== "Stop import") return false
      sqlImport.controller.abort()
    }
    if (generate?.view.status.kind === "running") {
      const buttons = ["Stop", "Cancel"]
      const clicked = await options
        .ask({
          message: "Data is being generated",
          detail: "Quitting stops it, and no rows are added.",
          buttons,
        })
        .catch(() => 1)
      if (buttons[clicked] !== "Stop") return false
      generate.controller.abort()
    }
    for (const [connection, tools] of zovaTools) {
      const { running } = tools.view()
      if (!running) continue
      const buttons = ["Stop and quit", "Cancel"]
      const clicked = await options
        .ask({
          message: `"${running.action.label.replace("…", "")}" is running on ${connection.saved.name}`,
          detail: "Quitting stops it.",
          buttons,
        })
        .catch(() => 1)
      if (buttons[clicked] !== "Stop and quit") return false
      tools.stop()
    }
    for (const [resolution, tab] of resolutions) {
      try {
        await tab.connection.sessions[resolution](tab.id)
      } catch (error) {
        // The database rolls back what is still open when the app disconnects.
        if (resolution === "rollback") continue
        activate(tab)
        showError("Commit failed", error)
        return false
      } finally {
        tab.publish()
      }
    }
    hideZova()
    // The app would not end before a database that runs inside it has finished its statement.
    const stopped = Promise.all([
      backupRun,
      importRun,
      generateRun,
      ...[...zovaTools.values()].map((tools) => tools.idle()),
      ...tabs.map(cancelStatement),
    ])
    await Promise.race([stopped, Bun.sleep(QUIT_CANCEL_WAIT_MS)])
    return true
  }

  async function cancelStatement(tab: TabRecord): Promise<void> {
    if (!tab.running) return
    tab.cancelled = true
    closeResults(tab)
    try {
      await tab.handle?.cancel()
    } catch (error) {
      showError("Could not cancel the query", error)
    }
  }

  async function closeTab(tab: TabRecord): Promise<void> {
    if (tab.running) {
      setNotice(`${tab.title} is running a query. Cancel it before closing the tab.`)
      return
    }
    if (tab.saving) {
      setNotice(`${tab.title} is saving a file. Wait for it to finish before closing the tab.`)
      return
    }
    const { connection } = tab
    let resolution: "commit" | "rollback" | undefined
    if (connection.sessions.checkClose(tab.id).needsConfirmation) {
      const answer = await askResolution(tab, "Closing the tab ends the transaction.")
      if (!answer) return
      resolution = answer
    }
    if (tab.filePath !== null && tab.dirty) {
      const answer = await askUnsavedChanges(
        tab,
        "Closing the tab discards changes made since the last save.",
      )
      if (!answer) return
      if (answer === "save" && !(await saveTab(tab, false))) return
    }
    try {
      await connection.sessions.closeTab(tab.id, resolution)
    } catch (error) {
      showError(`Closing ${tab.title} failed`, error)
      if (connection.sessions.getTab(tab.id)) {
        // The commit failed, so the tab stays open.
        tab.publish()
        return
      }
    }

    const index = tabs.indexOf(tab)
    tabs = tabs.filter((other) => other !== tab)
    if (active === tab) active = tabs[Math.max(0, index - 1)] ?? null
    if (zova && zova !== active?.connection) showDiagram(null)
    publishTabs()
    if (!tabs.some((other) => other.connection === connection)) {
      zovaTools.get(connection)?.stop()
      zovaTools.delete(connection)
      await connection.driverConnection.close().catch(() => undefined)
    }
  }

  async function closeTabs(closes: (tab: TabRecord) => boolean): Promise<void> {
    for (const tab of tabs.filter(closes)) {
      await closeTab(tab)
      if (tabs.includes(tab)) return
    }
  }

  async function endTransaction(action: "commit" | "rollback"): Promise<void> {
    const tab = active
    if (!tab || tab.running) return
    try {
      await tab.connection.sessions[action](tab.id)
      setNotice(action === "commit" ? "Transaction committed" : "Transaction rolled back")
    } catch (error) {
      showError(action === "commit" ? "Commit failed" : "Rollback failed", error)
    }
    tab.publish()
  }

  return {
    tabs: tabsView,
    activeTab: activeView,
    error,
    dismissError: () => setError(null),
    notice,
    connect,
    withConnection,
    disconnect: (saved) => closeTabs((tab) => tab.connection.saved.id === saved.id),
    activate: (tab) => activate(tab as TabRecord),
    newTab,
    openQuery,
    openTable,
    async editQuery(sql, saved) {
      if (saved) await withConnection(saved, () => placeQuery(sql))
      else if (active) await placeQuery(sql)
      else setNotice("Connect to a database first")
    },
    closeTab: (tab) => closeTab(tab as TabRecord),
    closeOtherTabs: (tab) => closeTabs((other) => other !== tab),
    async reconnect(tab) {
      closeResults(tab as TabRecord)
      try {
        const reconnecting = tab.connection.sessions.reconnectTab(tab.id)
        ;(tab as TabRecord).publish()
        await reconnecting
        setNotice(null)
      } catch (error) {
        showError(`Could not reconnect to ${tab.connection.saved.name}`, error)
      }
      ;(tab as TabRecord).publish()
    },
    showResult(tab, result) {
      const record = tab as TabRecord
      record.activeResult = result
      record.publish()
    },
    exportResult: (tab, result, format) => exportResult(tab as TabRecord, result, format),
    backup: backupView,
    openBackup,
    startBackup(contents) {
      if (choosingBackupFile || backup?.view.status.kind === "running") return Promise.resolve()
      return (backupRun = startBackup(contents))
    },
    cancelBackup: () => backup?.controller.abort(),
    closeBackup() {
      if (backup?.view.status.kind === "running") return
      backup = null
      setBackupView(null)
    },
    sqlImport: importView,
    openImport,
    startImport(onError) {
      if (sqlImport?.view.status.kind === "running") return Promise.resolve()
      return (importRun = startImport(onError))
    },
    cancelImport: () => sqlImport?.controller.abort(),
    closeImport() {
      if (sqlImport?.view.status.kind === "running") return
      sqlImport = null
      setImportView(null)
    },
    diagram: diagramView,
    openDiagram,
    closeDiagram: () => showDiagram(null),
    inspectTable,
    zova: zovaView,
    zovaTools: () => (zova && zovaTools.get(zova)) ?? null,
    openZova,
    closeZova: () => showDiagram(null),
    covered: () => diagramView() !== null || zovaView() !== null,
    generate: generateView,
    openGenerate,
    selectGenerateSchema,
    startGenerate(tables) {
      if (generate?.view.status.kind === "running") return Promise.resolve()
      return (generateRun = startGenerate(tables))
    },
    cancelGenerate: () => generate?.controller.abort(),
    closeGenerate() {
      if (generate?.view.status.kind === "running") return
      generate = null
      setGenerateView(null)
    },
    async saveQuery(saveOptions) {
      if (!active) {
        setNotice("Connect to a database first")
        return false
      }
      return saveTab(active, saveOptions?.saveAs ?? false)
    },
    runStatement: () => runActive(selected, "No statement at the caret"),
    async explain() {
      if (!active || !canExplain(active.connection)) return
      const [statement] = selected(active)
      if (statement) await run(active, [statement], "estimate")
      else setNotice("No statement at the caret")
    },
    async analyzePlan(tab, analyze) {
      const outcome = (tab as TabRecord).activeResult?.outcome()
      if (outcome?.kind !== "plan") return
      await run(tab as TabRecord, [outcome.statement], analyze ? "analyze" : "estimate")
    },
    runAll: () => runActive((tab) => tab.highlighter.document.statements(), "Nothing to run"),
    async cancel() {
      if (active) await cancelStatement(active)
    },
    commit: () => endTransaction("commit"),
    rollback: () => endTransaction("rollback"),
    setAutoCommit(on) {
      if (!active) return
      active.connection.sessions.setCommitMode(active.id, on ? "auto" : "manual")
      active.publish()
    },
    confirmQuit,
    async closeAll() {
      const connections = new Set(tabs.map((tab) => tab.connection))
      tabs = []
      active = null
      showDiagram(null)
      publishTabs()
      for (const tools of zovaTools.values()) tools.stop()
      zovaTools.clear()
      for (const connection of connections) {
        await connection.driverConnection.close().catch(() => undefined)
      }
    },
  }
}

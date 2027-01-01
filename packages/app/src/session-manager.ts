import {
  createDriverError,
  isDriverError,
  type DriverConnection,
  type DriverError,
  type DriverQueryHandle,
  type DriverSession,
  type ExportOptions,
  type TransactionState,
} from "@rowhound/driver-api"

export type TabSessionState = "connecting" | "ready" | "running" | "disconnected"
export type CommitMode = "auto" | "manual"

export interface TabSessionSnapshot {
  tabId: string
  title: string
  state: TabSessionState
  commitMode: CommitMode
  transactionState: TransactionState
  hasUncommittedWrite: boolean
  transactionLost: boolean
  lastError: DriverError | null
}

export interface TabCloseCheck {
  needsConfirmation: boolean
  transactionState: TransactionState
}

export interface ExecuteTabOptions {
  params?: unknown[]
  isWrite?: boolean
  /** The query may run again to read the rest of its rows. */
  resumable?: boolean
}

/**
 * Statements that manual commit does not start a transaction for: the ones that
 * control transactions themselves, and the ones a database refuses or ignores
 * inside a transaction.
 */
const NO_IMPLICIT_BEGIN = new RegExp(
  `^(?:${[
    "BEGIN|START|COMMIT|END|ROLLBACK|ABORT",
    "VACUUM|PRAGMA|ATTACH|DETACH",
    "(?:CREATE|DROP)\\s+(?:DATABASE|TABLESPACE|SUBSCRIPTION)",
    "ALTER\\s+SYSTEM",
    "(?:CREATE\\s+(?:UNIQUE\\s+)?|DROP\\s+)INDEX\\s+CONCURRENTLY",
    "REINDEX\\b.*\\b(?:CONCURRENTLY|DATABASE|SYSTEM)",
  ].join("|")})\\b`,
  "is",
)

function startsTransaction(sql: string): boolean {
  const statement = sql.replace(/^(?:\s+|--[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\/)+/, "")
  return !NO_IMPLICIT_BEGIN.test(statement)
}

interface InternalTabRecord {
  tabId: string
  title: string
  state: TabSessionState
  commitMode: CommitMode
  transactionState: TransactionState
  hasUncommittedWrite: boolean
  transactionLost: boolean
  lastError: DriverError | null
  session: DriverSession | null
  closingPromise: Promise<void> | null
  inFlightOps: number
}

export class TabSessionManager {
  private readonly tabs = new Map<string, InternalTabRecord>()

  constructor(private readonly connection: DriverConnection) {}

  listTabs(): TabSessionSnapshot[] {
    return Array.from(this.tabs.values(), (rec) => this.toSnapshot(rec))
  }

  getTab(tabId: string): TabSessionSnapshot | null {
    const rec = this.tabs.get(tabId)
    return rec ? this.toSnapshot(rec) : null
  }

  /**
   * Wire this into DriverConnection's `onConnectionLost` callback so idle tabs
   * are immediately marked disconnected when a Worker or tunnel drops.
   */
  notifySessionLost(session: DriverSession, error: DriverError): void {
    for (const rec of this.tabs.values()) {
      if (rec.session === session) {
        this.handleConnectionLost(rec.tabId, error)
        return
      }
    }
  }

  async openTab(tabId: string, title: string): Promise<TabSessionSnapshot> {
    if (this.tabs.has(tabId)) {
      return this.toSnapshot(this.tabs.get(tabId)!)
    }

    const record: InternalTabRecord = {
      tabId,
      title,
      state: "connecting",
      commitMode: "auto",
      transactionState: "idle",
      hasUncommittedWrite: false,
      transactionLost: false,
      lastError: null,
      session: null,
      closingPromise: null,
      inFlightOps: 0,
    }
    this.tabs.set(tabId, record)

    try {
      const session = await this.connection.openSession()
      record.session = session
      record.state = "ready"
      record.transactionState = (await session.transaction()) ?? "idle"
      return this.toSnapshot(record)
    } catch (error) {
      this.tabs.delete(tabId)
      throw error
    }
  }

  renameTab(tabId: string, title: string): void {
    this.requireTab(tabId).title = title
  }

  setCommitMode(tabId: string, mode: CommitMode): void {
    const rec = this.requireTab(tabId)
    rec.commitMode = mode
  }

  async execute(
    tabId: string,
    sql: string,
    paramsOrOptions?: unknown[] | ExecuteTabOptions,
  ): Promise<DriverQueryHandle> {
    const rec = this.requireTab(tabId)
    if (!rec.session || rec.state === "disconnected") {
      throw createDriverError("connection-lost", `Tab "${rec.title}" is disconnected`)
    }

    const params = Array.isArray(paramsOrOptions) ? paramsOrOptions : paramsOrOptions?.params
    const isWrite = Array.isArray(paramsOrOptions) ? undefined : paramsOrOptions?.isWrite
    const resumable = Array.isArray(paramsOrOptions) ? undefined : paramsOrOptions?.resumable

    rec.state = "running"
    rec.lastError = null
    try {
      if (
        rec.commitMode === "manual" &&
        rec.transactionState === "idle" &&
        startsTransaction(sql)
      ) {
        await (await rec.session.execute("BEGIN")).rowsAffected()
        rec.transactionState = (await rec.session.transaction()) ?? "open"
      }

      const { session } = rec
      const rawHandle = await session.execute(sql, params, resumable ? { resumable } : undefined)
      // Wrap handle operations so running state (counted per tab), transaction state
      // (including failed), hasUncommittedWrite, and connection-lost transitions reflect actual execution.
      const wrap = <T>(op: () => Promise<T>): Promise<T> => {
        // A handle from before a reconnect says nothing about the new session.
        if (rec.session !== session) return op()
        rec.inFlightOps += 1
        if (rec.state !== "disconnected") {
          rec.state = "running"
        }
        return op().then(
          async (value) => {
            rec.inFlightOps = Math.max(0, rec.inFlightOps - 1)
            if (rec.session && rec.state !== "disconnected") {
              rec.transactionState =
                (await rec.session.transaction().catch(() => null)) ?? rec.transactionState
              if (rec.transactionState === "open" && isWrite) {
                rec.hasUncommittedWrite = true
              } else if (rec.transactionState === "idle") {
                rec.hasUncommittedWrite = false
              }
              if (rec.inFlightOps === 0) {
                rec.state = "ready"
              }
            }
            return value
          },
          async (err) => {
            rec.inFlightOps = Math.max(0, rec.inFlightOps - 1)
            if (isDriverError(err) && err.kind === "connection-lost") {
              this.handleConnectionLost(tabId, err)
            } else if (rec.session && rec.state !== "disconnected") {
              rec.transactionState =
                (await rec.session.transaction().catch(() => null)) ?? rec.transactionState
              rec.lastError = isDriverError(err)
                ? err
                : createDriverError("other", err instanceof Error ? err.message : String(err))
              if (rec.inFlightOps === 0) {
                rec.state = "ready"
              }
            }
            throw err
          },
        )
      }

      const wrapped: DriverQueryHandle = {
        columns: () => wrap(() => rawHandle.columns()),
        fetch: (maxRows: number) => wrap(() => rawHandle.fetch(maxRows)),
        rowsAffected: () => wrap(() => rawHandle.rowsAffected()),
        export: (options: ExportOptions) => wrap(() => rawHandle.export(options)),
        cancel: () => rawHandle.cancel(),
      }

      if (rec.inFlightOps === 0) {
        rec.state = "ready"
      }
      return wrapped
    } catch (error) {
      if (isDriverError(error) && error.kind === "connection-lost") {
        this.handleConnectionLost(tabId, error)
      } else {
        rec.state = "ready"
        if (rec.session) {
          rec.transactionState =
            (await rec.session.transaction().catch(() => null)) ?? rec.transactionState
        }
        rec.lastError = isDriverError(error)
          ? error
          : createDriverError("other", error instanceof Error ? error.message : String(error))
      }
      throw error
    }
  }

  async commit(tabId: string): Promise<void> {
    const rec = this.requireTab(tabId)
    if (!rec.session || rec.state === "disconnected") {
      throw createDriverError("connection-lost", `Tab "${rec.title}" is disconnected`)
    }
    if (rec.transactionState === "failed") {
      throw createDriverError(
        "other",
        "Transaction is in a failed state and must be rolled back instead of committed",
      )
    }
    try {
      await (await rec.session.execute("COMMIT")).rowsAffected()
      rec.transactionState = (await rec.session.transaction()) ?? "idle"
      rec.hasUncommittedWrite = false
    } catch (error) {
      if (isDriverError(error) && error.kind === "connection-lost") {
        this.handleConnectionLost(tabId, error)
      }
      throw error
    }
  }

  async rollback(tabId: string): Promise<void> {
    const rec = this.requireTab(tabId)
    if (!rec.session || rec.state === "disconnected") {
      throw createDriverError("connection-lost", `Tab "${rec.title}" is disconnected`)
    }
    try {
      await (await rec.session.execute("ROLLBACK")).rowsAffected()
      rec.transactionState = (await rec.session.transaction()) ?? "idle"
      rec.hasUncommittedWrite = false
    } catch (error) {
      if (isDriverError(error) && error.kind === "connection-lost") {
        this.handleConnectionLost(tabId, error)
      }
      throw error
    }
  }

  checkClose(tabId: string): TabCloseCheck {
    const rec = this.requireTab(tabId)
    return {
      needsConfirmation: rec.transactionState === "open" || rec.transactionState === "failed",
      transactionState: rec.transactionState,
    }
  }

  async closeTab(tabId: string, resolution?: "commit" | "rollback"): Promise<void> {
    const rec = this.tabs.get(tabId)
    if (!rec) return

    if (rec.session && rec.state !== "disconnected") {
      if (resolution === "commit" && rec.transactionState === "open") {
        // Do NOT swallow a failed COMMIT: keep the tab open and let the caller surface the error.
        await this.commit(tabId)
      } else if (
        resolution === "rollback" &&
        (rec.transactionState === "open" || rec.transactionState === "failed")
      ) {
        await this.rollback(tabId).catch(() => undefined)
      }
    }

    try {
      if (rec.session && rec.state !== "disconnected") {
        await rec.session.close()
      }
    } finally {
      rec.session = null
      this.tabs.delete(tabId)
    }
  }

  handleConnectionLost(tabId: string, error: DriverError): void {
    const rec = this.tabs.get(tabId)
    if (!rec) return
    const hadOpenTx = rec.transactionState === "open" || rec.transactionState === "failed"
    const oldSession = rec.session
    rec.session = null
    rec.state = "disconnected"
    rec.transactionState = "idle"
    rec.hasUncommittedWrite = false
    rec.inFlightOps = 0
    rec.transactionLost = hadOpenTx
    rec.lastError = error
    rec.closingPromise = oldSession ? oldSession.close().catch(() => undefined) : null
  }

  async reconnectTab(tabId: string): Promise<TabSessionSnapshot> {
    const rec = this.requireTab(tabId)
    rec.state = "connecting"
    if (rec.closingPromise) {
      await rec.closingPromise
      rec.closingPromise = null
    }
    if (rec.session) {
      await rec.session.close().catch(() => undefined)
      rec.session = null
    }
    try {
      const session = await this.connection.openSession()
      rec.session = session
      rec.state = "ready"
      rec.transactionState = (await session.transaction()) ?? "idle"
      rec.hasUncommittedWrite = false
      rec.transactionLost = false
      rec.lastError = null
      return this.toSnapshot(rec)
    } catch (error) {
      rec.state = "disconnected"
      rec.lastError = isDriverError(error)
        ? error
        : createDriverError("connection-lost", error instanceof Error ? error.message : String(error))
      throw error
    }
  }

  private requireTab(tabId: string): InternalTabRecord {
    const rec = this.tabs.get(tabId)
    if (!rec) {
      throw createDriverError("other", `Unknown tab session: ${tabId}`)
    }
    return rec
  }

  private toSnapshot(rec: InternalTabRecord): TabSessionSnapshot {
    return {
      tabId: rec.tabId,
      title: rec.title,
      state: rec.state,
      commitMode: rec.commitMode,
      transactionState: rec.transactionState,
      hasUncommittedWrite: rec.hasUncommittedWrite,
      transactionLost: rec.transactionLost,
      lastError: rec.lastError,
    }
  }
}

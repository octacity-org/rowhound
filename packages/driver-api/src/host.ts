import type { BackupOptions, BackupProgress, BackupResult } from "./backup.ts"
import type { ImportOptions, ImportProgress, ImportResult } from "./import.ts"
import type { GenerateOptions, GenerateProgress, GenerateResult } from "./generate.ts"
import type { ExportOptions, ExportResult } from "./export.ts"
import type {
  WorkerLike,
  WorkerRequest,
  WorkerRequestPayload,
  WorkerResponse,
  WorkerResult,
} from "./protocol.ts"
import {
  createSystemSshTunnel,
  type SshTunnelConfig,
  type SshTunnelFactory,
  type SshTunnelHandle,
  type SshTunnelSecrets,
} from "./ssh.ts"
import {
  createDriverError,
  type Column,
  type DbObject,
  type DriverError,
  type ExecuteOptions,
  type Introspector,
  type ObjectDetail,
  type Row,
  type TransactionState,
} from "./types.ts"

export const DEFAULT_MAX_SESSIONS = 8
/** How long a cancelled export may take to stop between two batches. */
const EXPORT_CANCEL_WAIT_MS = 1000

export interface DriverConnectionOptions {
  createWorker: () => WorkerLike
  config: Record<string, string>
  secrets: Record<string, string>
  readOnly?: boolean
  maxSessions?: number
  network?: { hostField: string; portField: string }
  ssh?: {
    config: SshTunnelConfig
    secrets: SshTunnelSecrets
    createTunnel?: SshTunnelFactory
  }
  onConnectionLost?: (session: DriverSession, error: DriverError) => void
}

export interface DriverQueryHandle {
  columns(): Promise<Column[]>
  fetch(maxRows: number): Promise<Row[] | null>
  rowsAffected(): Promise<number | null>
  export(options: ExportOptions): Promise<ExportResult>
  cancel(): Promise<void>
}

interface PendingRequest {
  resolve: (result: WorkerResult) => void
  reject: (error: DriverError) => void
  onProgress?: (rowsWritten: number) => void
  onBackupProgress?: (progress: BackupProgress) => void
  onImportProgress?: (progress: ImportProgress) => void
  onGenerateProgress?: (progress: GenerateProgress) => void
}

export class DriverSession {
  private worker: WorkerLike | null = null
  private nextRequestId = 1
  private readonly pending = new Map<number, PendingRequest>()
  private readonly exporting = new Set<number>()
  private supportsCancel = false
  private closed = false
  private closing: Promise<void> | null = null
  private lost = false
  private onMessageBound: ((event: { data?: unknown }) => void) | null = null
  private onErrorBound: ((event: { message?: string; error?: unknown }) => void) | null = null

  readonly introspect: Introspector

  constructor(
    private readonly options: {
      createWorker: () => WorkerLike
      resolveConfig: () => Promise<Record<string, string>>
      secrets: Record<string, string>
      readOnly: boolean
      onClose: () => void
      onConnectionLost?: (session: DriverSession, error: DriverError) => void
    },
  ) {
    this.introspect = {
      schemas: async () => {
        const result = await this.send({
          type: "introspect",
          request: { op: "schemas" },
        })
        return (result as Extract<WorkerResult, { type: "introspect" }>).value as string[]
      },
      objects: async (schema: string) => {
        const result = await this.send({
          type: "introspect",
          request: { op: "objects", schema },
        })
        return (result as Extract<WorkerResult, { type: "introspect" }>).value as DbObject[]
      },
      describe: async (schema: string, name: string) => {
        const result = await this.send({
          type: "introspect",
          request: { op: "describe", schema, name },
        })
        return (result as Extract<WorkerResult, { type: "introspect" }>).value as ObjectDetail
      },
    }
  }

  get isConnected(): boolean {
    return !this.closed && !this.lost && this.worker !== null
  }

  async connect(): Promise<void> {
    if (this.closed) {
      throw createDriverError("connection-lost", "Session is closed")
    }
    this.lost = false
    const config = await this.options.resolveConfig()
    const worker = this.options.createWorker()
    this.worker = worker

    this.onMessageBound = (event) => {
      const response = event.data as WorkerResponse
      if (!response || typeof response !== "object" || typeof response.id !== "number") {
        return
      }
      const entry = this.pending.get(response.id)
      if (!entry) return
      if ("event" in response) {
        if (response.event === "export-progress") {
          entry.onProgress?.(response.rowsWritten)
        } else if (response.event === "import-progress") {
          entry.onImportProgress?.(response.progress)
        } else if (response.event === "generate-progress") {
          entry.onGenerateProgress?.(response.progress)
        } else {
          entry.onBackupProgress?.(response.progress)
        }
        return
      }
      this.pending.delete(response.id)
      if (response.ok) {
        entry.resolve(response.result)
      } else {
        entry.reject(response.error)
        if (response.error.kind === "connection-lost") {
          this.handleWorkerLoss(response.error)
        }
      }
    }

    this.onErrorBound = (event) => {
      const message =
        event.message ??
        (event.error instanceof Error ? event.error.message : "Driver worker terminated unexpectedly")
      const error = createDriverError("connection-lost", message)
      this.handleWorkerLoss(error)
    }

    worker.addEventListener("message", this.onMessageBound)
    worker.addEventListener("error", this.onErrorBound)

    try {
      const result = (await this.send({
        type: "connect",
        config,
        secrets: this.options.secrets,
        readOnly: this.options.readOnly,
      })) as Extract<WorkerResult, { type: "connect" }>

      this.supportsCancel = result.supportsCancel
    } catch (error) {
      this.lost = true
      this.teardownWorker(createDriverError("connection-lost", "Failed to connect session"))
      throw error
    }
  }

  async execute(
    sql: string,
    params?: unknown[],
    options?: ExecuteOptions,
  ): Promise<DriverQueryHandle> {
    const result = (await this.send({
      type: "execute",
      sql,
      params,
      options,
    })) as Extract<WorkerResult, { type: "execute" }>

    const { queryId } = result
    return {
      columns: async () => {
        const res = (await this.send({
          type: "columns",
          queryId,
        })) as Extract<WorkerResult, { type: "columns" }>
        return res.columns
      },
      rowsAffected: async () => {
        const res = (await this.send({
          type: "rowsAffected",
          queryId,
        })) as Extract<WorkerResult, { type: "rowsAffected" }>
        return res.rowsAffected
      },
      fetch: async (maxRows: number) => {
        const res = (await this.send({
          type: "fetch",
          queryId,
          maxRows,
        })) as Extract<WorkerResult, { type: "fetch" }>
        return res.rows
      },
      export: async (options: ExportOptions): Promise<ExportResult> => {
        this.exporting.add(queryId)
        const res = (await this.send(
          {
            type: "export",
            queryId,
            format: options.format,
            destinationPath: options.destinationPath,
            batchSize: options.batchSize,
            fetched: options.fetched,
          },
          { onProgress: options.onProgress },
        ).finally(() => this.exporting.delete(queryId))) as Extract<WorkerResult, { type: "export" }>
        return {
          rowsWritten: res.rowsWritten,
          destinationPath: res.destinationPath,
          format: res.format,
        }
      },
      cancel: async () => {
        await this.cancelQuery(queryId)
      },
    }
  }

  async transaction(): Promise<TransactionState | null> {
    const result = (await this.send({ type: "transaction" })) as Extract<
      WorkerResult,
      { type: "transaction" }
    >
    return result.state
  }

  async extra(name: string, sql: string): Promise<unknown> {
    const result = (await this.send({ type: "extra", name, sql })) as Extract<
      WorkerResult,
      { type: "extra" }
    >
    return result.value
  }

  async backup(
    options: BackupOptions,
    onProgress?: (progress: BackupProgress) => void,
  ): Promise<BackupResult> {
    const result = (await this.send({ type: "backup", options }, { onBackupProgress: onProgress })) as Extract<
      WorkerResult,
      { type: "backup" }
    >
    return result.backup
  }

  async import(
    options: ImportOptions,
    onProgress?: (progress: ImportProgress) => void,
  ): Promise<ImportResult> {
    const result = (await this.send({ type: "import", options }, { onImportProgress: onProgress })) as Extract<
      WorkerResult,
      { type: "import" }
    >
    return result.import
  }

  async generate(
    options: GenerateOptions,
    onProgress?: (progress: GenerateProgress) => void,
  ): Promise<GenerateResult> {
    const result = (await this.send(
      { type: "generate", options },
      { onGenerateProgress: onProgress },
    )) as Extract<WorkerResult, { type: "generate" }>
    return result.generated
  }

  /** Makes a running backup, import or data generation reject once it has cleaned up. */
  async cancelTask(): Promise<void> {
    await this.send({ type: "cancel-task" })
  }

  /** Resolves once the session is closed, also when another call closes it. */
  close(): Promise<void> {
    return (this.closing ??= this.closeOnce())
  }

  private async closeOnce(): Promise<void> {
    this.closed = true
    try {
      if (this.worker && !this.lost) {
        await this.send({ type: "close" }).catch(() => undefined)
      }
    } finally {
      this.teardownWorker(createDriverError("connection-lost", "Session closed"))
      this.options.onClose()
    }
  }

  markConnectionLost(error: DriverError): void {
    this.handleWorkerLoss(error)
  }

  private async cancelQuery(queryId: number): Promise<void> {
    if (this.closed || this.lost || !this.worker) return
    if (this.supportsCancel) {
      await this.send({ type: "cancel", queryId })
      return
    }
    if (this.exporting.has(queryId)) {
      // The Worker checks for this between batches, unless one fetch blocks it.
      const stopped = await Promise.race([
        this.send({ type: "cancel", queryId }).then(
          () => true,
          () => false,
        ),
        new Promise<false>((resolve) => setTimeout(resolve, EXPORT_CANCEL_WAIT_MS, false)),
      ])
      if (stopped || this.closed || this.lost) return
    }
    // Driver does not support cooperative cancel: terminate Worker and reconnect.
    this.teardownWorker(createDriverError("cancelled", "Query cancelled"))
    await this.connect()
  }

  private handleWorkerLoss(error: DriverError): void {
    if (this.lost || this.closed) return
    this.lost = true
    this.teardownWorker(error)
    this.options.onConnectionLost?.(this, error)
  }

  private teardownWorker(rejectError: DriverError): void {
    const worker = this.worker
    this.worker = null
    if (worker) {
      if (this.onMessageBound) worker.removeEventListener("message", this.onMessageBound)
      if (this.onErrorBound) worker.removeEventListener("error", this.onErrorBound)
      worker.terminate()
    }
    this.onMessageBound = null
    this.onErrorBound = null

    for (const entry of this.pending.values()) {
      entry.reject(rejectError)
    }
    this.pending.clear()
  }

  private send(
    payload: WorkerRequestPayload,
    listeners: Pick<PendingRequest, "onProgress" | "onBackupProgress" | "onImportProgress" | "onGenerateProgress"> = {},
  ): Promise<WorkerResult> {
    if (this.closed || this.lost || !this.worker) {
      return Promise.reject(createDriverError("connection-lost", "Session is not connected"))
    }
    const id = this.nextRequestId++
    const message: WorkerRequest = { ...payload, id }
    return new Promise<WorkerResult>((resolve, reject) => {
      this.pending.set(id, { resolve, reject, ...listeners })
      this.worker!.postMessage(message)
    })
  }
}

export class DriverConnection {
  private readonly sessions = new Set<DriverSession>()
  /** The running backups, imports and data generations, each with how to cancel it. */
  private readonly tasks = new Map<Promise<unknown>, () => void>()
  private pendingSessionOpens = 0
  private metadataSession: DriverSession | null = null
  private metadataConnecting: Promise<DriverSession> | null = null
  private tunnel: SshTunnelHandle | null = null
  private tunnelStarting: Promise<SshTunnelHandle> | null = null
  private closed = false
  /** While something has the database to itself, which new sessions wait for. */
  private exclusiveRun: Promise<void> | null = null
  readonly maxSessions: number

  constructor(private readonly options: DriverConnectionOptions) {
    this.maxSessions = options.maxSessions ?? DEFAULT_MAX_SESSIONS
  }

  get openSessionCount(): number {
    return this.sessions.size
  }

  private async resolveSessionConfig(): Promise<Record<string, string>> {
    if (!this.options.ssh || !this.options.network) {
      return this.options.config
    }
    const tunnel = await this.ensureTunnel()
    return {
      ...this.options.config,
      [this.options.network.hostField]: tunnel.localHost,
      [this.options.network.portField]: String(tunnel.localPort),
    }
  }

  private async ensureTunnel(): Promise<SshTunnelHandle> {
    if (this.tunnel) return this.tunnel
    if (this.tunnelStarting) return this.tunnelStarting

    const ssh = this.options.ssh!
    const network = this.options.network!
    const remoteHost = this.options.config[network.hostField] || "localhost"
    const remotePort = Number(this.options.config[network.portField] || "5432")
    const factory = ssh.createTunnel ?? createSystemSshTunnel

    const startPromise = factory({
      config: ssh.config,
      secrets: ssh.secrets,
      remoteHost,
      remotePort: Number.isFinite(remotePort) && remotePort > 0 ? remotePort : 5432,
      onDrop: (reason) => {
        this.handleTunnelDrop(reason)
      },
    })

    this.tunnelStarting = startPromise
    try {
      const handle = await startPromise
      if (this.closed) {
        await handle.close()
        throw createDriverError("connection-lost", "Connection is closed")
      }
      this.tunnel = handle
      return handle
    } finally {
      this.tunnelStarting = null
    }
  }

  private handleTunnelDrop(reason: string): void {
    const dropped = this.tunnel
    this.tunnel = null
    void dropped?.close().catch(() => undefined)
    const error = createDriverError("connection-lost", `SSH tunnel dropped: ${reason}`)
    for (const session of this.sessions) {
      session.markConnectionLost(error)
    }
    if (this.metadataSession) {
      this.metadataSession.markConnectionLost(error)
      this.metadataSession = null
    }
  }

  async openSession(): Promise<DriverSession> {
    while (this.exclusiveRun) await this.exclusiveRun
    if (this.closed) {
      throw createDriverError("connection-lost", "Connection is closed")
    }
    if (this.sessions.size + this.pendingSessionOpens >= this.maxSessions) {
      throw createDriverError(
        "busy",
        `Maximum open sessions (${this.maxSessions}) reached for this connection`,
      )
    }

    this.pendingSessionOpens += 1
    const session = new DriverSession({
      createWorker: this.options.createWorker,
      resolveConfig: () => this.resolveSessionConfig(),
      secrets: this.options.secrets,
      readOnly: this.options.readOnly ?? false,
      onClose: () => {
        this.sessions.delete(session)
      },
      onConnectionLost: this.options.onConnectionLost,
    })

    try {
      await session.connect()
      if (this.closed) {
        await session.close()
        throw createDriverError("connection-lost", "Connection is closed")
      }
      this.sessions.add(session)
      return session
    } catch (error) {
      this.sessions.delete(session)
      throw error
    } finally {
      this.pendingSessionOpens -= 1
    }
  }

  async metadata(): Promise<DriverSession> {
    while (this.exclusiveRun) await this.exclusiveRun
    if (this.closed) {
      throw createDriverError("connection-lost", "Connection is closed")
    }
    if (this.metadataSession?.isConnected) {
      return this.metadataSession
    }
    if (this.metadataConnecting) {
      return this.metadataConnecting
    }

    const connectPromise = (async () => {
      const session = new DriverSession({
        createWorker: this.options.createWorker,
        resolveConfig: () => this.resolveSessionConfig(),
        secrets: this.options.secrets,
        readOnly: true,
        onClose: () => {
          if (this.metadataSession === session) {
            this.metadataSession = null
          }
        },
        onConnectionLost: this.options.onConnectionLost,
      })
      await session.connect()
      if (this.closed) {
        await session.close()
        throw createDriverError("connection-lost", "Connection is closed")
      }
      this.metadataSession = session
      return session
    })()

    this.metadataConnecting = connectPromise
    try {
      return await connectPromise
    } finally {
      this.metadataConnecting = null
    }
  }

  /** Writes a backup on a read-only session of its own, so other sessions go on meanwhile. */
  backup(
    options: BackupOptions,
    control: { onProgress?: (progress: BackupProgress) => void; signal?: AbortSignal } = {},
  ): Promise<BackupResult> {
    return this.runTask(true, "Backup cancelled", control.signal, (session) =>
      session.backup(options, control.onProgress),
    )
  }

  /** Runs the statements of an SQL file on a session of its own. */
  async import(
    options: ImportOptions,
    control: { onProgress?: (progress: ImportProgress) => void; signal?: AbortSignal } = {},
  ): Promise<ImportResult> {
    this.refuseReadOnly()
    return this.runTask(false, "Import stopped. Nothing was imported.", control.signal, (session) =>
      session.import(options, control.onProgress),
    )
  }

  /** Adds made-up rows to tables on a session of its own. */
  async generate(
    options: GenerateOptions,
    control: { onProgress?: (progress: GenerateProgress) => void; signal?: AbortSignal } = {},
  ): Promise<GenerateResult> {
    this.refuseReadOnly()
    return this.runTask(false, "Stopped. No rows were added.", control.signal, (session) =>
      session.generate(options, control.onProgress),
    )
  }

  /** Gives `run` a session of its own. Aborting `signal` closes nothing: `run` has to watch it. */
  async withSession<T>(
    run: (session: DriverSession, signal: AbortSignal) => Promise<T>,
    options: { readOnly?: boolean; signal?: AbortSignal } = {},
  ): Promise<T> {
    if (!options.readOnly) this.refuseReadOnly()
    while (this.exclusiveRun) await this.exclusiveRun
    return this.runTask(options.readOnly ?? false, "Stopped", options.signal, run)
  }

  /**
   * Closes every other session first. Sessions that are asked for meanwhile open afterwards.
   * Throws at once, with nothing closed, while a task runs.
   */
  exclusive<T>(run: (session: DriverSession) => Promise<T>): Promise<T> {
    this.refuseReadOnly()
    if (this.exclusiveRun || this.tasks.size > 0 || this.pendingSessionOpens > 0) {
      throw createDriverError(
        "busy",
        "Another task of this connection is using the database. Wait for it to finish, or stop it.",
      )
    }
    const task = this.runAlone(run)
    this.exclusiveRun = task.then(
      () => {},
      () => {},
    ).then(() => {
      this.exclusiveRun = null
    })
    return task
  }

  private async runAlone<T>(run: (session: DriverSession) => Promise<T>): Promise<T> {
    const metadata = this.metadataSession ?? (await this.metadataConnecting?.catch(() => null))
    await Promise.all([...this.sessions, ...(metadata ? [metadata] : [])].map((session) => session.close()))
    return this.runTask(false, "Stopped", undefined, run)
  }

  private refuseReadOnly(): void {
    if (this.options.readOnly) {
      throw createDriverError("other", "This connection is read-only.")
    }
  }

  private async runTask<T>(
    readOnly: boolean,
    cancelledMessage: string,
    signal: AbortSignal | undefined,
    run: (session: DriverSession, signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    if (this.closed) {
      throw createDriverError("connection-lost", "Connection is closed")
    }
    const controller = new AbortController()
    const cancel = () => controller.abort()
    if (signal?.aborted) cancel()
    signal?.addEventListener("abort", cancel)
    const running = this.runInOwnSession(readOnly, cancelledMessage, controller.signal, run)
    this.tasks.set(running, cancel)
    try {
      return await running
    } finally {
      this.tasks.delete(running)
      signal?.removeEventListener("abort", cancel)
    }
  }

  private async runInOwnSession<T>(
    readOnly: boolean,
    cancelledMessage: string,
    signal: AbortSignal,
    run: (session: DriverSession, signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    const session = new DriverSession({
      createWorker: this.options.createWorker,
      resolveConfig: () => this.resolveSessionConfig(),
      secrets: this.options.secrets,
      readOnly,
      onClose: () => undefined,
    })
    const throwIfCancelled = () => {
      if (signal.aborted) throw createDriverError("cancelled", cancelledMessage)
    }
    let connected = false
    const cancel = () => {
      // Until it is connected, the session has nothing to clean up.
      void (connected ? session.cancelTask() : session.close()).catch(() => undefined)
    }
    signal.addEventListener("abort", cancel)
    try {
      throwIfCancelled()
      await session.connect()
      throwIfCancelled()
      connected = true
      return await run(session, signal)
    } catch (error) {
      // A session that closes while it connects reports that instead.
      if (!connected) throwIfCancelled()
      throw error
    } finally {
      await session.close()
    }
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    for (const cancel of this.tasks.values()) cancel()
    await Promise.allSettled(this.tasks.keys())
    const toClose: DriverSession[] = [...this.sessions]
    if (this.metadataSession) {
      toClose.push(this.metadataSession)
      this.metadataSession = null
    }
    await Promise.all(toClose.map((session) => session.close()))
    if (this.tunnel) {
      const t = this.tunnel
      this.tunnel = null
      await t.close()
    }
  }
}

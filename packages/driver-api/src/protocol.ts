import type { BackupOptions, BackupProgress, BackupResult } from "./backup.ts"
import type { ExportFormat, FetchedRows } from "./export.ts"
import type {
  Column,
  DbObject,
  DriverError,
  ObjectDetail,
  Row,
  TransactionState,
} from "./types.ts"

export type IntrospectRequest =
  | { op: "schemas" }
  | { op: "objects"; schema: string }
  | { op: "describe"; schema: string; name: string }

export type WorkerRequestPayload =
  | {
      type: "connect"
      config: Record<string, string>
      secrets: Record<string, string>
      readOnly: boolean
    }
  | {
      type: "execute"
      sql: string
      params?: unknown[]
    }
  | {
      type: "columns"
      queryId: number
    }
  | {
      type: "rowsAffected"
      queryId: number
    }
  | {
      type: "fetch"
      queryId: number
      maxRows: number
    }
  | {
      type: "cancel"
      queryId: number
    }
  | {
      type: "introspect"
      request: IntrospectRequest
    }
  | {
      type: "transaction"
    }
  | {
      type: "extra"
      name: string
      sql: string
    }
  | {
      type: "export"
      queryId: number
      format: ExportFormat
      destinationPath: string
      batchSize?: number
      fetched?: FetchedRows
    }
  | {
      type: "backup"
      options: BackupOptions
    }
  | {
      type: "cancel-backup"
    }
  | {
      type: "close"
    }

export type WorkerRequest = WorkerRequestPayload & { id: number }

export type WorkerResult =
  | {
      type: "connect"
      supportsCancel: boolean
      supportsTransaction: boolean
      extras: string[]
    }
  | {
      type: "execute"
      queryId: number
    }
  | {
      type: "columns"
      columns: Column[]
    }
  | {
      type: "rowsAffected"
      rowsAffected: number | null
    }
  | {
      type: "fetch"
      rows: Row[] | null
    }
  | {
      type: "cancel"
    }
  | {
      type: "introspect"
      value: string[] | DbObject[] | ObjectDetail
    }
  | {
      type: "transaction"
      state: TransactionState | null
    }
  | {
      type: "extra"
      value: unknown
    }
  | {
      type: "export"
      rowsWritten: number
      destinationPath: string
      format: ExportFormat
    }
  | {
      type: "backup"
      backup: BackupResult
    }
  | {
      type: "cancel-backup"
    }
  | {
      type: "close"
    }

export type WorkerResponse =
  | { id: number; ok: true; result: WorkerResult }
  | { id: number; ok: false; error: DriverError }
  | { id: number; event: "export-progress"; rowsWritten: number }
  | { id: number; event: "backup-progress"; progress: BackupProgress }

export interface WorkerMessageTarget {
  postMessage(message: unknown): void
  addEventListener(type: "message", listener: (event: { data: unknown }) => void): void
  removeEventListener(type: "message", listener: (event: { data: unknown }) => void): void
}

export interface WorkerLike {
  postMessage(message: unknown): void
  terminate(): void
  addEventListener(
    type: "message" | "error",
    listener: (event: { data?: unknown; message?: string; error?: unknown }) => void,
  ): void
  removeEventListener(
    type: "message" | "error",
    listener: (event: { data?: unknown; message?: string; error?: unknown }) => void,
  ): void
}

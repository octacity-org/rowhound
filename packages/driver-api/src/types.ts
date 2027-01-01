import type { BackupControl, BackupOptions, BackupResult } from "./backup.ts"
import type { ImportControl, ImportOptions, ImportResult } from "./import.ts"

export type DriverErrorKind =
  | "connection-lost"
  | "auth"
  | "tls"
  | "busy"
  | "syntax"
  | "cancelled"
  | "other"

export interface DriverError {
  kind: DriverErrorKind
  message: string
  position?: number
}

export type FieldKind =
  | "text"
  | "number"
  | "password"
  | "file"
  | "select"
  | "boolean"

export interface FieldSpec {
  name: string
  label: string
  kind: FieldKind
  required?: boolean
  defaultValue?: string
  placeholder?: string
  options?: string[]
}

export interface Extra {
  label: string
  run(sql: string): Promise<unknown>
}

export interface Column {
  name: string
  type: string
  nullable?: boolean
}

export type CellValue =
  | { kind: "null" }
  | { kind: "integer"; value: number | string }
  | { kind: "float"; value: number }
  | { kind: "text"; value: string }
  | { kind: "bytes"; value: Uint8Array }
  | { kind: "boolean"; value: boolean }
  | { kind: "json"; value: unknown }
  | { kind: "date"; value: string }
  | { kind: "time"; value: string }
  | { kind: "datetime"; value: string }

export type Row = CellValue[]

export type DbObjectKind = "table" | "view" | "materialized-view" | "other"

export interface DbObject {
  schema: string
  name: string
  kind: DbObjectKind
}

export interface ObjectColumn {
  name: string
  type: string
  nullable: boolean
  defaultValue?: string | null
  primaryKey?: boolean
  /** The database makes the values, as for an identity column or a computed one. */
  generated?: boolean
  /** What an enum type allows. */
  enumValues?: string[]
}

export interface ObjectIndex {
  name: string
  columns: string[]
  unique: boolean
}

export interface ObjectConstraint {
  name: string
  kind: "primary-key" | "unique" | "foreign-key" | "check"
  columns: string[]
  /** Set when it is not the table's own schema. */
  referencedSchema?: string
  referencedTable?: string
  referencedColumns?: string[]
  /** The SQL of a check. */
  definition?: string
}

export interface ObjectDetail {
  columns: ObjectColumn[]
  indexes: ObjectIndex[]
  constraints: ObjectConstraint[]
}

export interface QueryHandle {
  columns(): Promise<Column[]>
  fetch(maxRows: number): Promise<Row[] | null>
  rowsAffected(): Promise<number | null>
}

export interface ExecuteOptions {
  /**
   * The query may run again to read the rest of its rows. A driver whose unfinished results lock
   * the database then releases the lock while nothing is read.
   */
  resumable?: boolean
}

export interface Introspector {
  schemas(): Promise<string[]>
  objects(schema: string): Promise<DbObject[]>
  describe(schema: string, name: string): Promise<ObjectDetail>
}

export interface Dialect {
  base: "standard" | "postgres" | "sqlite" | "mysql"
  keywords?: string[]
  reservedKeywords?: string[]
  types?: string[]
  identifierQuotes?: string
  dollarQuotedStrings?: boolean
  quoteIdentifier(name: string): string
}

export type TransactionState = "idle" | "open" | "failed"

export interface Session {
  introspect: Introspector
  execute(sql: string, params?: unknown[], options?: ExecuteOptions): QueryHandle
  cancel?(handle: QueryHandle): Promise<void>
  transaction?(): Promise<TransactionState>
  close(): Promise<void>
  extras?: Record<string, Extra>
  /**
   * Writes the database, or a part of it, to a file as SQL that makes it again. The session serves
   * only this backup. It must stop, and leave no file, when `control.signal` aborts.
   */
  backup?(options: BackupOptions, control: BackupControl): Promise<BackupResult>
  /**
   * Runs the statements of an SQL file. The session serves only this import. It must stop, and
   * leave no transaction open, when `control.signal` aborts. Use `importSql`.
   */
  import?(options: ImportOptions, control: ImportControl): Promise<ImportResult>
}

export interface Driver {
  id: string
  displayName: string
  connectionFields: FieldSpec[]
  secretFields?: string[]
  network?: { hostField: string; portField: string }
  parseUrl?(url: string): { config: Record<string, string>; secrets: Record<string, string> }
  dialect: Dialect
  /**
   * Creates an empty database file at `path`. Rejects when a file already
   * exists there. Omitted by drivers whose databases are not files.
   */
  createDatabase?(path: string): Promise<void>
  connect(
    config: Record<string, string>,
    secrets: Record<string, string>,
    options: { readOnly: boolean },
  ): Promise<Session>
}

const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER)
const MIN_SAFE_BIGINT = BigInt(Number.MIN_SAFE_INTEGER)

export function encodeValue(value: unknown): CellValue {
  if (value === null || value === undefined) {
    return { kind: "null" }
  }
  if (typeof value === "boolean") {
    return { kind: "boolean", value }
  }
  if (typeof value === "bigint") {
    if (value >= MIN_SAFE_BIGINT && value <= MAX_SAFE_BIGINT) {
      return { kind: "integer", value: Number(value) }
    }
    return { kind: "integer", value: value.toString() }
  }
  if (typeof value === "number") {
    if (Number.isSafeInteger(value)) {
      return { kind: "integer", value }
    }
    return { kind: "float", value }
  }
  if (typeof value === "string") {
    return { kind: "text", value }
  }
  if (value instanceof Uint8Array) {
    return { kind: "bytes", value }
  }
  if (value instanceof ArrayBuffer) {
    return { kind: "bytes", value: new Uint8Array(value) }
  }
  if (value instanceof Date) {
    return { kind: "datetime", value: value.toISOString() }
  }
  return { kind: "json", value }
}

const VALID_ERROR_KINDS: ReadonlySet<string> = new Set<DriverErrorKind>([
  "connection-lost",
  "auth",
  "tls",
  "busy",
  "syntax",
  "cancelled",
  "other",
])

export function createDriverError(
  kind: DriverErrorKind,
  message: string,
  position?: number,
): DriverError {
  return position === undefined ? { kind, message } : { kind, message, position }
}

export function isDriverError(value: unknown): value is DriverError {
  if (typeof value !== "object" || value === null) return false
  const candidate = value as Record<string, unknown>
  return (
    typeof candidate.kind === "string" &&
    VALID_ERROR_KINDS.has(candidate.kind) &&
    typeof candidate.message === "string"
  )
}

export function toDriverError(error: unknown, fallbackKind: DriverErrorKind = "other"): DriverError {
  if (isDriverError(error)) {
    return error
  }
  if (error instanceof Error) {
    return { kind: fallbackKind, message: error.message }
  }
  return { kind: fallbackKind, message: String(error) }
}

import { existsSync } from "node:fs"
import {
  createDriverError,
  encodeValue,
  importSql,
  sessionRunner,
  sqliteChecks,
  toDriverError,
  writeSqliteBackup,
  type CellValue,
  type Column,
  type DbObject,
  type Dialect,
  type Driver,
  type DriverError,
  type Introspector,
  type ObjectColumn,
  type ObjectConstraint,
  type ObjectDetail,
  type ObjectIndex,
  type QueryHandle,
  type Row,
  type Session,
  type TransactionState,
} from "@rowhound/driver-api"
import { loadZovaNative, type NativeStatement, type ZovaNativeDatabase } from "./native.ts"

const DEFAULT_BUSY_TIMEOUT_MS = 5000
const CLOSED_BY_NEXT_QUERY = "Result closed because another query started on this session"

function quoteSqliteIdentifier(name: string): string {
  return `"${name.replaceAll('"', '""')}"`
}

export const zovaDialect: Dialect = {
  base: "sqlite",
  identifierQuotes: '`"[',
  quoteIdentifier: quoteSqliteIdentifier,
}

function mapZovaError(error: unknown): DriverError {
  const message = error instanceof Error ? error.message : String(error)
  const code =
    typeof error === "object" && error !== null && "code" in error
      ? String((error as { code?: unknown }).code)
      : ""

  if (
    code === "ZOVA_BUSY" ||
    code.startsWith("SQLITE_BUSY") ||
    code.startsWith("SQLITE_LOCKED") ||
    /ZOVA_BUSY|database is locked|database table is locked/i.test(message)
  ) {
    return createDriverError("busy", message)
  }
  if (/syntax error|incomplete input|unrecognized token/i.test(message)) {
    return createDriverError("syntax", message)
  }
  return createDriverError("other", message)
}

function stripLeadingSqlComments(sql: string): string {
  let rest = sql.trimStart()
  while (true) {
    if (rest.startsWith("--")) {
      const nl = rest.indexOf("\n")
      rest = nl === -1 ? "" : rest.slice(nl + 1).trimStart()
      continue
    }
    if (rest.startsWith("/*")) {
      const end = rest.indexOf("*/", 2)
      rest = end === -1 ? "" : rest.slice(end + 2).trimStart()
      continue
    }
    break
  }
  return rest
}

/**
 * zova-js 1.6.0 does not report transaction state, so the driver infers it from
 * the SQL text. Known limitation: the reported state can be wrong when:
 * - `SAVEPOINT` is used outside a transaction (it starts one);
 * - `RELEASE` is used on the outermost savepoint (it commits);
 * - an error rolls the transaction back automatically.
 */
function updateTransactionState(current: boolean, sql: string): boolean {
  const head = stripLeadingSqlComments(sql)
  if (/^BEGIN\b/i.test(head)) {
    return true
  }
  if (/^(COMMIT|END)\b/i.test(head)) {
    return false
  }
  if (/^ROLLBACK\b/i.test(head) && !/^ROLLBACK\s+(?:TRANSACTION\s+)?TO\b/i.test(head)) {
    return false
  }
  return current
}

function bindParameters(stmt: NativeStatement, params: unknown[]): void {
  for (let i = 0; i < params.length; i++) {
    const index = i + 1
    const value = params[i]
    if (value === null || value === undefined) {
      stmt.bindNull(index)
    } else if (typeof value === "bigint") {
      stmt.bindInteger(index, value)
    } else if (typeof value === "boolean") {
      stmt.bindInteger(index, value ? 1n : 0n)
    } else if (typeof value === "number") {
      if (Number.isInteger(value) && Number.isSafeInteger(value)) {
        stmt.bindInteger(index, BigInt(value))
      } else {
        stmt.bindFloat(index, value)
      }
    } else if (typeof value === "string") {
      stmt.bindText(index, value)
    } else if (value instanceof Uint8Array) {
      stmt.bindBlob(index, value)
    } else if (value instanceof ArrayBuffer) {
      stmt.bindBlob(index, new Uint8Array(value))
    } else {
      stmt.bindText(index, JSON.stringify(value))
    }
  }
}

function readCell(stmt: NativeStatement, colIndex: number): CellValue {
  const type = stmt.columnType(colIndex)
  switch (type) {
    case "null":
      return { kind: "null" }
    case "integer":
      return encodeValue(stmt.columnInteger(colIndex))
    case "float":
      return { kind: "float", value: stmt.columnFloat(colIndex) }
    case "text":
      return { kind: "text", value: stmt.columnText(colIndex) ?? "" }
    case "blob":
      return { kind: "bytes", value: stmt.columnBlob(colIndex) ?? new Uint8Array() }
    default:
      return { kind: "null" }
  }
}

function readRow(stmt: NativeStatement, columnCount: number): Row {
  const row: Row = new Array(columnCount)
  for (let i = 0; i < columnCount; i++) {
    row[i] = readCell(stmt, i)
  }
  return row
}

function queryAllRecords(db: ZovaNativeDatabase, sql: string): Array<Record<string, unknown>> {
  const stmt = db.prepare(sql)
  try {
    const colCount = stmt.columnCount()
    const names: string[] = []
    for (let i = 0; i < colCount; i++) {
      names.push(stmt.columnName(i))
    }
    const rows: Array<Record<string, unknown>> = []
    while (stmt.step() === "row") {
      const record: Record<string, unknown> = {}
      for (let i = 0; i < colCount; i++) {
        const type = stmt.columnType(i)
        let val: unknown
        switch (type) {
          case "null":
            val = null
            break
          case "integer":
            val = stmt.columnInteger(i)
            break
          case "float":
            val = stmt.columnFloat(i)
            break
          case "text":
            val = stmt.columnText(i)
            break
          case "blob":
            val = stmt.columnBlob(i)
            break
          default:
            val = null
        }
        record[names[i]!] = val
      }
      rows.push(record)
    }
    return rows
  } finally {
    if (!stmt.closed) {
      stmt.close()
    }
  }
}

function isWriteStatement(sql: string): boolean {
  const head = stripLeadingSqlComments(sql)
  return /^(?:INSERT|UPDATE|DELETE|REPLACE)\b/i.test(head)
}

function createZovaQueryHandle(
  db: ZovaNativeDatabase,
  onStart: (close: () => void) => void,
  onStatementSucceeded: (sql: string) => void,
  sql: string,
  params?: unknown[],
): QueryHandle {
  const bindings = params ?? []
  let stmt: NativeStatement | null = null
  let initialized = false
  let cols: Column[] = []
  let affected: number | null = null
  let exhausted = false
  let closed = false
  let initError: DriverError | null = null
  let totalChangesBefore = 0n

  const cleanupStatement = () => {
    if (stmt) {
      try {
        if (!stmt.closed) {
          stmt.close()
        }
      } catch {
        // ignore cleanup error
      }
      stmt = null
    }
  }

  const closeIfUnfinished = () => {
    if (!stmt) return
    closed = true
    cleanupStatement()
  }

  const ensureInitialized = () => {
    if (initialized) {
      if (initError) throw initError
      return
    }
    initialized = true
    onStart(closeIfUnfinished)
    try {
      stmt = db.prepare(sql)
      if (bindings.length > 0) {
        bindParameters(stmt, bindings)
      }
      const colCount = stmt.columnCount()
      totalChangesBefore = db.totalChanges()
      if (colCount === 0) {
        stmt.step()
        onStatementSucceeded(sql)
        affected = Number(db.changes())
        exhausted = true
        cleanupStatement()
      } else {
        cols = new Array(colCount)
        for (let i = 0; i < colCount; i++) {
          cols[i] = { name: stmt.columnName(i), type: "" }
        }
      }
    } catch (error) {
      cleanupStatement()
      initError = mapZovaError(error)
      throw initError
    }
  }

  return {
    async columns(): Promise<Column[]> {
      ensureInitialized()
      return cols
    },
    async fetch(maxRows: number): Promise<Row[] | null> {
      ensureInitialized()
      if (closed) {
        throw createDriverError("cancelled", CLOSED_BY_NEXT_QUERY)
      }
      if (exhausted || !stmt) {
        return null
      }
      const limit = Math.max(1, maxRows)
      const batch: Row[] = []
      try {
        while (batch.length < limit) {
          const step = stmt.step()
          if (step !== "row") {
            exhausted = true
            onStatementSucceeded(sql)
            const delta = Number(db.totalChanges() - totalChangesBefore)
            if (delta > 0 || isWriteStatement(sql)) {
              affected = delta
            }
            cleanupStatement()
            break
          }
          batch.push(readRow(stmt, cols.length))
        }
      } catch (error) {
        exhausted = true
        cleanupStatement()
        throw mapZovaError(error)
      }
      return batch.length > 0 ? batch : null
    },
    async rowsAffected(): Promise<number | null> {
      ensureInitialized()
      return affected
    },
  }
}

function createZovaIntrospector(db: ZovaNativeDatabase, showInternalTables: boolean): Introspector {
  return {
    async schemas(): Promise<string[]> {
      try {
        const rows = queryAllRecords(db, "PRAGMA database_list") as Array<{ name: string }>
        return rows.map((r) => r.name).filter(Boolean)
      } catch (error) {
        throw mapZovaError(error)
      }
    },

    async objects(schema: string): Promise<DbObject[]> {
      try {
        const qSchema = quoteSqliteIdentifier(schema)
        const internalFilter = showInternalTables ? "" : " AND name NOT LIKE '\\_zova\\_%' ESCAPE '\\'"
        const rows = queryAllRecords(
          db,
          `SELECT name, type FROM ${qSchema}.sqlite_schema WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite_%'${internalFilter} ORDER BY name`,
        ) as Array<{ name: string; type: string }>
        return rows.map((row) => ({
          schema,
          name: row.name,
          kind: row.type === "view" ? "view" : "table",
        }))
      } catch (error) {
        throw mapZovaError(error)
      }
    },

    async describe(schema: string, name: string): Promise<ObjectDetail> {
      try {
        const qSchema = quoteSqliteIdentifier(schema)
        const qName = quoteSqliteIdentifier(name)

        const colRows = queryAllRecords(db, `PRAGMA ${qSchema}.table_info(${qName})`) as Array<{
          cid: number | bigint
          name: string
          type: string
          notnull: number | bigint
          dflt_value: string | null
          pk: number | bigint
        }>

        const columns: ObjectColumn[] = colRows.map((col) => ({
          name: col.name,
          type: col.type,
          nullable: Number(col.notnull) === 0,
          defaultValue: col.dflt_value,
          primaryKey: Number(col.pk) > 0,
        }))

        const constraints: ObjectConstraint[] = []

        const pkCols = colRows
          .filter((col) => Number(col.pk) > 0)
          .sort((a, b) => Number(a.pk) - Number(b.pk))
          .map((col) => col.name)
        if (pkCols.length > 0) {
          constraints.push({
            name: `pk_${name}`,
            kind: "primary-key",
            columns: pkCols,
          })
        }

        const idxList = queryAllRecords(db, `PRAGMA ${qSchema}.index_list(${qName})`) as Array<{
          seq: number | bigint
          name: string
          unique: number | bigint
          origin: string
        }>

        const indexes: ObjectIndex[] = []
        for (const idx of idxList) {
          const qIdx = quoteSqliteIdentifier(idx.name)
          const idxInfo = queryAllRecords(db, `PRAGMA ${qSchema}.index_info(${qIdx})`) as Array<{
            seqno: number | bigint
            name: string | null
          }>
          const idxCols = idxInfo
            .sort((a, b) => Number(a.seqno) - Number(b.seqno))
            .map((entry) => entry.name)
            .filter((colName): colName is string => colName !== null)

          indexes.push({
            name: idx.name,
            columns: idxCols,
            unique: Number(idx.unique) === 1,
          })

          if (idx.origin === "u") {
            constraints.push({
              name: idx.name,
              kind: "unique",
              columns: idxCols,
            })
          }
        }

        const fkRows = queryAllRecords(
          db,
          `PRAGMA ${qSchema}.foreign_key_list(${qName})`,
        ) as Array<{
          id: number | bigint
          seq: number | bigint
          table: string
          from: string
          to: string | null
        }>

        const fkGroups = new Map<number, typeof fkRows>()
        for (const row of fkRows) {
          const fkId = Number(row.id)
          const group = fkGroups.get(fkId) ?? []
          group.push(row)
          fkGroups.set(fkId, group)
        }

        for (const [fkId, group] of fkGroups) {
          group.sort((a, b) => Number(a.seq) - Number(b.seq))
          const referencedTable = group[0]?.table
          const referencedColumns = group
            .map((r) => r.to)
            .filter((c): c is string => c !== null)
          constraints.push({
            name: `fk_${name}_${fkId}`,
            kind: "foreign-key",
            columns: group.map((r) => r.from),
            referencedTable,
            ...(referencedColumns.length > 0 ? { referencedColumns } : {}),
          })
        }

        const [table] = queryAllRecords(
          db,
          `SELECT sql FROM ${qSchema}.sqlite_schema WHERE type = 'table' AND name = '${name.replaceAll("'", "''")}'`,
        ) as Array<{ sql: string }>
        constraints.push(...sqliteChecks(name, table?.sql ?? "", colRows.map((col) => col.name)))

        return { columns, indexes, constraints }
      } catch (error) {
        throw mapZovaError(error)
      }
    },
  }
}

export const zovaDriver: Driver = {
  id: "zova",
  displayName: "Zova",
  connectionFields: [
    {
      name: "path",
      label: "Database file",
      kind: "file",
      required: true,
      placeholder: "/path/to/database.zova",
    },
    {
      name: "busyTimeout",
      label: "Busy timeout (ms)",
      kind: "number",
      defaultValue: String(DEFAULT_BUSY_TIMEOUT_MS),
    },
    {
      name: "readOnly",
      label: "Open file read-only (default)",
      kind: "boolean",
      defaultValue: "true",
    },
    {
      name: "showInternalTables",
      label: "Show internal tables",
      kind: "boolean",
      defaultValue: "false",
    },
  ],
  dialect: zovaDialect,

  async createDatabase(path): Promise<void> {
    try {
      loadZovaNative().NativeDatabase.create(path).close()
    } catch (error) {
      if (/ZOVA_DESTINATION_EXISTS/.test(String(error))) {
        throw createDriverError("other", `A file already exists at ${path}`)
      }
      throw mapZovaError(error)
    }
  },

  async connect(config, _secrets, options): Promise<Session> {
    const path = config.path?.trim()
    if (!path) {
      throw createDriverError("other", "Zova database path is required")
    }

    const parsedTimeout = config.busyTimeout ? Number(config.busyTimeout) : DEFAULT_BUSY_TIMEOUT_MS
    const busyTimeoutMs =
      Number.isFinite(parsedTimeout) && parsedTimeout >= 0
        ? Math.floor(parsedTimeout)
        : DEFAULT_BUSY_TIMEOUT_MS

    // Open read-only by default; read-write requires explicit config opt-in
    // (`config.readOnly === "false"`) and a non-read-only session option.
    const readOnly = !(config.readOnly === "false" && !options?.readOnly)

    const showInternalTables = config.showInternalTables === "true"

    let db: ZovaNativeDatabase
    try {
      const { NativeDatabase } = loadZovaNative()
      db = NativeDatabase.open(path, { readOnly, busyTimeoutMs })
    } catch (error) {
      if (!existsSync(path)) {
        throw createDriverError("other", `Database file not found: ${path}`)
      }
      throw mapZovaError(error)
    }

    // An unfinished result locks the database, so a session keeps one at most.
    let closeUnfinished: (() => void) | null = null
    const onStart = (close: () => void) => {
      closeUnfinished?.()
      closeUnfinished = close
    }
    let inTransaction = false
    const onStatementSucceeded = (sql: string) => {
      inTransaction = updateTransactionState(inTransaction, sql)
    }

    const introspect = createZovaIntrospector(db, showInternalTables)

    const execute = (sql: string, params?: unknown[]): QueryHandle =>
      createZovaQueryHandle(db, onStart, onStatementSucceeded, sql, params)

    const transaction = async (): Promise<TransactionState> => (inTransaction ? "open" : "idle")

    return {
      introspect,
      execute,
      backup: (options, control) => writeSqliteBackup(execute, options, control),
      import: (options, control) =>
        importSql(sessionRunner({ execute, transaction }), zovaDialect, options, control).catch((error) => {
          if (!/table _zova_meta already exists/.test(toDriverError(error).message)) throw error
          throw createDriverError(
            "other",
            "This file is a backup of a whole Zova database, so it cannot go into one that exists. Create a SQLite database file whose name ends in .zova, import the backup there, then open that file as Zova.",
          )
        }),
      transaction,
      async close(): Promise<void> {
        closeUnfinished?.()
        if (!db.closed) {
          db.close()
        }
      },
    }
  },
}

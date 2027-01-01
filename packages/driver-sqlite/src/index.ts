import { Database, type Statement } from "bun:sqlite"
import { existsSync, writeFileSync } from "node:fs"
import {
  createDriverError,
  encodeValue,
  importSql,
  sessionRunner,
  sqliteChecks,
  writeSqliteBackup,
  type Column,
  type DbObject,
  type Dialect,
  type Driver,
  type DriverError,
  type ExecuteOptions,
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

const DEFAULT_BUSY_TIMEOUT_MS = 5000
const CLOSED_BY_NEXT_QUERY = "Result closed because another query started on this session"
/** How long a resumable result may keep its lock while nobody reads it. */
const IDLE_LOCK_MS = 500

function quoteSqliteIdentifier(name: string): string {
  return `"${name.replaceAll('"', '""')}"`
}

export const sqliteDialect: Dialect = {
  base: "sqlite",
  identifierQuotes: '`"[',
  quoteIdentifier: quoteSqliteIdentifier,
}

function mapSqliteError(error: unknown): DriverError {
  const message = error instanceof Error ? error.message : String(error)
  const code =
    typeof error === "object" && error !== null && "code" in error
      ? String((error as { code?: unknown }).code)
      : ""

  if (
    code.startsWith("SQLITE_BUSY") ||
    code.startsWith("SQLITE_LOCKED") ||
    /database is locked|database table is locked/i.test(message)
  ) {
    return createDriverError("busy", message)
  }
  if (/syntax error|incomplete input|unrecognized token/i.test(message)) {
    return createDriverError("syntax", message)
  }
  return createDriverError("other", message)
}

function getDeclaredTypes(stmt: Statement): string[] {
  const candidate = stmt as Statement & { declaredTypes?: (string | null)[] }
  if (Array.isArray(candidate.declaredTypes)) {
    return candidate.declaredTypes.map((t: string | null) => t ?? "")
  }
  return []
}

function createSqliteQueryHandle(
  db: Database,
  onStart: (close: () => void) => void,
  sql: string,
  params?: unknown[],
  options?: ExecuteOptions,
): QueryHandle {
  const bindings = (params ?? []) as never[]
  let prepared: Statement | null = null
  let initialized = false
  let cols: Column[] = []
  let affected: number | null = null
  let iterator: Iterator<Record<string, unknown>> | null = null
  let positionalRows: unknown[][] | null = null
  let positionalOffset = 0
  let exhausted = false
  let closed = false
  let initError: DriverError | null = null
  let rowsRead = 0
  let lastRead: Record<string, unknown> | null = null
  let idle: ReturnType<typeof setTimeout> | undefined

  const cleanupPrepared = () => {
    clearTimeout(idle)
    if (prepared) {
      try {
        prepared.finalize()
      } catch {
        // ignore cleanup error
      }
      prepared = null
    }
  }

  const closeIfUnfinished = () => {
    if (!prepared) return
    closed = true
    iterator = null
    cleanupPrepared()
  }

  const ensureInitialized = () => {
    if (initialized) {
      if (initError) throw initError
      return
    }
    initialized = true
    onStart(closeIfUnfinished)
    try {
      // Use prepare() instead of query() so handles with identical SQL don't share a statement
      prepared = db.prepare(sql)
      const names = prepared.columnNames
      if (names.length === 0) {
        const result = prepared.run(...bindings)
        const changes = result?.changes
        affected =
          typeof changes === "number" || typeof changes === "bigint" ? Number(changes) : 0
        exhausted = true
        cleanupPrepared()
      } else {
        const types = getDeclaredTypes(prepared)
        cols = names.map((name: string, i: number) => ({
          name,
          type: types[i] ?? "",
        }))
        const hasDuplicateColumnNames = new Set(names).size !== names.length
        if (hasDuplicateColumnNames) {
          positionalRows = prepared.values(...bindings) as unknown[][]
          cleanupPrepared()
        } else {
          iterator = prepared.iterate(...bindings) as Iterator<Record<string, unknown>>
        }
      }
    } catch (error) {
      cleanupPrepared()
      initError = mapSqliteError(error)
      throw initError
    }
  }

  /** Gives up the lock until the next fetch. */
  const release = () => {
    iterator = null
    cleanupPrepared()
  }

  /** Runs the query again and moves to just after the last row that was read. */
  const resume = (): Iterator<Record<string, unknown>> => {
    onStart(closeIfUnfinished)
    prepared = db.prepare(sql)
    const again = prepared.iterate(...bindings) as Iterator<Record<string, unknown>>
    for (let at = 1; ; at++) {
      const next = again.next()
      if (next.done) {
        throw new Error("These rows have changed. Run the query again to see the rest.")
      }
      // New rows may have moved it down. Equal rows before it do not count.
      if (at >= rowsRead && Bun.deepEquals(next.value, lastRead)) {
        rowsRead = at
        return again
      }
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
      if (exhausted) {
        return null
      }
      const limit = Math.max(1, maxRows)
      if (positionalRows !== null) {
        if (positionalOffset >= positionalRows.length) {
          exhausted = true
          positionalRows = null
          return null
        }
        const slice = positionalRows.slice(positionalOffset, positionalOffset + limit)
        positionalOffset += slice.length
        if (positionalOffset >= positionalRows.length) {
          exhausted = true
          positionalRows = null
        }
        return slice.map((row) => row.map((cell) => encodeValue(cell)))
      }
      const batch: Row[] = []
      try {
        clearTimeout(idle)
        iterator ??= resume()
        while (batch.length < limit) {
          const next = iterator.next()
          if (next.done) {
            exhausted = true
            iterator = null
            cleanupPrepared()
            break
          }
          const record = next.value
          rowsRead += 1
          lastRead = record
          batch.push(cols.map((col) => encodeValue(record[col.name])))
        }
      } catch (error) {
        exhausted = true
        iterator = null
        cleanupPrepared()
        throw mapSqliteError(error)
      }
      if (options?.resumable && lastRead && !exhausted) idle = setTimeout(release, IDLE_LOCK_MS)
      return batch.length > 0 ? batch : null
    },
    async rowsAffected(): Promise<number | null> {
      ensureInitialized()
      return affected
    },
  }
}

function createSqliteIntrospector(db: Database): Introspector {
  return {
    async schemas(): Promise<string[]> {
      try {
        const rows = db.query("PRAGMA database_list").all() as Array<{ name: string }>
        return rows.map((r) => r.name).filter(Boolean)
      } catch (error) {
        throw mapSqliteError(error)
      }
    },

    async objects(schema: string): Promise<DbObject[]> {
      try {
        const qSchema = quoteSqliteIdentifier(schema)
        const rows = db
          .query(
            `SELECT name, type FROM ${qSchema}.sqlite_schema WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite_%' ORDER BY name`,
          )
          .all() as Array<{ name: string; type: string }>
        return rows.map((row) => ({
          schema,
          name: row.name,
          kind: row.type === "view" ? "view" : "table",
        }))
      } catch (error) {
        throw mapSqliteError(error)
      }
    },

    async describe(schema: string, name: string): Promise<ObjectDetail> {
      try {
        const qSchema = quoteSqliteIdentifier(schema)
        const qName = quoteSqliteIdentifier(name)

        const colRows = db
          .query(`PRAGMA ${qSchema}.table_info(${qName})`)
          .all() as Array<{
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

        const idxList = db
          .query(`PRAGMA ${qSchema}.index_list(${qName})`)
          .all() as Array<{
          seq: number | bigint
          name: string
          unique: number | bigint
          origin: string
        }>

        const indexes: ObjectIndex[] = []
        for (const idx of idxList) {
          const qIdx = quoteSqliteIdentifier(idx.name)
          const idxInfo = db
            .query(`PRAGMA ${qSchema}.index_info(${qIdx})`)
            .all() as Array<{ seqno: number | bigint; name: string | null }>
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

        const fkRows = db
          .query(`PRAGMA ${qSchema}.foreign_key_list(${qName})`)
          .all() as Array<{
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

        const table = db.query(`SELECT sql FROM ${qSchema}.sqlite_schema WHERE type = 'table' AND name = ?`).get(name)
        const { sql } = (table ?? { sql: "" }) as { sql: string }
        constraints.push(...sqliteChecks(name, sql, colRows.map((col) => col.name)))

        return { columns, indexes, constraints }
      } catch (error) {
        throw mapSqliteError(error)
      }
    },
  }
}

export const sqliteDriver: Driver = {
  id: "sqlite",
  displayName: "SQLite",
  connectionFields: [
    {
      name: "path",
      label: "Database file",
      kind: "file",
      required: true,
      placeholder: "/path/to/database.sqlite",
    },
    {
      name: "busyTimeout",
      label: "Busy timeout (ms)",
      kind: "number",
      defaultValue: String(DEFAULT_BUSY_TIMEOUT_MS),
    },
  ],
  dialect: sqliteDialect,

  async createDatabase(path): Promise<void> {
    try {
      // SQLite treats an empty file as an empty database. "wx" fails if the file exists.
      writeFileSync(path, "", { flag: "wx" })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") {
        throw createDriverError("other", `A file already exists at ${path}`)
      }
      throw mapSqliteError(error)
    }
  },

  async connect(config, _secrets, options): Promise<Session> {
    const path = config.path?.trim()
    if (!path) {
      throw createDriverError("other", "SQLite database path is required")
    }

    const parsedTimeout = config.busyTimeout ? Number(config.busyTimeout) : DEFAULT_BUSY_TIMEOUT_MS
    const busyTimeout =
      Number.isFinite(parsedTimeout) && parsedTimeout >= 0
        ? Math.floor(parsedTimeout)
        : DEFAULT_BUSY_TIMEOUT_MS

    let db: Database
    try {
      db = options.readOnly
        ? new Database(path, { readonly: true, safeIntegers: true })
        : new Database(path, { readwrite: true, safeIntegers: true })
      db.run(`PRAGMA busy_timeout = ${busyTimeout}`)
    } catch (error) {
      if (path !== ":memory:" && !existsSync(path)) {
        throw createDriverError("other", `Database file not found: ${path}`)
      }
      throw mapSqliteError(error)
    }

    // An unfinished result locks the database, so a session keeps one at most.
    let closeUnfinished: (() => void) | null = null
    const onStart = (close: () => void) => {
      closeUnfinished?.()
      closeUnfinished = close
    }
    const introspect = createSqliteIntrospector(db)
    const execute: Session["execute"] = (sql, params, options) =>
      createSqliteQueryHandle(db, onStart, sql, params, options)

    const transaction = async (): Promise<TransactionState> => (db.inTransaction ? "open" : "idle")

    return {
      introspect,
      execute,
      backup: (options, control) => writeSqliteBackup(execute, options, control),
      import: (options, control) =>
        importSql(sessionRunner({ execute, transaction }), sqliteDialect, options, control),
      transaction,
      async close(): Promise<void> {
        closeUnfinished?.()
        db.close()
      },
    }
  },
}

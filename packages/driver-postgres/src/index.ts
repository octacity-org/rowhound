import { readFileSync } from "node:fs"
import type { ConnectionOptions as TlsOptions } from "node:tls"
import postgres from "postgres"
import {
  createDriverError,
  encodeValue,
  importSql,
  type Column,
  type DbObject,
  type DbObjectKind,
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
import { writePostgresBackup } from "./backup.ts"
import { postgresImportRunner } from "./import.ts"

function quotePostgresIdentifier(name: string): string {
  return `"${name.replaceAll('"', '""')}"`
}

export const postgresDialect: Dialect = {
  base: "postgres",
  dollarQuotedStrings: true,
  quoteIdentifier: quotePostgresIdentifier,
}

export function parsePostgresUrl(rawUrl: string): {
  config: Record<string, string>
  secrets: Record<string, string>
} {
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    throw createDriverError("other", `Invalid PostgreSQL URL: ${rawUrl}`)
  }

  if (parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") {
    throw createDriverError(
      "other",
      `Unsupported URL protocol "${parsed.protocol}" (expected postgres:// or postgresql://)`,
    )
  }

  const config: Record<string, string> = {}
  const secrets: Record<string, string> = {}

  if (parsed.hostname) {
    config.host = decodeURIComponent(parsed.hostname)
  }
  if (parsed.port) {
    config.port = parsed.port
  }
  if (parsed.username) {
    config.user = decodeURIComponent(parsed.username)
  }
  if (parsed.password) {
    secrets.password = decodeURIComponent(parsed.password)
  }
  const dbName = parsed.pathname.replace(/^\/+/, "")
  if (dbName) {
    config.database = decodeURIComponent(dbName)
  }

  for (const [key, value] of parsed.searchParams.entries()) {
    switch (key) {
      case "host":
        if (value.startsWith("/")) {
          config.socketDir = value
          delete config.host
        } else {
          config.host = value
        }
        break
      case "port":
        config.port = value
        break
      case "user":
        config.user = value
        break
      case "password":
        secrets.password = value
        break
      case "dbname":
      case "database":
        config.database = value
        break
      case "sslmode":
        config.sslmode = value
        break
      case "sslrootcert":
        config.sslrootcert = value
        break
      case "sslcert":
        config.sslcert = value
        break
      case "sslkey":
        config.sslkey = value
        break
      case "connect_timeout":
        config.connectTimeout = value
        break
      case "statement_timeout":
        config.statementTimeout = value
        break
      case "application_name":
        config.applicationName = value
        break
      case "keepalives_idle":
        config.keepAlive = value
        break
    }
  }

  return { config, secrets }
}

function buildSslOption(
  config: Record<string, string>,
  secrets: Record<string, string>,
): postgres.SSL {
  const mode = (config.sslmode ?? "prefer").toLowerCase()
  if (mode === "disable") return false

  const hasCertFiles = Boolean(config.sslrootcert || config.sslcert || config.sslkey)

  if (mode !== "verify-ca" && !hasCertFiles) {
    if (
      mode === "allow" ||
      mode === "prefer" ||
      mode === "require" ||
      mode === "verify-full"
    ) {
      return mode
    }
    return "prefer"
  }

  // Match libpq: sslmode=require with an explicit sslrootcert verifies the CA (like verify-ca)
  const verifyCa = mode === "verify-ca" || (mode === "require" && Boolean(config.sslrootcert))
  const tls: TlsOptions = {
    rejectUnauthorized: verifyCa || mode === "verify-full",
  }
  if (config.sslrootcert) {
    tls.ca = readFileSync(config.sslrootcert)
  }
  if (config.sslcert) {
    tls.cert = readFileSync(config.sslcert)
  }
  if (config.sslkey) {
    tls.key = readFileSync(config.sslkey)
  }
  if (secrets.sslkeypassphrase) {
    tls.passphrase = secrets.sslkeypassphrase
  }
  if (verifyCa) {
    tls.checkServerIdentity = () => undefined
  }
  return tls
}

export function buildPostgresOptions(
  config: Record<string, string>,
  secrets: Record<string, string>,
  options: { readOnly: boolean },
): postgres.Options<{ bigint: typeof postgres.BigInt }> {
  const connection: Partial<postgres.ConnectionParameters> = {
    application_name: config.applicationName?.trim() || "Rowhound",
    default_transaction_read_only: options.readOnly,
  }

  const stmtTimeout = config.statementTimeout ? Number(config.statementTimeout) : NaN
  if (Number.isFinite(stmtTimeout) && stmtTimeout >= 0) {
    connection.statement_timeout = Math.floor(stmtTimeout)
  }

  const connectTimeout = config.connectTimeout ? Number(config.connectTimeout) : NaN
  const keepAlive = config.keepAlive ? Number(config.keepAlive) : NaN

  const pgOptions: postgres.Options<{ bigint: typeof postgres.BigInt }> = {
    max: 1,
    database: config.database || undefined,
    user: config.user || undefined,
    password: secrets.password || undefined,
    ssl: buildSslOption(config, secrets),
    prepare: config.noPreparedStatements !== "true",
    onnotice: false,
    types: { bigint: postgres.BigInt },
    connection,
  }

  const configuredPort = config.port ? Number(config.port) : 5432
  const port =
    Number.isFinite(configuredPort) && configuredPort > 0 ? Math.floor(configuredPort) : 5432
  const socketDir = config.socketDir?.trim()
  if (socketDir) {
    // PostgreSQL names the socket file after the port.
    pgOptions.path = `${socketDir.replace(/\/+$/, "")}/.s.PGSQL.${port}`
  } else {
    pgOptions.host = config.host?.trim() || "localhost"
    pgOptions.port = port
  }

  if (Number.isFinite(connectTimeout) && connectTimeout >= 0) {
    pgOptions.connect_timeout = connectTimeout
  }
  if (Number.isFinite(keepAlive) && keepAlive >= 0) {
    pgOptions.keep_alive = keepAlive
  }

  return pgOptions
}

/** The setting that a pooler such as PgBouncer refused while connecting. */
function refusedSetting(message: string): string | undefined {
  return /unsupported startup parameter: (\w+)/.exec(message)?.[1]
}

export function mapPostgresError(error: unknown): DriverError {
  const errObj =
    typeof error === "object" && error !== null ? (error as Record<string, unknown>) : {}
  const message =
    typeof errObj.message === "string"
      ? errObj.message
      : error instanceof Error
        ? error.message
        : String(error)
  const code = typeof errObj.code === "string" ? errObj.code : ""
  const posRaw = errObj.position
  const position =
    typeof posRaw === "number"
      ? posRaw
      : typeof posRaw === "string" && /^\d+$/.test(posRaw)
        ? Number(posRaw)
        : undefined

  if (
    code.startsWith("28") ||
    code === "AUTH_METHOD_REFUSED" ||
    code === "CHANNEL_BINDING_REQUIRED"
  ) {
    return createDriverError("auth", message)
  }
  const refused = refusedSetting(message)
  if (refused) {
    return createDriverError(
      "other",
      refused === "statement_timeout"
        ? "The server refused the statement timeout, as PgBouncer does. Clear the Statement timeout field, or connect directly to PostgreSQL."
        : message,
    )
  }
  if (code === "42601") {
    return createDriverError("syntax", message, position)
  }
  if (code === "57014" || code === "QUERY_TIMEOUT") {
    return createDriverError("cancelled", message)
  }
  if (code === "55P03" || code === "40001" || code === "40P01" || code === "57P03") {
    return createDriverError("busy", message)
  }
  if (
    code.startsWith("08") ||
    code === "57P01" ||
    code === "57P02" ||
    code === "CONNECTION_CLOSED" ||
    code === "CONNECTION_ENDED" ||
    code === "CONNECTION_DESTROYED" ||
    code === "CONNECT_TIMEOUT" ||
    code === "ECONNREFUSED" ||
    code === "ECONNRESET" ||
    code === "EPIPE" ||
    code === "ETIMEDOUT"
  ) {
    return createDriverError("connection-lost", message)
  }
  if (
    code.includes("CERT") ||
    code.includes("TLS") ||
    code.includes("SSL") ||
    /certificate|tls|ssl/i.test(message)
  ) {
    return createDriverError("tls", message)
  }
  return createDriverError("other", message, position)
}

export function mapTransactionStatus(status: string | undefined): TransactionState {
  if (status === "T") return "open"
  if (status === "E") return "failed"
  return "idle"
}

export interface PgConnectionStatusRef {
  status?: string
}

interface PgQueryWithConnection {
  connection?: PgConnectionStatusRef
}

export function readQueryConnection(query: unknown): PgConnectionStatusRef | undefined {
  if (typeof query === "object" && query !== null && "connection" in query) {
    const conn = (query as PgQueryWithConnection).connection
    if (typeof conn === "object" && conn !== null) {
      return conn
    }
  }
  return undefined
}

export interface InternalPgQueryHandle extends QueryHandle {
  _cancel(): Promise<void>
  _close(): Promise<void>
}

const closedByNextQueryMessage = "Result closed because another query started on this session"

export function createPgQueryHandle(
  reserved: postgres.ReservedSql<{ bigint: bigint }>,
  sqlText: string,
  params: unknown[] | undefined,
  onConnection: (conn: PgConnectionStatusRef | undefined) => void,
  onStart?: (handle: InternalPgQueryHandle) => Promise<void>,
): InternalPgQueryHandle {
  let pending: ({ cancel(): Promise<void> } & PgQueryWithConnection) | null = null
  let iterator: AsyncIterator<unknown[][]> | null = null
  let cols: Column[] | null = null
  let affected: number | null = null
  let exhausted = false
  let cancelled = false
  let closed = false
  let inflight: Promise<unknown> | null = null
  let buffered: Row[] = []
  let startPromise: Promise<void> | null = null

  const syncConnection = () => {
    const conn = readQueryConnection(pending)
    if (conn) onConnection(conn)
  }

  const startIfNeeded = (batchSize: number): Promise<void> => {
    if (cancelled) {
      return Promise.reject(createDriverError("cancelled", "Query cancelled"))
    }
    if (closed) {
      return Promise.reject(createDriverError("cancelled", closedByNextQueryMessage))
    }
    if (startPromise) {
      return startPromise
    }
    startPromise = (async () => {
      try {
        // One connection serves one open cursor at a time: close the previous unfinished one first.
        await onStart?.(handle)
        const q = reserved
          .unsafe(sqlText, (params ?? []) as postgres.SerializableParameter[])
          .values()
        pending = q as unknown as { cancel(): Promise<void> } & PgQueryWithConnection
        const iter = q.cursor(Math.max(1, batchSize))[Symbol.asyncIterator]()
        iterator = iter
        inflight = iter.next()
        const first = (await inflight) as IteratorResult<unknown[][]>
        syncConnection()
        const meta =
          (first.value as unknown as {
            columns?: Array<{ name: string; type: number }>
            count?: number | null
          }) ?? {}
        if (Array.isArray(meta.columns)) {
          cols = meta.columns.map((c) => ({ name: c.name, type: String(c.type) }))
        } else {
          cols = []
        }
        if (typeof meta.count === "number") {
          affected = meta.count
        }
        if (first.done) {
          exhausted = true
          iterator = null
        } else if (Array.isArray(first.value) && first.value.length > 0) {
          buffered = first.value.map((row) => row.map((cell) => encodeValue(cell)))
        }
      } catch (error) {
        syncConnection()
        exhausted = true
        iterator = null
        throw mapPostgresError(error)
      }
    })()
    return startPromise
  }

  const handle: InternalPgQueryHandle = {
    async columns(): Promise<Column[]> {
      await startIfNeeded(1000)
      return cols ?? []
    },
    async fetch(maxRows: number): Promise<Row[] | null> {
      const limit = Math.max(1, maxRows)
      await startIfNeeded(limit)
      if (cancelled) {
        throw createDriverError("cancelled", "Query cancelled")
      }
      if (closed) {
        throw createDriverError("cancelled", closedByNextQueryMessage)
      }
      if (buffered.length > 0) {
        const out = buffered.splice(0, limit)
        return out
      }
      if (exhausted || !iterator) {
        return null
      }
      try {
        inflight = iterator.next()
        const next = (await inflight) as IteratorResult<unknown[][]>
        syncConnection()
        if (next.done || !next.value || next.value.length === 0) {
          exhausted = true
          iterator = null
          return null
        }
        const encoded = next.value.map((row) => row.map((cell) => encodeValue(cell)))
        if (encoded.length > limit) {
          buffered = encoded.slice(limit)
          return encoded.slice(0, limit)
        }
        return encoded
      } catch (error) {
        syncConnection()
        exhausted = true
        iterator = null
        throw mapPostgresError(error)
      }
    },
    async rowsAffected(): Promise<number | null> {
      await startIfNeeded(1000)
      return affected
    },
    async _cancel(): Promise<void> {
      cancelled = true
      exhausted = true
      if (pending) {
        await pending.cancel()
      }
    },
    async _close(): Promise<void> {
      if (exhausted) return
      closed = true
      exhausted = true
      buffered = []
      // Wait for an in-flight batch so that return() can close the cursor.
      await inflight?.catch(() => undefined)
      const open = iterator
      iterator = null
      await open?.return?.()
    },
  }
  return handle
}

function mapRelkind(relkind: string): DbObjectKind {
  switch (relkind) {
    case "r":
    case "p":
    case "f":
      return "table"
    case "v":
      return "view"
    case "m":
      return "materialized-view"
    default:
      return "other"
  }
}

function createPgIntrospector(reserved: postgres.ReservedSql<{ bigint: bigint }>): Introspector {
  return {
    async schemas(): Promise<string[]> {
      try {
        const rows = await reserved`
          SELECT nspname
          FROM pg_catalog.pg_namespace
          WHERE nspname NOT LIKE 'pg_%' AND nspname <> 'information_schema'
          ORDER BY nspname
        `
        return rows.map((r) => String(r.nspname))
      } catch (error) {
        throw mapPostgresError(error)
      }
    },

    async objects(schema: string): Promise<DbObject[]> {
      try {
        const rows = await reserved`
          SELECT c.relname AS name, c.relkind AS kind
          FROM pg_catalog.pg_class c
          JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = ${schema}
            AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
          ORDER BY c.relname
        `
        return rows.map((r) => ({
          schema,
          name: String(r.name),
          kind: mapRelkind(String(r.kind)),
        }))
      } catch (error) {
        throw mapPostgresError(error)
      }
    },

    async describe(schema: string, name: string): Promise<ObjectDetail> {
      try {
        const colRows = await reserved`
          SELECT
            a.attname AS name,
            pg_catalog.format_type(a.atttypid, a.atttypmod) AS type,
            NOT a.attnotnull AS nullable,
            pg_catalog.pg_get_expr(d.adbin, d.adrelid) AS default_value,
            EXISTS (
              SELECT 1 FROM pg_catalog.pg_index i
              WHERE i.indrelid = c.oid AND i.indisprimary AND a.attnum = ANY(i.indkey)
            ) AS primary_key,
            a.attgenerated <> '' OR a.attidentity <> '' AS generated,
            ARRAY(
              SELECT e.enumlabel::text FROM pg_catalog.pg_enum e
              WHERE e.enumtypid = a.atttypid ORDER BY e.enumsortorder
            ) AS enum_values
          FROM pg_catalog.pg_attribute a
          JOIN pg_catalog.pg_class c ON c.oid = a.attrelid
          JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
          LEFT JOIN pg_catalog.pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
          WHERE n.nspname = ${schema}
            AND c.relname = ${name}
            AND a.attnum > 0
            AND NOT a.attisdropped
          ORDER BY a.attnum
        `

        const columns: ObjectColumn[] = colRows.map((r) => ({
          name: String(r.name),
          type: String(r.type),
          nullable: Boolean(r.nullable),
          defaultValue: r.default_value === null ? null : String(r.default_value),
          primaryKey: Boolean(r.primary_key),
          ...(r.generated ? { generated: true } : {}),
          ...(r.enum_values.length > 0 ? { enumValues: r.enum_values.map(String) } : {}),
        }))

        const idxRows = await reserved`
          SELECT
            ic.relname AS name,
            i.indisunique AS unique,
            ARRAY(
              SELECT a.attname
              FROM unnest(i.indkey) WITH ORDINALITY AS k(attnum, ord)
              JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid AND a.attnum = k.attnum
              ORDER BY k.ord
            ) AS columns
          FROM pg_catalog.pg_index i
          JOIN pg_catalog.pg_class c ON c.oid = i.indrelid
          JOIN pg_catalog.pg_class ic ON ic.oid = i.indexrelid
          JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = ${schema}
            AND c.relname = ${name}
          ORDER BY ic.relname
        `

        const indexes: ObjectIndex[] = idxRows.map((r) => ({
          name: String(r.name),
          unique: Boolean(r.unique),
          columns: Array.isArray(r.columns) ? r.columns.map(String) : [],
        }))

        const conRows = await reserved`
          SELECT
            con.conname AS name,
            con.contype AS kind,
            ARRAY(
              SELECT a.attname
              FROM unnest(con.conkey) WITH ORDINALITY AS k(attnum, ord)
              JOIN pg_catalog.pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = k.attnum
              ORDER BY k.ord
            ) AS columns,
            fc.relname AS referenced_table,
            NULLIF(fn.nspname, n.nspname) AS referenced_schema,
            CASE WHEN con.contype = 'c' THEN pg_catalog.pg_get_constraintdef(con.oid) END AS definition,
            ARRAY(
              SELECT a.attname
              FROM unnest(con.confkey) WITH ORDINALITY AS k(attnum, ord)
              JOIN pg_catalog.pg_attribute a ON a.attrelid = con.confrelid AND a.attnum = k.attnum
              ORDER BY k.ord
            ) AS referenced_columns
          FROM pg_catalog.pg_constraint con
          JOIN pg_catalog.pg_class c ON c.oid = con.conrelid
          JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
          LEFT JOIN pg_catalog.pg_class fc ON fc.oid = con.confrelid
          LEFT JOIN pg_catalog.pg_namespace fn ON fn.oid = fc.relnamespace
          WHERE n.nspname = ${schema}
            AND c.relname = ${name}
            AND con.contype IN ('p', 'u', 'f', 'c')
          ORDER BY con.conname
        `

        const constraints: ObjectConstraint[] = conRows.map((r) => {
          const contype = String(r.kind)
          const kind: ObjectConstraint["kind"] =
            contype === "p"
              ? "primary-key"
              : contype === "u"
                ? "unique"
                : contype === "f"
                  ? "foreign-key"
                  : "check"
          return {
            name: String(r.name),
            kind,
            columns: Array.isArray(r.columns) ? r.columns.map(String) : [],
            ...(r.definition ? { definition: String(r.definition) } : {}),
            ...(r.referenced_schema ? { referencedSchema: String(r.referenced_schema) } : {}),
            ...(r.referenced_table ? { referencedTable: String(r.referenced_table) } : {}),
            ...(Array.isArray(r.referenced_columns) && r.referenced_columns.length > 0
              ? { referencedColumns: r.referenced_columns.map(String) }
              : {}),
          }
        })

        return { columns, indexes, constraints }
      } catch (error) {
        throw mapPostgresError(error)
      }
    },
  }
}

export async function fetchPostgresReservedKeywords(
  reserved: postgres.ReservedSql<{ bigint: bigint }>,
): Promise<string[]> {
  const rows = await reserved`
    SELECT word
    FROM pg_catalog.pg_get_keywords()
    WHERE catcode IN ('R', 'T')
    ORDER BY word
  `
  return rows.map((r) => String(r.word).toLowerCase())
}

export function createPgSession(
  reserved: postgres.ReservedSql<{ bigint: bigint }>,
  options: { readOnly: boolean; close: () => Promise<void> },
): Session {
  // Decision on #4: read ReadyForQuery transaction status from postgres@4.2.0's
  // internal `query.connection.status` ('I' | 'T' | 'E'). postgres is pinned to 4.2.0.
  let pgConnection: PgConnectionStatusRef | undefined
  let activeHandle: InternalPgQueryHandle | null = null

  // The reserved connection serves one open cursor at a time, so anything that
  // sends a query first closes the previous handle's unfinished cursor.
  const takeConnection = async (next: InternalPgQueryHandle | null): Promise<void> => {
    const previous = activeHandle
    activeHandle = next
    if (previous && previous !== next) await previous._close()
  }

  const pgIntrospector = createPgIntrospector(reserved)
  const introspect: Introspector = {
    async schemas() {
      await takeConnection(null)
      return pgIntrospector.schemas()
    },
    async objects(schema) {
      await takeConnection(null)
      return pgIntrospector.objects(schema)
    },
    async describe(schema, name) {
      await takeConnection(null)
      return pgIntrospector.describe(schema, name)
    },
  }

  return {
    introspect,
    execute(querySql: string, params?: unknown[]): QueryHandle {
      return createPgQueryHandle(
        reserved,
        querySql,
        params,
        (conn) => {
          if (conn) pgConnection = conn
        },
        takeConnection,
      )
    },
    async cancel(handle: QueryHandle): Promise<void> {
      await (handle as InternalPgQueryHandle)._cancel?.()
    },
    async transaction(): Promise<TransactionState> {
      return mapTransactionStatus(pgConnection?.status)
    },
    extras: {
      explain: {
        label: "Query Plan",
        async run(querySql: string): Promise<unknown> {
          await takeConnection(null)
          // Use cursor() to force PostgreSQL extended protocol so multi-statement inputs are rejected
          for await (const batch of reserved
            .unsafe("EXPLAIN (FORMAT JSON) " + querySql, [])
            .cursor(1)) {
            return batch[0]?.["QUERY PLAN"] ?? batch
          }
          return null
        },
      },
      explainAnalyze: {
        label: "Query Plan (ANALYZE)",
        async run(querySql: string): Promise<unknown> {
          if (options.readOnly) {
            throw createDriverError(
              "other",
              "EXPLAIN ANALYZE executes the query and is disabled on read-only connections",
            )
          }
          await takeConnection(null)
          for await (const batch of reserved
            .unsafe("EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) " + querySql, [])
            .cursor(1)) {
            return batch[0]?.["QUERY PLAN"] ?? batch
          }
          return null
        },
      },
      reservedKeywords: {
        label: "Reserved Keywords",
        async run(): Promise<string[]> {
          await takeConnection(null)
          return fetchPostgresReservedKeywords(reserved)
        },
      },
    },
    close: options.close,
  }
}

async function openConnection(options: ReturnType<typeof buildPostgresOptions>) {
  const sql = postgres(options)
  try {
    return { sql, reserved: await sql.reserve() }
  } catch (error) {
    await sql.end({ timeout: 1 }).catch(() => undefined)
    throw mapPostgresError(error)
  }
}

/**
 * An import file changes settings of its connection, such as `search_path`. A pooler would pass
 * them on to its other clients. It shows itself by refusing a setting that PostgreSQL knows.
 */
async function refusePooler(
  config: Record<string, string>,
  secrets: Record<string, string>,
): Promise<void> {
  try {
    const { sql, reserved } = await openConnection(buildPostgresOptions(config, secrets, { readOnly: true }))
    reserved.release()
    await sql.end({ timeout: 2 })
  } catch (error) {
    if (!refusedSetting((error as DriverError).message)) throw error
    throw createDriverError(
      "other",
      "This connection goes through a pooler such as PgBouncer. The import would change settings that reach the pooler's other clients. Connect directly to PostgreSQL to import.",
    )
  }
}

/** Keeps the schema browser working, but runs no SQL from the user. */
function withoutStatements(session: Session): Session {
  return {
    ...session,
    execute() {
      throw createDriverError(
        "other",
        "The server refused read-only mode, as PgBouncer does, so Rowhound does not run statements on this connection. Connect directly to PostgreSQL, or turn off read-only for this connection.",
      )
    },
    async backup() {
      // pg_dump changes settings of its connection, which would reach the pooler's other clients.
      throw createDriverError(
        "other",
        "This connection goes through a pooler such as PgBouncer, which pg_dump does not work with. Connect directly to PostgreSQL to back it up.",
      )
    },
    extras: { reservedKeywords: session.extras!.reservedKeywords! },
  }
}

export const postgresDriver: Driver = {
  id: "postgres",
  displayName: "PostgreSQL",
  connectionFields: [
    { name: "host", label: "Host", kind: "text", defaultValue: "localhost" },
    { name: "port", label: "Port", kind: "number", defaultValue: "5432" },
    { name: "socketDir", label: "Unix socket directory", kind: "text" },
    { name: "database", label: "Database", kind: "text", required: true },
    { name: "user", label: "User", kind: "text", required: true },
    { name: "password", label: "Password", kind: "password" },
    {
      name: "sslmode",
      label: "SSL mode",
      kind: "select",
      defaultValue: "prefer",
      options: ["disable", "allow", "prefer", "require", "verify-ca", "verify-full"],
    },
    { name: "sslrootcert", label: "CA certificate file", kind: "file" },
    { name: "sslcert", label: "Client certificate file", kind: "file" },
    { name: "sslkey", label: "Client key file", kind: "file" },
    { name: "sslkeypassphrase", label: "Client key passphrase", kind: "password" },
    { name: "connectTimeout", label: "Connect timeout (s)", kind: "number", defaultValue: "30" },
    { name: "keepAlive", label: "TCP keep-alive (s)", kind: "number", defaultValue: "60" },
    { name: "statementTimeout", label: "Statement timeout (ms)", kind: "number" },
    {
      name: "noPreparedStatements",
      label: "Disable prepared statements (PgBouncer)",
      kind: "boolean",
      defaultValue: "false",
    },
  ],
  secretFields: ["password", "sslkeypassphrase"],
  network: { hostField: "host", portField: "port" },
  parseUrl: parsePostgresUrl,
  dialect: postgresDialect,

  async connect(config, secrets, options): Promise<Session> {
    let readOnlyRefused = false
    const { sql, reserved } = await openConnection(
      buildPostgresOptions(config, secrets, options),
    ).catch((error: DriverError) => {
      if (refusedSetting(error.message) !== "default_transaction_read_only") throw error
      // SET would not do: a pooler shares its connections, so it could reach other clients.
      readOnlyRefused = true
      return openConnection(buildPostgresOptions(config, secrets, { readOnly: false }))
    })

    const session = createPgSession(reserved, {
      readOnly: options.readOnly,
      async close(): Promise<void> {
        try {
          reserved.release()
        } finally {
          await sql.end({ timeout: 2 })
        }
      },
    })
    if (readOnlyRefused) return withoutStatements(session)
    return {
      ...session,
      async backup(options, control) {
        const [row] = await reserved`SELECT current_setting('server_version_num')::int / 10000 AS major`
        return writePostgresBackup({ config, secrets, serverMajor: Number(row!.major) }, options, control)
      },
      async import(options, control) {
        await refusePooler(config, secrets)
        return importSql(postgresImportRunner(reserved), postgresDialect, options, control)
      },
    }
  },
}

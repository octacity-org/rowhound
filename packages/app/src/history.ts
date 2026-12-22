import { Database } from "bun:sqlite"
import { mkdirSync } from "node:fs"
import { dirname } from "node:path"

export type QueryHistoryStatus = "ok" | "error" | "cancelled"

export interface QueryHistoryInput {
  connectionId: string
  sql: string
  startedAt: string
  durationMs: number
  rowCount: number | null
  status: QueryHistoryStatus
}

export interface QueryHistoryEntry extends QueryHistoryInput {
  id: number
}

export interface QueryHistorySearchOptions {
  query?: string
  connectionId?: string
  limit?: number
  offset?: number
}

export interface QueryHistoryStore {
  schemaVersion(): number
  record(entry: QueryHistoryInput): number
  search(options?: QueryHistorySearchOptions): QueryHistoryEntry[]
  close(): void
}

interface Migration {
  version: number
  up(db: Database): void
}

const MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    up(db) {
      db.run(`
        CREATE TABLE IF NOT EXISTS query_history (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          connection_id TEXT NOT NULL,
          sql TEXT NOT NULL,
          started_at TEXT NOT NULL,
          duration_ms INTEGER NOT NULL,
          row_count INTEGER,
          status TEXT NOT NULL CHECK (status IN ('ok', 'error', 'cancelled'))
        );
        CREATE INDEX IF NOT EXISTS idx_query_history_started
          ON query_history (started_at DESC, id DESC);
        CREATE INDEX IF NOT EXISTS idx_query_history_connection
          ON query_history (connection_id, started_at DESC, id DESC);
      `)
    },
  },
]

export const HISTORY_SCHEMA_VERSION = MIGRATIONS[MIGRATIONS.length - 1]!.version

function readUserVersion(db: Database): number {
  const row = db.query("PRAGMA user_version").get() as { user_version: number } | null
  return row ? Number(row.user_version) : 0
}

function runMigrations(db: Database): void {
  db.run("BEGIN IMMEDIATE")
  try {
    const current = readUserVersion(db)
    if (current > HISTORY_SCHEMA_VERSION) {
      throw new Error(
        `History database schema version (${current}) is newer than supported (${HISTORY_SCHEMA_VERSION})`,
      )
    }
    for (const migration of MIGRATIONS) {
      if (migration.version <= current) continue
      migration.up(db)
      db.run(`PRAGMA user_version = ${migration.version}`)
    }
    db.run("COMMIT")
  } catch (error) {
    db.run("ROLLBACK")
    throw error
  }
}

/**
 * Replaces the passwords a statement can spell out: `PASSWORD 'x'` in role and
 * user-mapping commands, and connection strings or URLs inside a literal.
 */
function redactSecrets(sql: string): string {
  return sql
    .replace(
      /\b(password\s*=?\s*)(?:E'(?:[^'\\]|''|\\[\s\S])*'|'(?:[^']|'')*'|\$(\w*)\$[\s\S]*?\$\2\$)/gi,
      "$1'***'",
    )
    .replace(/'(?:[^']|'')*'/g, (literal) =>
      literal.replace(/\b(password\s*=\s*)(?:''.*?''|[^\s'&]+)/gi, "$1***"),
    )
    .replace(/(:\/\/[^\s:@/']*:)[^\s@/']+@/g, "$1***@")
}

export function openQueryHistory(dbPath: string): QueryHistoryStore {
  if (dbPath !== ":memory:") {
    mkdirSync(dirname(dbPath), { recursive: true })
  }

  const db = new Database(dbPath, { create: true })
  try {
    db.run("PRAGMA busy_timeout = 5000")
    runMigrations(db)
  } catch (error) {
    db.close()
    throw error
  }

  const insertStmt = db.query(`
    INSERT INTO query_history (connection_id, sql, started_at, duration_ms, row_count, status)
    VALUES (?1, ?2, ?3, ?4, ?5, ?6)
  `)

  return {
    schemaVersion(): number {
      return readUserVersion(db)
    },

    record(entry: QueryHistoryInput): number {
      const result = insertStmt.run(
        entry.connectionId,
        redactSecrets(entry.sql),
        entry.startedAt,
        Math.max(0, Math.round(entry.durationMs)),
        entry.rowCount,
        entry.status,
      )
      return Number(result.lastInsertRowid)
    },

    search(options: QueryHistorySearchOptions = {}): QueryHistoryEntry[] {
      const clauses: string[] = []
      const params: Array<string | number> = []

      if (options.connectionId) {
        clauses.push("connection_id = ?")
        params.push(options.connectionId)
      }
      if (options.query?.trim()) {
        // SQLite LIKE is ASCII case-insensitive without breaking non-ASCII uppercase characters
        clauses.push("sql LIKE ? ESCAPE '\\'")
        const escaped = options.query
          .trim()
          .replaceAll("\\", "\\\\")
          .replaceAll("%", "\\%")
          .replaceAll("_", "\\_")
        params.push(`%${escaped}%`)
      }

      const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : ""
      const limit = Math.max(1, Math.min(1000, options.limit ?? 100))
      const offset = Math.max(0, options.offset ?? 0)
      params.push(limit, offset)

      const rows = db
        .query(
          `SELECT id, connection_id, sql, started_at, duration_ms, row_count, status
           FROM query_history
           ${where}
           ORDER BY started_at DESC, id DESC
           LIMIT ? OFFSET ?`,
        )
        .all(...params) as Array<{
        id: number
        connection_id: string
        sql: string
        started_at: string
        duration_ms: number
        row_count: number | null
        status: QueryHistoryStatus
      }>

      return rows.map((row) => ({
        id: row.id,
        connectionId: row.connection_id,
        sql: row.sql,
        startedAt: row.started_at,
        durationMs: row.duration_ms,
        rowCount: row.row_count,
        status: row.status,
      }))
    },

    close(): void {
      insertStmt.finalize()
      db.close()
    },
  }
}

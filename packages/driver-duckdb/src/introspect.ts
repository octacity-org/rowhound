import type { DuckDBConnection } from "@duckdb/node-api"
import type { Introspector, ObjectConstraint } from "@rowhound/driver-api"

const CONSTRAINT_KINDS: Record<string, ObjectConstraint["kind"]> = {
  "PRIMARY KEY": "primary-key",
  UNIQUE: "unique",
  "FOREIGN KEY": "foreign-key",
  CHECK: "check",
}

/** `duckdb_indexes()` gives an index's columns as text such as `[id, '(lower(title))']`. */
function indexColumns(expressions: string): string[] {
  const items = expressions.slice(1, -1).match(/'(?:[^']|'')*'|"(?:[^"]|"")*"|[^,\s][^,]*/g) ?? []
  return items.map((item) => {
    const quote = item[0]!
    return quote === "'" || quote === '"'
      ? item.slice(1, -1).replaceAll(quote + quote, quote)
      : item.trim()
  })
}

/** `run` gives a function the connection when no other statement uses it. */
export function createIntrospector(
  run: <T>(use: (connection: DuckDBConnection) => Promise<T>) => Promise<T>,
): Introspector {
  const query = <Row>(sql: string, values: string[] = []): Promise<Row[]> =>
    run(async (connection) => {
      const result = await connection.run(sql, values)
      return (await result.getRowObjectsJson()) as Row[]
    })

  return {
    async schemas() {
      const rows = await query<{ schema_name: string }>(
        "SELECT schema_name FROM duckdb_schemas() WHERE database_name = current_database() ORDER BY schema_name",
      )
      return rows.map((row) => row.schema_name)
    },

    async objects(schema) {
      return query(
        `SELECT schema_name AS schema, table_name AS name, 'table' AS kind FROM duckdb_tables()
           WHERE database_name = current_database() AND schema_name = $1 AND NOT internal
         UNION ALL
         SELECT schema_name, view_name, 'view' FROM duckdb_views()
           WHERE database_name = current_database() AND schema_name = $1 AND NOT internal
         ORDER BY name`,
        [schema],
      )
    },

    async describe(schema, name) {
      const inTable =
        "database_name = current_database() AND schema_name = $1 AND table_name = $2"
      const columns = await query<{
        column_name: string
        data_type: string
        is_nullable: boolean
        column_default: string | null
        is_generated: boolean
      }>(
        `SELECT column_name, data_type, is_nullable, column_default, is_generated FROM duckdb_columns()
           WHERE ${inTable} ORDER BY column_index`,
        [schema, name],
      )
      const constraints = await query<{
        constraint_type: string
        constraint_name: string
        constraint_text: string
        constraint_column_names: string[]
        referenced_table: string | null
        referenced_column_names: string[] | null
      }>(
        `SELECT constraint_type, constraint_name, constraint_text, constraint_column_names, referenced_table,
             referenced_column_names
           FROM duckdb_constraints() WHERE ${inTable} ORDER BY constraint_index`,
        [schema, name],
      )
      const indexes = await query<{ index_name: string; is_unique: boolean; expressions: string }>(
        `SELECT index_name, is_unique, expressions FROM duckdb_indexes()
           WHERE ${inTable} ORDER BY index_name`,
        [schema, name],
      )
      const primaryKey = constraints.find((row) => row.constraint_type === "PRIMARY KEY")
      return {
        columns: columns.map((row) => ({
          name: row.column_name,
          type: row.data_type,
          nullable: row.is_nullable,
          defaultValue: row.column_default,
          primaryKey: primaryKey?.constraint_column_names.includes(row.column_name) ?? false,
          ...(row.is_generated ? { generated: true } : {}),
        })),
        indexes: indexes.map((row) => ({
          name: row.index_name,
          columns: indexColumns(row.expressions),
          unique: row.is_unique,
        })),
        constraints: constraints.flatMap((row): ObjectConstraint[] => {
          const kind = CONSTRAINT_KINDS[row.constraint_type]
          if (!kind) return []
          return [
            {
              name: row.constraint_name,
              kind,
              columns: [...new Set(row.constraint_column_names)],
              ...(kind === "check" ? { definition: row.constraint_text } : {}),
              ...(kind === "foreign-key" && row.referenced_table
                ? {
                    referencedTable: row.referenced_table,
                    referencedColumns: row.referenced_column_names ?? [],
                  }
                : {}),
            },
          ]
        }),
      }
    },
  }
}

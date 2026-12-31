import { DuckDBInstance, type DuckDBConnection } from "@duckdb/node-api"
import {
  createDriverError,
  writeBackupFile,
  type BackupControl,
  type BackupOptions,
  type BackupResult,
  type BackupWriter,
} from "@rowhound/driver-api"
import { toDuckDbError } from "./errors.ts"

const ROWS_PER_INSERT = 500
/** Types whose text DuckDB always reads back as the same value. */
const EXACT_AS_TEXT =
  /^(U?(TINYINT|SMALLINT|INTEGER|BIGINT|HUGEINT)|BOOLEAN|FLOAT|DOUBLE|DECIMAL\(\d+,\d+\)|VARCHAR|DATE|UUID)$/

type Kind = "sequence" | "type" | "macro" | "table" | "view" | "index" | "trigger"

interface DatabaseObject {
  kind: Kind
  schema: string
  name: string
  /** For an index or a trigger, the table it belongs to. */
  table: string
  comment: string | null
  sql: string
  isTableMacro?: boolean
}

interface Macro {
  schema: string
  name: string
  type: "macro" | "table_macro"
  parameters: string[]
  types: (string | null)[]
  definition: string
  comment: string | null
}

const quoteName = (name: string) => `"${name.replaceAll('"', '""')}"`
const quoteText = (text: string) => `'${text.replaceAll("'", "''")}'`
const qualified = (object: { schema: string; name: string }) =>
  `${quoteName(object.schema)}.${quoteName(object.name)}`
const title = (object: { schema: string; name: string }) => `${object.schema}.${object.name}`

async function query<Row>(connection: DuckDBConnection, sql: string, values?: string[]): Promise<Row[]> {
  return (await (await connection.run(sql, values)).getRowObjectsJson()) as Row[]
}

/** The length of the text before the first comma or closing bracket that is not inside anything. */
function expressionLength(text: string): number {
  let depth = 0
  for (let i = 0; i < text.length; i++) {
    const char = text[i]!
    if (char === "'" || char === '"') {
      // A doubled quote ends one string and starts the next, which comes to the same.
      i = text.indexOf(char, i + 1)
      if (i === -1) return text.length
    } else if ("([{".includes(char)) depth++
    else if (depth > 0 && ")]}".includes(char)) depth--
    else if (depth === 0 && ",)".includes(char)) return i
  }
  return text.length
}

/** Reads the default values from a list such as `f(a, b INTEGER := 5)`, or null if it differs. */
function readDefaults(list: string, macros: Macro[]): (string | null)[][] | null {
  let rest = list
  const skip = (text: string) => {
    if (!rest.startsWith(text)) return false
    rest = rest.slice(text.length)
    return true
  }
  const all: (string | null)[][] = []
  for (const { parameters, types } of macros) {
    const start = rest.indexOf("(")
    if (!skip("\t") || start === -1) return null
    rest = rest.slice(start)
    const defaults: (string | null)[] = []
    for (const [index, parameter] of parameters.entries()) {
      const type = types[index]
      if (!skip(index === 0 ? "" : ", ") || !skip(parameter) || (type && !skip(` ${type}`))) return null
      if (skip(" := ")) {
        const length = expressionLength(rest)
        defaults.push(rest.slice(0, length))
        rest = rest.slice(length)
      } else defaults.push(null)
    }
    if (!skip(")")) return null
    skip("\n")
    all.push(defaults)
  }
  return all
}

/**
 * The macros as SQL. DuckDB's catalogue does not show the default values of parameters, but the
 * error for a wrong call does. That error ends a transaction, so this runs before one begins.
 */
async function readMacros(connection: DuckDBConnection, warnings: string[]): Promise<DatabaseObject[]> {
  const rows = await query<Macro>(
    connection,
    `SELECT schema_name AS schema, function_name AS name, function_type AS type, parameters,
       parameter_types AS types, macro_definition AS definition, comment
     FROM duckdb_functions()
     WHERE database_name = current_database() AND NOT internal AND function_type IN ('macro', 'table_macro')`,
  )
  const objects: DatabaseObject[] = []
  for (const macros of Map.groupBy(rows, (row) => `${row.type} ${qualified(row)}`).values()) {
    const macro = macros[0]!
    const isTableMacro = macro.type === "table_macro"
    let defaults: (string | null)[][] | null = macros.map(({ parameters }) => parameters.map(() => null))
    const most = Math.max(...macros.map(({ parameters }) => parameters.length))
    if (most > 0) {
      const call = `${qualified(macro)}(${Array(most + 1).fill("NULL").join(", ")})`
      const message = await connection.run(isTableMacro ? `SELECT * FROM ${call}` : `SELECT ${call}`).then(
        () => "",
        (error) => toDuckDbError(error).message,
      )
      const read = readDefaults(message.split("Candidate macros:\n")[1] ?? "", macros)
      if (read) defaults = read
      else {
        warnings.push(
          `The macro ${title(macro)} is in the backup without default values for its parameters, because Rowhound could not read whether it has any.`,
        )
      }
    }
    const versions = macros.map(({ parameters, types, definition }, version) => {
      const list = parameters.map((parameter, index) => {
        const value = defaults[version]![index]
        const type = types[index] ? ` ${types[index]}` : ""
        return `${quoteName(parameter)}${type}${value === null ? "" : ` := ${value}`}`
      })
      return `(${list.join(", ")}) AS ${isTableMacro ? "TABLE " : ""}(${definition})`
    })
    objects.push({
      kind: "macro",
      schema: macro.schema,
      name: macro.name,
      table: macro.name,
      comment: macro.comment,
      sql: `CREATE MACRO ${qualified(macro)} ${versions.join(", ")};`,
      isTableMacro,
    })
  }
  return objects
}

async function readObjects(connection: DuckDBConnection): Promise<DatabaseObject[]> {
  const objects = await query<DatabaseObject>(
    connection,
    `SELECT 'sequence' AS kind, schema_name AS schema, sequence_name AS name, sequence_name AS table, comment, sql
       FROM duckdb_sequences() WHERE database_name = current_database()
     UNION ALL
     SELECT 'type', schema_name, type_name, type_name, comment, ''
       FROM duckdb_types() WHERE database_name = current_database() AND NOT internal
     UNION ALL
     SELECT 'table', schema_name, table_name, table_name, comment, sql
       FROM duckdb_tables() WHERE database_name = current_database() AND NOT internal
     UNION ALL
     SELECT 'view', schema_name, view_name, view_name, comment, sql
       FROM duckdb_views() WHERE database_name = current_database() AND NOT internal
     UNION ALL
     SELECT 'index', schema_name, index_name, table_name, comment, sql
       FROM duckdb_indexes() WHERE database_name = current_database() AND sql IS NOT NULL
     UNION ALL
     SELECT 'trigger', schema_name, trigger_name, table_name, comment, sql
       FROM duckdb_triggers() WHERE database_name = current_database()`,
  )
  for (const sequence of objects.filter(({ kind }) => kind === "sequence")) {
    // DuckDB writes the name without its schema and without quotes.
    const rest = sequence.sql.slice(sequence.sql.lastIndexOf(" INCREMENT BY "))
    sequence.sql = `CREATE SEQUENCE ${qualified(sequence)}${rest}`
  }
  for (const type of objects.filter(({ kind }) => kind === "type")) {
    const [row] = await query<{ definition: string }>(
      connection,
      `SELECT typeof(NULL::${qualified(type)}) AS definition`,
    )
    type.sql = `CREATE TYPE ${qualified(type)} AS ${row!.definition};`
  }
  return objects
}

/**
 * Puts macros, tables and views in an order in which they can be created. They refer to each other
 * in ways that DuckDB does not list in full, so this creates them, empty, in a database in memory.
 */
async function orderObjects(
  schemas: string[],
  objects: DatabaseObject[],
  warnings: string[],
): Promise<DatabaseObject[]> {
  const instance = await DuckDBInstance.create(":memory:")
  const connection = await instance.connect()
  try {
    for (const schema of schemas) await connection.run(`CREATE SCHEMA IF NOT EXISTS ${quoteName(schema)}`)
    const ordered: DatabaseObject[] = []
    let remaining = objects.filter(({ kind }) => kind !== "index" && kind !== "trigger")
    const errors = new Map<DatabaseObject, string>()
    for (let progress = true; progress && remaining.length > 0; ) {
      progress = false
      const failed: DatabaseObject[] = []
      for (const object of remaining) {
        try {
          await connection.run(object.sql)
        } catch (error) {
          // It may name other objects as they are named inside its own schema.
          const inSchema = `USE ${quoteName(object.schema)}; ${object.sql} USE main;`
          const works = await connection.run(inSchema).then(
            () => true,
            () => false,
          )
          if (!works) {
            await connection.run("USE main")
            failed.push(object)
            errors.set(object, toDuckDbError(error).message.split("\n")[0]!)
            continue
          }
          object.sql = inSchema
        }
        ordered.push(object)
        progress = true
      }
      remaining = failed
    }
    for (const object of remaining) {
      const reason = errors.get(object)!
      if (object.kind !== "view" && object.kind !== "macro") {
        throw createDriverError("other", `Cannot back up the ${object.kind} ${title(object)}: ${reason}`)
      }
      warnings.push(
        `The ${object.kind} ${title(object)} is not in the backup, because it does not work: ${reason}`,
      )
    }
    return ordered
  } finally {
    connection.closeSync()
    instance.closeSync()
  }
}

/** Writes the database as a script that makes it again. */
export async function writeDuckDbBackup(
  connection: DuckDBConnection,
  options: BackupOptions,
  control: BackupControl,
): Promise<BackupResult> {
  const { contents, scope } = options
  const structure = contents !== "data"
  const warnings: string[] = []
  const macros = await readMacros(connection, warnings)

  // One transaction, so that every table is read as it was at the same moment.
  await connection.run("BEGIN")
  const schemas = (
    await query<{ name: string }>(
      connection,
      "SELECT schema_name AS name FROM duckdb_schemas() WHERE database_name = current_database() AND NOT internal",
    )
  ).map(({ name }) => name)
  const objects = [...(await readObjects(connection)), ...macros]
  const first: Kind[] = ["sequence", "type", "macro", "table", "view"]
  objects.sort((a, b) => first.indexOf(a.kind) - first.indexOf(b.kind))
  const ordered = await orderObjects(schemas, objects, warnings)

  const only = scope?.table
  const target = ordered.find(
    ({ kind, schema, name }) =>
      (kind === "table" || kind === "view") && schema === scope?.schema && name === only,
  )
  const inScope = ({ kind, schema, name, table }: DatabaseObject) => {
    if (!scope) return true
    if (only === undefined) return schema === scope.schema
    if (kind === "sequence" || kind === "macro") return target?.sql.includes(name) ?? false
    return kind !== "type" && schema === scope.schema && table === only
  }
  const chosen = ordered.filter(inScope)
  const later = objects.filter((object) => ["index", "trigger"].includes(object.kind) && inScope(object))

  await writeBackupFile(options.destinationPath, control.signal, async (write) => {
    await write("-- SQL backup made by Rowhound\nBEGIN TRANSACTION;\n")
    if (structure) {
      const used = scope ? new Set(chosen.map(({ schema }) => schema)) : schemas
      for (const schema of used) {
        if (schema !== "main") await write(`CREATE SCHEMA IF NOT EXISTS ${quoteName(schema)};\n`)
      }
      for (const { sql } of chosen) await write(`${sql}\n`)
    }
    if (contents !== "structure") {
      for (const table of chosen) {
        if (table.kind === "table") await writeRows(connection, table, control, write)
      }
    }
    if (structure) {
      // After the rows, so that no trigger runs for them.
      for (const { sql } of later) await write(`${sql}\n`)
      await writeComments(connection, [...chosen, ...later], write)
    }
    await write("COMMIT;\n")
  })
  return { warnings }
}

async function writeComments(
  connection: DuckDBConnection,
  objects: DatabaseObject[],
  write: BackupWriter,
) {
  for (const object of objects) {
    if (object.comment === null || object.kind === "trigger") continue
    const kind = object.isTableMacro ? "MACRO TABLE" : object.kind.toUpperCase()
    await write(`COMMENT ON ${kind} ${qualified(object)} IS ${quoteText(object.comment)};\n`)
  }
  const columns = await query<{ schema: string; name: string; column: string; comment: string }>(
    connection,
    `SELECT schema_name AS schema, table_name AS name, column_name AS column, comment FROM duckdb_columns()
       WHERE database_name = current_database() AND NOT internal AND comment IS NOT NULL`,
  )
  for (const row of columns) {
    if (!objects.some(({ kind, schema, name }) => (kind === "table" || kind === "view") && schema === row.schema && name === row.name)) {
      continue
    }
    await write(`COMMENT ON COLUMN ${qualified(row)}.${quoteName(row.column)} IS ${quoteText(row.comment)};\n`)
  }
}

/**
 * A query for the rows of a table that refers to itself, with how many rows each of them needs
 * before it. DuckDB does not accept a row before the row that it refers to.
 */
async function levelsQuery(connection: DuckDBConnection, table: DatabaseObject): Promise<string | null> {
  const keys = await query<{ columns: string[]; referenced: string[] }>(
    connection,
    `SELECT constraint_column_names AS columns, referenced_column_names AS referenced FROM duckdb_constraints()
       WHERE database_name = current_database() AND schema_name = $1 AND table_name = $2
         AND constraint_type = 'FOREIGN KEY' AND referenced_table = $2`,
    [table.schema, table.name],
  )
  if (keys.length === 0) return null
  const from = qualified(table)
  const refers = keys
    .map(({ columns, referenced }) =>
      `(${columns.map((column, i) => `c.${quoteName(column)} = p.${quoteName(referenced[i]!)}`).join(" AND ")})`,
    )
    .join(" OR ")
  const levels = `WITH RECURSIVE steps(row_id, level) AS (
      SELECT c.rowid, 0::BIGINT FROM ${from} c WHERE NOT EXISTS (SELECT 1 FROM ${from} p WHERE ${refers})
      UNION
      SELECT c.rowid, s.level + 1 FROM steps s JOIN ${from} p ON p.rowid = s.row_id JOIN ${from} c ON ${refers}
        WHERE s.level < (SELECT count(*) FROM ${from})
    ), levels AS (SELECT row_id, max(level) AS level FROM steps GROUP BY row_id)`
  const [row] = await query<{ circular: boolean }>(
    connection,
    `${levels} SELECT (SELECT count(*) FROM levels) < (SELECT count(*) FROM ${from})
       OR coalesce((SELECT max(level) FROM levels), 0) >= greatest((SELECT count(*) FROM ${from}), 1) AS circular`,
  )
  if (row!.circular) {
    throw createDriverError(
      "other",
      `Cannot back up the rows of ${title(table)}: some of them refer to each other in a circle, and DuckDB accepts no row before the one it refers to`,
    )
  }
  return levels
}

async function writeRows(
  connection: DuckDBConnection,
  table: DatabaseObject,
  control: BackupControl,
  write: BackupWriter,
) {
  const from = qualified(table)
  let rowsWritten = 0
  control.onProgress({ object: title(table), rowsWritten })

  const columns = await query<{ name: string; type: string }>(
    connection,
    `SELECT column_name AS name, data_type AS type FROM duckdb_columns()
       WHERE database_name = current_database() AND schema_name = $1 AND table_name = $2 AND NOT is_generated
       ORDER BY column_index`,
    [table.schema, table.name],
  )
  const uncertain = columns.filter(({ type }) => !EXACT_AS_TEXT.test(type))
  if (uncertain.length > 0) {
    const checks = uncertain.map(({ name, type }) => {
      const column = quoteName(name)
      return `coalesce(bool_and(TRY_CAST(${column}::VARCHAR AS ${type}) IS NOT DISTINCT FROM ${column}), true)`
    })
    const [row] = await (await connection.run(`SELECT ${checks.join(", ")} FROM ${from}`)).getRows()
    const failed = uncertain[row!.indexOf(false)]
    if (failed) {
      throw createDriverError(
        "other",
        `Cannot back up the rows of ${title(table)}: DuckDB does not read the values of column "${failed.name}" (${failed.type}) back from text`,
      )
    }
  }

  const literals = columns.map(({ name, type }) => {
    const text = `t.${quoteName(name)}::VARCHAR`
    const literal = /^(U?(TINYINT|SMALLINT|INTEGER|BIGINT)|BOOLEAN)$/.test(type)
      ? text
      : `'''' || replace(replace(${text}, '''', ''''''), chr(0), '''||chr(0)||''') || ''''`
    return `coalesce(${literal}, 'NULL')`
  })
  const values = `'(' || concat_ws(', ', ${literals.join(", ")}) || ')'`
  const levels = await levelsQuery(connection, table)
  const result = await connection.stream(
    levels
      ? `${levels} SELECT ${values}, levels.level FROM ${from} t JOIN levels ON levels.row_id = t.rowid ORDER BY levels.level`
      : `SELECT ${values}, 0 FROM ${from} t`,
  )
  const start = `INSERT INTO ${from} (${columns.map(({ name }) => quoteName(name)).join(", ")}) VALUES\n`

  let rows: string[] = []
  let level: unknown = null
  const flush = async () => {
    if (rows.length === 0) return
    await write(`${start}${rows.join(",\n")};\n`)
    rowsWritten += rows.length
    rows = []
    control.onProgress({ object: title(table), rowsWritten })
  }
  for (let chunk = await result.fetchChunk(); chunk && chunk.rowCount > 0; chunk = await result.fetchChunk()) {
    for (const [row, rowLevel] of chunk.getRows()) {
      if (rows.length === ROWS_PER_INSERT || rowLevel !== level) await flush()
      level = rowLevel
      rows.push(row as string)
    }
  }
  await flush()
}

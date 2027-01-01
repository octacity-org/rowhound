import {
  writeBackupFile,
  type BackupControl,
  type BackupOptions,
  type BackupResult,
  type BackupWriter,
} from "./backup.ts"
import type { QueryHandle, Row } from "./types.ts"

const ROWS_PER_BATCH = 500
/** SQLite allows an expression to be 1000 levels deep, and every `||` is one. */
const COLUMNS_PER_EXPRESSION = 100

interface SchemaEntry {
  type: string
  name: string
  table: string
  sql: string
}

const quoteName = (name: string) => `"${name.replaceAll('"', '""')}"`
const quoteText = (text: string) => `'${text.replaceAll("'", "''")}'`
/** On a new line where the statement may end in a comment, which would hide the semicolon. */
const terminated = (sql: string) => `${sql}${sql.includes("--") ? "\n" : ""};\n`

function text(row: Row, index: number): string {
  const cell = row[index]!
  return cell.kind === "null" ? "" : String((cell as { value: unknown }).value)
}

/**
 * A value as an SQL literal. SQLite's quote() does most of it, but stops at a NUL character and,
 * in older versions, writes infinity as a word that SQL does not have.
 */
function literal(column: string): string {
  return `CASE WHEN typeof(${column}) = 'text' AND instr(${column}, char(0)) THEN 'CAST(X''' || hex(CAST(${column} AS BLOB)) || ''' AS TEXT)'
    WHEN typeof(${column}) = 'real' AND abs(${column}) = 9e999 THEN iif(${column} > 0, '9e999', '-9e999')
    ELSE quote(${column}) END`
}

/**
 * Writes a database that SQLite reads as a script that makes it again. `execute` runs a statement
 * on a session that nothing else uses. This follows the `.dump` command of SQLite's own shell.
 * `setup` goes before the transaction of a script that makes a whole database.
 */
export async function writeSqliteBackup(
  execute: (sql: string) => QueryHandle,
  options: BackupOptions,
  control: BackupControl,
  setup = "",
): Promise<BackupResult> {
  const all = async (sql: string): Promise<Row[]> => {
    const handle = execute(sql)
    const rows: Row[] = []
    for (let batch = await handle.fetch(1000); batch; batch = await handle.fetch(1000)) {
      rows.push(...batch)
    }
    return rows
  }

  // One transaction, so that every table is read as it was at the same moment.
  await execute("BEGIN").rowsAffected()
  try {
    return await writeBackupFile(options.destinationPath, control.signal, (write) =>
      writeScript(all, execute, options, control, setup, write),
    )
  } finally {
    await execute("ROLLBACK").rowsAffected()
  }
}

async function writeScript(
  all: (sql: string) => Promise<Row[]>,
  execute: (sql: string) => QueryHandle,
  options: BackupOptions,
  control: BackupControl,
  setup: string,
  write: BackupWriter,
): Promise<BackupResult> {
  const { contents, scope } = options
  const structure = contents !== "data"
  const rows = contents !== "structure"
  const schema = quoteName(scope?.schema ?? "main")
  const pragma = async (name: string) => text((await all(`PRAGMA ${schema}.${name}`))[0]!, 0)

  const kinds = new Map(
    (await all(`PRAGMA ${schema}.table_list`)).map((row) => [text(row, 1), text(row, 2)]),
  )
  const entries = (
    await all(
      `SELECT type, name, tbl_name, sql FROM ${schema}.sqlite_schema
         WHERE sql IS NOT NULL AND substr(name, 1, 7) <> 'sqlite_' ORDER BY rowid`,
    )
  )
    .map(
      (row): SchemaEntry => ({
        type: text(row, 0),
        name: text(row, 1),
        table: text(row, 2),
        sql: text(row, 3),
      }),
    )
    .filter(({ table }) => scope?.table === undefined || table === scope.table)
  const allTables = entries.filter(({ type }) => type === "table")
  const virtualTables = allTables.filter(({ name }) => kinds.get(name) === "virtual")
  // A virtual table makes its own "shadow" tables, in which it keeps its content.
  const tables = allTables.filter(({ name }) => !["virtual", "shadow"].includes(kinds.get(name)!))
  const warnings: string[] = []

  const encoding = await pragma("encoding")
  // Text in a UTF-16 database becomes UTF-16 bytes.
  const decoder = encoding === "UTF-8" ? null : new TextDecoder(encoding.toLowerCase())

  await write("-- SQL backup made by Rowhound\nPRAGMA foreign_keys = OFF;\n")
  if (structure && decoder) await write(`PRAGMA encoding = '${encoding}';\n`)
  if (structure && !scope?.table) await write(setup)
  await write("BEGIN;\n")
  if (structure && !scope?.table) {
    for (const name of ["user_version", "application_id"]) {
      const value = await pragma(name)
      if (value !== "0") await write(`PRAGMA ${name} = ${value};\n`)
    }
  }

  for (const table of tables) {
    if (structure) await write(terminated(table.sql))
    if (rows) await writeRows(table.name, await storedColumns(table.name))
  }
  if (rows && kinds.has("sqlite_sequence")) {
    for (const row of await all(`SELECT name, seq FROM ${schema}.sqlite_sequence`)) {
      const name = text(row, 0)
      if (!tables.some((table) => table.name === name)) continue
      await write(
        `DELETE FROM sqlite_sequence WHERE name = ${quoteText(name)};\n` +
          `INSERT INTO sqlite_sequence VALUES (${quoteText(name)}, ${text(row, 1)});\n`,
      )
    }
  }

  // After the rows, so that no trigger runs for them. A trigger may belong to a view, and a virtual
  // table may read its content from a table or a view.
  const writeEntries = async (type: string) => {
    if (!structure) return
    for (const entry of entries) if (entry.type === type) await write(terminated(entry.sql))
  }
  await writeEntries("view")
  for (const table of virtualTables) {
    if (structure) await write(terminated(table.sql))
    if (rows) await writeVirtualRows(table)
  }
  await writeEntries("index")
  await writeEntries("trigger")
  await write("COMMIT;\n")
  return { warnings }

  /** The columns that take a value, which generated and hidden ones do not. */
  async function storedColumns(name: string): Promise<{ names: string[]; all: boolean }> {
    const columns = await all(`PRAGMA ${schema}.table_xinfo(${quoteName(name)})`)
    const stored = columns.filter((row) => text(row, 6) === "0")
    return { names: stored.map((row) => quoteName(text(row, 1))), all: stored.length === columns.length }
  }

  async function writeVirtualRows({ name, sql }: SchemaEntry) {
    const module = /\bUSING\s+["'`[]?(\w+)/i.exec(sql)?.[1]?.toLowerCase() ?? ""
    const source = /\bcontent\s*=\s*("[^"]*"|'[^']*'|[^\s,)]*)/i.exec(sql)?.[1]
    if (/^fts[345]$/.test(module) && source !== undefined && !/^(''|"")?$/.test(source)) {
      // It indexes another table, so SQLite can make the index again.
      await write(`INSERT INTO ${quoteName(name)} (${quoteName(name)}) VALUES ('rebuild');\n`)
      return
    }
    if (source === undefined && /^(fts[345]|rtree|rtree_i32|geopoly)$/.test(module)) {
      const columns = await storedColumns(name).catch(() => null)
      if (columns) {
        // Rows of a full-text table have a number that no column shows.
        const names = module.startsWith("fts") ? ["rowid", ...columns.names] : columns.names
        await writeRows(name, { names, all: false })
        return
      }
    }
    warnings.push(
      `The content of ${name} is not in the backup, because Rowhound cannot read it back from its "${module}" module.`,
    )
  }

  async function writeRows(name: string, columns: { names: string[]; all: boolean }) {
    const stored = columns.names
    const list = columns.all ? "" : ` (${stored.join(", ")})`
    const parts: string[] = []
    for (let start = 0; start < stored.length; start += COLUMNS_PER_EXPRESSION) {
      const group = stored.slice(start, start + COLUMNS_PER_EXPRESSION)
      // Bytes, since text that is not valid UTF-8 does not survive a JavaScript string.
      parts.push(`CAST(${group.map(literal).join(" || ',' || ")} AS BLOB)`)
    }
    const handle = execute(`SELECT ${parts.map((part, i) => `${part} AS p${i}`).join(", ")} FROM ${schema}.${quoteName(name)}`)
    const start = Buffer.from(`INSERT INTO ${quoteName(name)}${list} VALUES (`)
    const comma = Buffer.from(",")
    const end = Buffer.from(");\n")

    let rowsWritten = 0
    control.onProgress({ object: name, rowsWritten })
    for (let batch = await handle.fetch(ROWS_PER_BATCH); batch; batch = await handle.fetch(ROWS_PER_BATCH)) {
      const chunks: Uint8Array[] = []
      for (const row of batch) {
        chunks.push(start)
        row.forEach((cell, index) => {
          if (index > 0) chunks.push(comma)
          const { value } = cell as { value: Uint8Array }
          chunks.push(decoder ? Buffer.from(decoder.decode(value)) : value)
        })
        chunks.push(end)
      }
      await write(Buffer.concat(chunks))
      rowsWritten += batch.length
      control.onProgress({ object: name, rowsWritten })
    }
  }
}

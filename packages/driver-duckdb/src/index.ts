import { realpathSync } from "node:fs"
import { createDriverError, importSql, sessionRunner, type Dialect, type Driver } from "@rowhound/driver-api"
import { loadDuckDb } from "./native.ts"

/** DuckDB's words that common SQL does not have, from its `duckdb_keywords()`. */
const KEYWORDS = [
  "anti",
  "asof",
  "attach",
  "columns",
  "describe",
  "detach",
  "exclude",
  "glob",
  "install",
  "lambda",
  "macro",
  "pivot",
  "positional",
  "pragma",
  "qualify",
  "sample",
  "semi",
  "summarize",
  "try_cast",
  "unpivot",
]

/** The words of `duckdb_keywords()` that need quotes when they are a table or column name. */
const RESERVED_KEYWORDS =
  "all analyse analyze and any array as asc asymmetric both case cast check collate column constraint create default deferrable desc describe distinct do else end except false fetch for foreign from group having in initially intersect into lambda lateral leading limit not null offset on only or order pivot pivot_longer pivot_wider placing primary qualify references returning select show some summarize symmetric table then to trailing true union unique unpivot using variadic when where window with".split(
    " ",
  )

const TYPES = [
  "bignum",
  "bit",
  "geometry",
  "hugeint",
  "list",
  "map",
  "struct",
  "timestamp_ms",
  "timestamp_ns",
  "timestamp_s",
  "timestamptz",
  "timetz",
  "tinyint",
  "ubigint",
  "uhugeint",
  "uinteger",
  "union",
  "usmallint",
  "utinyint",
  "uuid",
  "variant",
]

export const duckdbDialect: Dialect = {
  base: "standard",
  keywords: KEYWORDS,
  reservedKeywords: RESERVED_KEYWORDS,
  types: TYPES,
  dollarQuotedStrings: true,
  quoteIdentifier: (name) => `"${name.replaceAll('"', '""')}"`,
}

/**
 * DuckDB's JavaScript, once its library is loaded. The app imports this file only to describe the
 * driver, so nothing here loads DuckDB before a file is opened or created.
 */
async function loadSessions() {
  loadDuckDb()
  return import("./session.ts")
}

export const duckdbDriver: Driver = {
  id: "duckdb",
  displayName: "DuckDB",
  connectionFields: [
    {
      name: "path",
      label: "Database file",
      kind: "file",
      required: true,
      placeholder: "/path/to/database.duckdb",
    },
  ],
  dialect: duckdbDialect,

  async createDatabase(path) {
    const { createDatabaseFile } = await loadSessions()
    await createDatabaseFile(path)
  },

  async connect(config, _secrets, options) {
    const path = config.path?.trim()
    if (!path) {
      throw createDriverError("other", "DuckDB database path is required")
    }
    let file: string
    try {
      // DuckDB recognizes an open file by its path, so a link must not give it another one.
      file = realpathSync(path)
    } catch (error) {
      throw createDriverError(
        "other",
        (error as NodeJS.ErrnoException).code === "ENOENT"
          ? `Database file not found: ${path}`
          : (error as Error).message,
      )
    }
    const { openSession } = await loadSessions()
    const session = await openSession(file, options.readOnly)
    return {
      ...session,
      import: (importOptions, control) =>
        importSql(sessionRunner(session), duckdbDialect, importOptions, control),
    }
  },
}

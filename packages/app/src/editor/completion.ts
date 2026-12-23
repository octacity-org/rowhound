import {
  createSqlDocument,
  type CompletionContext,
  type ScopeTable,
  type SqlDialect,
} from "@rowhound/sql-syntax"
import type { ObjectColumn } from "@rowhound/driver-api"
import {
  defaultQuoteIdentifier,
  objectKey,
  type SchemaTreeController,
  type SchemaTreeState,
} from "../schema/schema-tree"

export interface CompletionItem {
  kind: "column" | "table" | "schema" | "function" | "keyword"
  /** What the list shows. */
  label: string
  /** The text to insert. */
  text: string
  /** A column's type, or where a name comes from. */
  detail: string
}

const MAX_ITEMS = 100

/** Drivers list tables and columns, but no functions, so these are the common built-in ones. */
const FUNCTIONS = {
  shared: [
    "abs", "avg", "coalesce", "count", "date", "length", "lower", "max", "min", "nullif",
    "random", "replace", "round", "row_number", "rank", "dense_rank", "lag", "lead",
    "first_value", "last_value", "substr", "sum", "trim", "upper",
  ],
  postgres: [
    "age", "array_agg", "bool_and", "bool_or", "concat", "date_trunc", "generate_series",
    "greatest", "jsonb_agg", "jsonb_build_object", "least", "now", "regexp_replace", "split_part",
    "string_agg", "to_char", "to_date", "to_timestamp", "unnest",
  ],
  sqlite: [
    "changes", "datetime", "group_concat", "ifnull", "iif", "instr", "json_array", "json_each",
    "json_extract", "json_object", "julianday", "last_insert_rowid", "printf", "strftime", "time",
    "total", "typeof", "unixepoch",
  ],
}

/** The schema that a name without one is looked up in, as far as the app can tell. */
function defaultSchema(dialect: SqlDialect, schemas: readonly string[]): string | undefined {
  const usual = dialect.base === "postgres" ? "public" : "main"
  return schemas.includes(usual) ? usual : schemas[0]
}

function same(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase()
}

/** The database objects behind a table in scope: its schema and name, as introspection spells them. */
function objectsOf(
  table: ScopeTable,
  dialect: SqlDialect,
  state: SchemaTreeState,
): { schema: string; name: string }[] {
  return table.tables.flatMap((wanted) => {
    const schema = wanted.schema
      ? state.schemas.find((each) => same(each, wanted.schema!))
      : defaultSchema(dialect, state.schemas)
    const found = schema && state.objectsBySchema[schema]?.find(({ name }) => same(name, wanted.name))
    return found ? [{ schema: found.schema, name: found.name }] : []
  })
}

function scopeFor(context: CompletionContext): ScopeTable[] {
  const { scope, qualifier } = context
  if (qualifier === null) return scope
  return scope.filter(({ name }) => same(name, qualifier)).slice(0, 1)
}

/** Loads the names that `context` needs and the connection has not loaded yet. */
export async function loadNames(
  context: CompletionContext,
  dialect: SqlDialect,
  schema: SchemaTreeController,
): Promise<void> {
  const { schemas } = schema.state()
  const wanted = new Set<string | undefined>()
  if (context.tables && context.qualifier) {
    wanted.add(schemas.find((each) => same(each, context.qualifier!)))
  } else if (context.tables) {
    wanted.add(defaultSchema(dialect, schemas))
  }
  const tables = context.columns ? scopeFor(context) : []
  for (const { schema: named } of tables.flatMap((table) => table.tables)) {
    wanted.add(named ? schemas.find((each) => same(each, named)) : defaultSchema(dialect, schemas))
  }
  await Promise.all([...wanted].flatMap((each) => (each ? [schema.ensureObjects(each)] : [])))
  await Promise.all(
    tables
      .flatMap((table) => objectsOf(table, dialect, schema.state()))
      .map((object) => schema.ensureDetail(object.schema, object.name)),
  )
}

const plainNames = new Map<string, boolean>()

/** Whether the database reads `name` back unquoted. A keyword such as `order` may not work as a name. */
function isPlainName(dialect: SqlDialect, name: string): boolean {
  const plain = dialect.base === "postgres" ? /^[a-z_][a-z0-9_$]*$/ : /^[a-z_][a-z0-9_]*$/i
  if (!plain.test(name)) return false
  const key = `${dialect.base} ${name}`
  let known = plainNames.get(key)
  if (known === undefined) {
    const isKeyword = createSqlDocument(dialect, name).tokens()[0]?.kind !== "identifier"
    known =
      !isKeyword || createSqlDocument(dialect, `SELECT ${name}.x FROM ${name}`).errors(0).length === 0
    plainNames.set(key, known)
  }
  return known
}

/** What to list for `context`, best match first, from the names loaded so far. */
export function completionItems(
  context: CompletionContext,
  dialect: SqlDialect,
  state: SchemaTreeState,
): CompletionItem[] {
  const items: CompletionItem[] = []
  const add = (kind: CompletionItem["kind"], label: string, detail: string, text = label) =>
    items.push({ kind, label, detail, text })

  if (context.columns) {
    const tables = scopeFor(context)
    for (const table of tables) {
      for (const column of table.columns) add("column", column, table.name)
      for (const object of objectsOf(table, dialect, state)) {
        const detail = state.detailsByObject[objectKey(object.schema, object.name)]
        const columns: ObjectColumn[] = detail?.columns ?? []
        for (const { name, type } of columns) {
          add("column", name, tables.length > 1 ? `${table.name} · ${type}` : type)
        }
      }
    }
    if (context.qualifier === null) {
      for (const table of tables) add("table", table.name, "")
    }
  }
  if (context.tables) {
    const schema =
      context.qualifier === null
        ? defaultSchema(dialect, state.schemas)
        : state.schemas.find((each) => same(each, context.qualifier!))
    if (context.qualifier === null) for (const name of context.ctes) add("table", name, "CTE")
    for (const { name, kind } of (schema && state.objectsBySchema[schema]) || []) {
      add("table", name, kind === "table" ? "" : kind.replace("-", " "))
    }
    if (context.qualifier === null) for (const name of state.schemas) add("schema", name, "schema")
  }
  if (context.functions) {
    const own = dialect.base === "postgres" || dialect.base === "sqlite" ? FUNCTIONS[dialect.base] : []
    for (const name of [...FUNCTIONS.shared, ...own]) add("function", name, "function", `${name}(`)
  }
  const lower = /[a-z]/.test(context.prefix) && context.prefix === context.prefix.toLowerCase()
  for (const keyword of context.keywords) {
    add("keyword", lower ? keyword.toLowerCase() : keyword, "")
  }

  const prefix = context.prefix.replace(/^["`[]|["`\]]$/g, "").toLowerCase()
  const quality = ({ label }: CompletionItem) => {
    const name = label.toLowerCase()
    if (name === prefix) return 0
    if (name.startsWith(prefix)) return 1
    return name.split("_").some((part) => part.startsWith(prefix)) ? 2 : 3
  }
  const seen = new Set<string>()
  return items
    .map((item) => ({ item, rank: quality(item) }))
    .filter(({ item, rank }) => {
      const key = `${item.kind} ${item.label} ${item.detail}`
      return rank < 3 && !seen.has(key) && seen.add(key)
    })
    .sort((a, b) => a.rank - b.rank)
    .slice(0, MAX_ITEMS)
    .map(({ item }) =>
      item.kind === "keyword" || item.kind === "function" || isPlainName(dialect, item.label)
        ? item
        : { ...item, text: (dialect.quoteIdentifier ?? defaultQuoteIdentifier)(item.label) },
    )
}

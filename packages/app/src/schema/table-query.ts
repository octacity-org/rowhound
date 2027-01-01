import type { DbObjectKind, ObjectColumn, ObjectDetail } from "@rowhound/driver-api"

export interface TableRef {
  readonly schema: string
  readonly name: string
  readonly kind: DbObjectKind
}

const TIME_TYPE = /^(?:timestamp|datetime|date)/i
const TEXT_TYPE = /text|char|string|^$/i
const NUMBER_TYPE = /int|num/i
/** What the name of a time ends with. */
const TIME_ENDINGS = new Set(["at", "on", "date", "datetime", "timestamp", "time"])
const CREATED = new Set(["created", "inserted", "added"])
/** Times that do not say when the row was added. */
const OTHER_TIMES = new Set([
  "updated", "modified", "changed", "deleted", "removed", "birth", "birthday", "born", "dob", "due",
  "expires", "expiry", "expiration", "until", "next", "last", "scheduled", "planned", "end", "ends",
])

/** The words of a name, such as "createdAt" or "created_at". */
const wordsOf = (name: string) =>
  name.replace(/([a-z\d])([A-Z])/g, "$1_$2").toLowerCase().split(/[^a-z\d]+/)

function isTime({ name, type }: ObjectColumn): boolean {
  const ending = wordsOf(name).at(-1)!
  return TIME_TYPE.test(type) || (TEXT_TYPE.test(type) && (TIME_ENDINGS.has(ending) || CREATED.has(ending)))
}

function isCreationTime(column: ObjectColumn): boolean {
  const words = wordsOf(column.name)
  if (!words.some((word) => CREATED.has(word))) return false
  // Some databases keep times as the seconds since 1970.
  return isTime(column) || (NUMBER_TYPE.test(column.type) && TIME_ENDINGS.has(words.at(-1)!))
}

/** Reads a table or view with its newest rows first, as far as its columns tell. */
export function tableQuery(
  { schema, name, kind }: TableRef,
  { columns, constraints }: ObjectDetail,
  { driverId, quoteIdentifier }: { driverId: string; quoteIdentifier: (name: string) => string },
  limit?: number,
): string {
  const key =
    constraints.find((constraint) => constraint.kind === "primary-key")?.columns ??
    columns.filter((column) => column.primaryKey).map((column) => column.name)
  const time =
    columns.find(isCreationTime) ??
    columns.find(
      (column) =>
        isTime(column) && !column.nullable && !wordsOf(column.name).some((word) => OTHER_TIMES.has(word)),
    ) ??
    (key.length === 0 ? columns.find(isTime) : undefined)

  const order = key
    .filter((column) => column !== time?.name)
    .map((column) => `${quoteIdentifier(column)} DESC`)
  if (time) order.unshift(`${quoteIdentifier(time.name)} DESC${time.nullable ? " NULLS LAST" : ""}`)
  // All but PostgreSQL number a table's rows in the order in which they were added.
  if (order.length === 0 && kind === "table" && driverId !== "postgres") order.push("rowid DESC")
  return [
    "SELECT *",
    `FROM ${quoteIdentifier(schema)}.${quoteIdentifier(name)}`,
    ...(order.length > 0 ? [`ORDER BY ${order.join(", ")}`] : []),
    ...(limit === undefined ? [] : [`LIMIT ${limit}`]),
  ].join("\n") + ";"
}

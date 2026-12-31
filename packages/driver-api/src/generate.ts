import { sessionRunner } from "./import.ts"
import {
  anyText,
  between,
  momentFor,
  momentText,
  newSubject,
  numberRange,
  pick,
  plainName,
  quote,
  textLength,
  textMaker,
  valueKind,
  type Subject,
} from "./sample-values.ts"
import {
  createDriverError,
  toDriverError,
  type CellValue,
  type Dialect,
  type ObjectColumn,
  type ObjectConstraint,
  type ObjectDetail,
  type Session,
} from "./types.ts"

/** The most rows to add to one table at once. */
export const MAX_GENERATED_ROWS = 1_000_000
const BATCH_ROWS = 500
const PROGRESS_INTERVAL_MS = 100
const NULL_SHARE = 0.1
const RANDOM_TRIES = 50

export interface GenerateOptions {
  schema: string
  tables: { name: string; rows: number }[]
}

export interface GenerateProgress {
  table: string
  /** Of all tables together. */
  rows: number
  totalRows: number
}

export interface GenerateResult {
  tables: { name: string; rows: number }[]
  warnings: string[]
}

export interface GenerateControl {
  onProgress(progress: GenerateProgress): void
  signal: AbortSignal
}

/** A row's part that is chosen at once: a column, or the columns of one foreign key. Values are SQL. */
interface Slot {
  columns: string[]
  /** All the values it can have, if they are known. */
  pool?: string[][]
  next(subject: Subject): string[]
}

const other = (message: string) => createDriverError("other", message)
const plural = (count: number) => `${count.toLocaleString("en-US")} ${count === 1 ? "row" : "rows"}`

function shuffled<T>(list: T[]): T[] {
  for (let at = list.length - 1; at > 0; at--) {
    const swap = between(0, at)
    ;[list[at], list[swap]] = [list[swap]!, list[at]!]
  }
  return list
}

function sqlValue(cell: CellValue, dialect: Dialect): string {
  switch (cell.kind) {
    case "null":
      return "NULL"
    case "integer":
    case "float":
      return String(cell.value)
    case "boolean":
      return cell.value ? "TRUE" : "FALSE"
    case "bytes":
      return bytesValue(cell.value, dialect)
    case "json":
      return quote(JSON.stringify(cell.value))
    default:
      return quote(cell.value)
  }
}

function bytesValue(bytes: Uint8Array, dialect: Dialect): string {
  const hex = Buffer.from(bytes).toString("hex")
  if (dialect.base === "sqlite") return `x'${hex}'`
  return dialect.base === "postgres" ? `'\\x${hex}'` : `from_hex('${hex}')`
}

/** What the check constraints of a single column allow, as far as this understands them. */
function readChecks(column: string, constraints: readonly ObjectConstraint[]) {
  const limits: { low?: number; high?: number; allowed?: string[] } = {}
  const name = `(?:^|[^\\w."])"?${column.replace(/\W/g, "\\$&")}"?`
  for (const { kind, columns, definition } of constraints) {
    if (kind !== "check" || !definition || columns.length !== 1 || columns[0] !== column) continue
    if (/\b(or|not|case)\b/i.test(definition)) continue
    const list = new RegExp(`${name}\\)?(?:::[\\w ]+)?\\s*(?:in\\s*\\(|=\\s*any\\s*\\(+array\\[)(.*)`, "is").exec(definition)
    if (list) {
      limits.allowed = list[1]!.match(/'(?:[^']|'')*'|(?<![\w.])-?\d+(?:\.\d+)?/g) ?? undefined
      continue
    }
    const number = "\\(?'?(-?\\d+(?:\\.\\d+)?)"
    const low = (value: number) => (limits.low = Math.max(limits.low ?? -Infinity, value))
    const high = (value: number) => (limits.high = Math.min(limits.high ?? Infinity, value))
    for (const [, sign, text] of definition.matchAll(new RegExp(`${name}\\s*(>=|<=|>|<)\\s*${number}`, "gi"))) {
      const value = Number(text)
      if (sign === ">=") low(value)
      else if (sign === ">") low(value + 1)
      else if (sign === "<=") high(value)
      else high(value - 1)
    }
    const range = new RegExp(`${name}\\s+between\\s+${number}'?\\)?\\s+and\\s+${number}`, "i").exec(definition)
    if (range) {
      low(Number(range[1]))
      high(Number(range[2]))
    }
  }
  return limits
}

function rangeFor(column: string, limits: { low?: number; high?: number }, most: number): [number, number] {
  const [usualLow, usualHigh] = numberRange(column)
  let low = limits.low ?? usualLow
  let high = limits.high ?? usualHigh
  if (low > high) {
    if (limits.high === undefined) high = low + usualHigh - usualLow
    else low = high - (usualHigh - usualLow)
  }
  high = Math.min(high, most)
  return [Math.min(low, high), high]
}

/** Puts tables after the ones they refer to. A link that can be empty gives way in a circle. */
function inOrder(schema: string, tables: Map<string, ObjectDetail>): string[] {
  const waitsFor = (name: string, left: Set<string>, required: boolean) => {
    const { columns, constraints } = tables.get(name)!
    return constraints.some(
      (key) =>
        key.kind === "foreign-key" &&
        (key.referencedSchema ?? schema) === schema &&
        key.referencedTable !== name &&
        left.has(key.referencedTable!) &&
        !(required && key.columns.some((column) => columns.find((c) => c.name === column)?.nullable)),
    )
  }
  const left = new Set(tables.keys())
  const order: string[] = []
  while (left.size > 0) {
    const names = [...left]
    const next =
      names.find((name) => !waitsFor(name, left, false)) ??
      names.find((name) => !waitsFor(name, left, true)) ??
      names[0]!
    left.delete(next)
    order.push(next)
  }
  return order
}

/**
 * Adds made-up rows to tables, in one transaction. It follows column types, names, keys, links and
 * simple checks. The database refuses a row that breaks another rule, which undoes everything.
 */
export async function generateData(
  session: Session,
  dialect: Dialect,
  options: GenerateOptions,
  { onProgress, signal }: GenerateControl,
): Promise<GenerateResult> {
  const { schema } = options
  const runner = sessionRunner(session)
  const wanted = new Map(options.tables.filter(({ rows }) => rows > 0).map(({ name, rows }) => [name, rows]))
  const totalRows = [...wanted.values()].reduce((sum, rows) => sum + rows, 0)
  const id = (name: string) => dialect.quoteIdentifier(name)
  const path = (table: string, inSchema = schema) => `${id(inSchema)}.${id(table)}`

  let added = 0
  let current = ""
  let began = false
  let reported = -Infinity
  let stopping: Promise<unknown> = Promise.resolve()
  const stop = () => {
    stopping = Promise.resolve(runner.cancel?.()).catch(() => undefined)
  }

  const checkpoint = async () => {
    if (performance.now() - reported >= PROGRESS_INTERVAL_MS) {
      onProgress({ table: current, rows: added, totalRows })
      // Lets the message arrive that stops this.
      await Bun.sleep(0)
      reported = performance.now()
    }
    if (signal.aborted) throw createDriverError("cancelled", "Stopped")
  }

  const read = async (sql: string): Promise<string[][]> => {
    const handle = session.execute(sql)
    const rows: string[][] = []
    for (let batch; (batch = await handle.fetch(5000)); ) {
      for (const row of batch) rows.push(row.map((cell) => sqlValue(cell, dialect)))
      await checkpoint()
    }
    return rows
  }

  const describe = async (inSchema: string, table: string) => session.introspect.describe(inSchema, table)

  async function readLinks(key: ObjectConstraint, columns: string[], self: ObjectDetail, table: string) {
    const inSchema = key.referencedSchema ?? schema
    const target = key.referencedTable!
    let referenced = key.referencedColumns
    if (!referenced?.length) {
      const detail = inSchema === schema && target === table ? self : await describe(inSchema, target)
      referenced = detail.constraints.find(({ kind }) => kind === "primary-key")?.columns ?? []
    }
    const names = columns.map((column) => id(referenced![key.columns.indexOf(column)] ?? column))
    return shuffled(
      await read(
        `SELECT DISTINCT ${names.join(", ")} FROM ${path(target, inSchema)} WHERE ${names
          .map((name) => `${name} IS NOT NULL`)
          .join(" AND ")} LIMIT ${MAX_GENERATED_ROWS}`,
      ),
    )
  }

  async function fill(table: string, detail: ObjectDetail): Promise<number> {
    const rows = wanted.get(table)!
    const { columns, constraints, indexes } = detail
    const column = (name: string) => columns.find((candidate) => candidate.name === name)!
    const uniqueKeys = [
      ...constraints.filter(({ kind }) => kind === "primary-key" || kind === "unique"),
      ...indexes.filter(({ unique }) => unique),
    ]
      .map((key) => key.columns)
      .filter((key) => key.length > 0 && key.every(column))
    const inKey = new Set(uniqueKeys.flat())

    const limits = new Map(columns.map(({ name }) => [name, readChecks(name, constraints)]))
    /** Left out of the INSERT, so the database fills them. */
    const omitted = new Set<string>()
    for (const { name, type, defaultValue, generated, nullable, enumValues } of columns) {
      const kind = valueKind(type, dialect)
      const hasDefault = Boolean(defaultValue) && !/^\(*null\b/i.test(defaultValue!)
      const vague =
        !enumValues &&
        !/^enum\(/i.test(type) &&
        !limits.get(name)!.allowed &&
        (["array", "json", "bytes", "other"].includes(kind) || (kind === "text" && !textMaker(table, name)))
      if (generated || /\bnextval\(/i.test(defaultValue ?? "")) omitted.add(name)
      else if (hasDefault && vague && !inKey.has(name)) omitted.add(name)
      else if (kind === "other" && !enumValues && !/^enum\(/i.test(type)) {
        if (!nullable) throw other(`Rowhound cannot make values for ${table}.${name}, which has the type ${type}`)
        omitted.add(name)
      }
    }

    const slots: Slot[] = []
    const slotOf = new Map<string, Slot>()
    const addSlot = (slot: Slot) => {
      slots.push(slot)
      for (const name of slot.columns) slotOf.set(name, slot)
    }

    /** Gives a value, or sometimes NULL where the column allows it. */
    const sometimes = (names: string[], make: (subject: Subject) => string[]) => {
      const empty = names.every((name) => column(name).nullable && !inKey.has(name))
      return empty
        ? (subject: Subject) => (Math.random() < NULL_SHARE ? names.map(() => "NULL") : make(subject))
        : make
    }

    // A wide key first: it sets the columns that a narrower one shares with it.
    const links = constraints
      .filter(({ kind, columns: names }) => kind === "foreign-key" && !names.some((name) => omitted.has(name)))
      .sort((a, b) => b.columns.length - a.columns.length)
    const selfLinks: (() => Promise<void>)[] = []
    for (const key of links) {
      const names = key.columns.filter((name) => !slotOf.has(name))
      if (names.length === 0) continue
      const toItself = key.referencedTable === table && (key.referencedSchema ?? schema) === schema
      const slot: Slot = { columns: names, pool: [], next: () => [] }
      const load = async () => {
        slot.pool = await readLinks(key, names, detail, table)
        const choose = sometimes(names, () => pick(slot.pool!))
        slot.next = slot.pool.length > 0 ? choose : () => names.map(() => "NULL")
      }
      await load()
      const primary = constraints.find(({ kind }) => kind === "primary-key")?.columns ?? []
      // SQLite says that a primary key can be empty.
      const required = !names.some((name) => column(name).nullable && !primary.includes(name))
      if (slot.pool!.length === 0 && required) {
        throw other(
          `${table}.${names.join(", ")} needs rows in ${key.referencedTable}, which is empty${
            toItself ? "" : `. Give ${key.referencedTable} some rows too`
          }`,
        )
      }
      if (toItself) selfLinks.push(load)
      addSlot(slot)
    }

    for (const candidate of columns) {
      const { name } = candidate
      if (omitted.has(name) || slotOf.has(name)) continue
      const { pool, next } = valuesFor(table, candidate, limits.get(name)!, dialect)
      addSlot({
        columns: [name],
        ...(pool ? { pool: shuffled(pool.map((value) => [value])) } : {}),
        next: sometimes([name], (subject) => [next(subject)]),
      })
    }

    // A key with a column of endless values gets different values there. Of the others, every
    // combination is remembered.
    const counted = new Set<string>()
    const combinations: { columns: string[]; seen: Set<string> }[] = []
    for (const key of [...uniqueKeys].sort((a, b) => a.length - b.length)) {
      if (key.some((name) => omitted.has(name) || counted.has(name))) continue
      const order = ["integer", "uuid", "text", "decimal", "float", "timestamp", "date", "bytes"]
      const rank = (name: string) => order.indexOf(valueKind(column(name).type, dialect))
      const endless = key
        .filter((name) => !slotOf.get(name)!.pool && rank(name) >= 0)
        .sort((a, b) => rank(a) - rank(b))[0]
      if (endless !== undefined) {
        counted.add(endless)
        const slot = slotOf.get(endless)!
        const next = await differentValues(table, column(endless))
        slot.next = (subject) => [next(subject)]
      } else if (key.every((name) => slotOf.get(name)!.pool)) {
        const names = key.map(id).join(", ")
        const seen = new Set((await read(`SELECT ${names} FROM ${path(table)}`)).map((row) => row.join()))
        combinations.push({ columns: key, seen })
      }
    }

    const chosen = [...new Set(combinations.flatMap(({ columns: key }) => key.map((name) => slotOf.get(name)!)))]
    const isNew = (row: Map<string, string>) =>
      combinations.every(({ columns: key, seen }) => !seen.has(key.map((name) => row.get(name)).join()))
    const set = (row: Map<string, string>, slot: Slot, values: string[]) =>
      slot.columns.forEach((name, at) => row.set(name, values[at]!))

    let trying = true
    const cursor = chosen.map(() => 0)
    let finished = false
    /** The next combination of the pools, in order. */
    const advance = () => {
      for (let at = 0; at < cursor.length; at++) {
        if (++cursor[at]! < chosen[at]!.pool!.length) return
        cursor[at] = 0
      }
      finished = true
    }
    const makeRow = async (): Promise<Map<string, string> | null> => {
      const row = new Map<string, string>()
      const subject = newSubject()
      for (const slot of slots) set(row, slot, slot.next(subject))
      if (combinations.length > 0) {
        for (let tries = 0; trying && !isNew(row); tries++) {
          if (tries === RANDOM_TRIES) trying = false
          else for (const slot of chosen) set(row, slot, slot.next(subject))
        }
        // Too few combinations are left to find one by chance.
        for (let steps = 1; !trying && !finished; steps++) {
          chosen.forEach((slot, at) => set(row, slot, slot.pool![cursor[at]!] ?? slot.columns.map(() => "NULL")))
          advance()
          if (isNew(row)) break
          if (finished) return null
          if (steps % 10_000 === 0) await checkpoint()
        }
        if (!isNew(row)) return null
        for (const { columns: key, seen } of combinations) seen.add(key.map((name) => row.get(name)).join())
      }
      return row
    }

    const names = slots.flatMap((slot) => slot.columns)
    let made = 0
    // The first rows of a table that refers to itself are few, so that later ones can refer to them.
    let batchRows = selfLinks.length > 0 ? Math.min(10, Math.ceil(rows / 10)) : BATCH_ROWS
    while (made < rows) {
      const batch: string[] = []
      if (names.length === 0) batch.push("")
      while (names.length > 0 && batch.length < Math.min(batchRows, rows - made)) {
        const row = await makeRow()
        if (!row) break
        batch.push(`(${names.map((name) => row.get(name)).join(", ")})`)
      }
      if (batch.length === 0) break
      await runner.run(
        `INSERT INTO ${path(table)} ${
          names.length === 0 ? "DEFAULT VALUES" : `(${names.map(id).join(", ")}) VALUES ${batch.join(",\n")}`
        }`,
      )
      made += batch.length
      added += batch.length
      if (selfLinks.length > 0 && made < rows && batchRows < BATCH_ROWS) {
        for (const load of selfLinks) await load()
        batchRows = Math.min(batchRows * 10, BATCH_ROWS)
      }
      await checkpoint()
    }
    return made
  }

  /** Makes values that are not in the column yet. */
  async function differentValues(table: string, column: ObjectColumn): Promise<(subject: Subject) => string> {
    const { name, type } = column
    const kind = valueKind(type, dialect)
    if (kind === "uuid") return () => quote(crypto.randomUUID())
    if (kind === "bytes") return () => bytesValue(crypto.getRandomValues(new Uint8Array(16)), dialect)
    if (kind === "integer" || kind === "decimal" || kind === "float") {
      const [[most] = []] = await read(`SELECT max(${id(name)}) FROM ${path(table)}`)
      let last = !most || most === "NULL" ? 0n : BigInt(most.replace(/^'|'$/g, "").replace(/\..*$/, ""))
      return () => String(++last)
    }
    const [[count] = ["0"]] = await read(`SELECT count(*) FROM ${path(table)}`)
    let number = Number(count)
    if (kind === "date" || kind === "timestamp") {
      const step = kind === "date" ? 86_400_000 : 61_000
      const start = Date.now()
      return () => quote(momentText(kind, new Date(start - ++number * step), type))
    }
    const length = textLength(column)
    if (length < 16) {
      const taken = new Set((await read(`SELECT ${id(name)} FROM ${path(table)}`)).map(([value]) => value))
      return () => {
        for (;;) {
          const code = (++number).toString(36).toUpperCase().padStart(Math.min(length, 6), "0")
          if (code.length > length) throw other(`${table}.${name} has no more different values of the type ${type}`)
          if (!taken.has(quote(code))) return quote(code)
        }
      }
    }
    const make = textMaker(table, name) ?? anyText
    // Rows may have been deleted, so a count alone could give a number that is still in use.
    const tag = number > 0 ? `x${Math.random().toString(36).slice(2, 7)}` : ""
    return (subject) => {
      const text = make(subject)
      const suffix = `${++number}${tag}`
      const [start, end] = text.includes("@") ? text.split("@") : [text]
      const rest = `${/\s/.test(text) ? " " : ""}${suffix}${end ? `@${end}` : ""}`
      return quote(rest.length > length ? suffix : start!.slice(0, length - rest.length) + rest)
    }
  }

  signal.addEventListener("abort", stop)
  try {
    const details = new Map<string, ObjectDetail>()
    for (const name of wanted.keys()) {
      await checkpoint()
      details.set(name, await describe(schema, name))
    }
    await runner.run("BEGIN")
    began = true
    const tables: GenerateResult["tables"] = []
    const warnings: string[] = []
    for (const name of inOrder(schema, details)) {
      current = name
      await checkpoint()
      const rows = await fill(name, details.get(name)!).catch((cause) => {
        const error = toDriverError(cause)
        throw error.message.startsWith(`${name}.`) || error.message.includes(` ${name}.`)
          ? error
          : createDriverError(error.kind, `${name}: ${error.message}`)
      })
      tables.push({ name, rows })
      if (rows < wanted.get(name)!) {
        warnings.push(
          `${name} got ${plural(rows)} instead of ${wanted.get(name)!.toLocaleString("en-US")}, because its keys and links allow no more different ones.`,
        )
      }
    }
    await runner.run("COMMIT")
    began = false
    onProgress({ table: current, rows: added, totalRows })
    return { tables, warnings }
  } catch (cause) {
    await stopping
    const error = signal.aborted ? createDriverError("cancelled", "Stopped") : toDriverError(cause)
    // Closing the session does the same if this fails.
    if (began) await runner.run("ROLLBACK").catch(() => undefined)
    throw createDriverError(error.kind, `${error.message.replace(/\.?$/, ".")} No rows were added.`)
  } finally {
    signal.removeEventListener("abort", stop)
  }
}

/** The values for a column that need not differ: all of them if they are few, and a way to make one. */
function valuesFor(
  table: string,
  column: ObjectColumn,
  limits: ReturnType<typeof readChecks>,
  dialect: Dialect,
): { pool?: string[]; next: (subject: Subject) => string } {
  const { name, type } = column
  const from = (pool: string[]) => ({ pool, next: () => pick(pool) })
  const labels = column.enumValues?.map(quote) ?? (/^enum\(/i.test(type) ? type.match(/'(?:[^']|'')*'/g) : null)
  if (labels?.length) return from(labels)
  if (limits.allowed?.length) return from(limits.allowed)

  const kind = valueKind(type, dialect)
  switch (kind) {
    case "bool":
      return from(dialect.base === "sqlite" ? ["0", "1"] : ["FALSE", "TRUE"])
    case "integer": {
      const plain = plainName(name)
      if (/^(is|has|can)_/.test(plain)) return from(["0", "1"])
      if (/_(at|timestamp)$/.test(plain) && !/small|tiny|int2/i.test(type)) {
        return { next: () => String(Math.floor(momentFor(name).getTime() / 1000)) }
      }
      const [low, high] = rangeFor(name, limits, /tiny|int1/i.test(type) ? 127 : 32767)
      if (limits.low !== undefined && limits.high !== undefined && high - low < 1000) {
        return from(Array.from({ length: Math.floor(high - low) + 1 }, (_, at) => String(low + at)))
      }
      return { next: () => String(between(low, high)) }
    }
    case "decimal":
    case "float": {
      const [, precision, scale] = /\((\d+)\s*(?:,\s*(\d+))?\)/.exec(type) ?? []
      const digits = precision ? Number(scale ?? 0) : 2
      const most = precision ? 10 ** (Number(precision) - digits) - 1 : Infinity
      const [low, high] = rangeFor(name, limits, most)
      const unit = 10 ** Math.min(digits, 6)
      return { next: () => (between(Math.ceil(low * unit), Math.floor(high * unit)) / unit).toFixed(Math.min(digits, 6)) }
    }
    case "uuid":
      return { next: () => quote(crypto.randomUUID()) }
    case "date":
    case "timestamp":
      return { next: () => quote(momentText(kind, momentFor(name), type)) }
    case "time":
      return { next: () => quote(momentText("timestamp", momentFor(name), "").slice(11)) }
    case "interval":
      return { next: () => quote(`${between(1, 90)} days`) }
    case "inet":
      return { next: () => quote(`192.0.2.${between(1, 254)}`) }
    case "array":
      return { next: () => (dialect.base === "postgres" ? "'{}'" : "'[]'") }
    case "json":
      return { next: () => quote(JSON.stringify({ label: anyText(), value: between(1, 100) })) }
    case "bytes":
      return { next: () => bytesValue(crypto.getRandomValues(new Uint8Array(16)), dialect) }
    default: {
      const length = textLength(column)
      // In SQLite, a date is often text.
      const isMoment = dialect.base === "sqlite" && /(_at|_on|_date|_time)$|^(date|timestamp)$/.test(plainName(name))
      const make = isMoment
        ? () => momentText(/(_on|date)$/.test(plainName(name)) ? "date" : "timestamp", momentFor(name), "")
        : (textMaker(table, name) ?? anyText)
      return { next: (subject) => quote(make(subject).slice(0, length).trimEnd()) }
    }
  }
}

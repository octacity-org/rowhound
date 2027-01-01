import { createSignal, type Accessor } from "solid-js"
import {
  rowToJsonObject,
  toDriverError,
  type Column,
  type DriverError,
  type DriverQueryHandle,
  type FetchedRows,
  type Row,
} from "@rowhound/driver-api"
import type { DataGridController } from "@solo/solid"
import { displayCell } from "./cells"

export interface ResultLimits {
  /** Rows fetched at a time. */
  page: number
  rows: number
  /** UTF-8 bytes of cell text, which the grid keeps in native memory. */
  bytes: number
}

export const DEFAULT_RESULT_LIMITS: ResultLimits = {
  page: 100,
  rows: 200_000,
  bytes: 64 * 1024 * 1024,
}

export type ResultState =
  /** The query has more rows, or may have. */
  | "partial"
  | "complete"
  | "row-limit"
  | "size-limit"
  /** Its cursor was closed before every row was fetched. */
  | "closed"
  | "error"

export interface ResultView {
  rowCount: number
  state: ResultState
  error: DriverError | null
}

type GridRows = Pick<DataGridController, "setRows">

export interface ResultSet {
  readonly columns: readonly Column[]
  /** Raw values, for copying and the value viewer. */
  readonly rows: readonly Row[]
  readonly limits: ResultLimits
  view: Accessor<ResultView>
  /** The first page's cell text, for sizing columns. */
  firstPage(): readonly (readonly (string | null)[])[]
  /**
   * Fetches the next page, unless a fetch is running or no more rows can come.
   * Resolves to the new view, which the signal shows only after the next flush.
   */
  fetchPage(): Promise<ResultView>
  /** Gives `grid` the rows fetched so far and then each new page. */
  attachGrid(grid: GridRows): void
  /** Stops fetching; the rows fetched so far stay. */
  close(): void
  /**
   * The rows so far, for an export that reads the rest from the query itself.
   * The result then fetches no more. Rejects when the rest can no longer be read.
   */
  takeForExport(): Promise<FetchedRows>
  rowAsJson(row: number): string | null
}

export function createResultSet(
  columns: readonly Column[],
  query: Pick<DriverQueryHandle, "fetch">,
  limits: ResultLimits = DEFAULT_RESULT_LIMITS,
): ResultSet {
  const rows: Row[] = []
  let bytes = 0
  let state: ResultState = "partial"
  let fetching: Promise<ResultView> | null = null
  let grid: GridRows | null = null
  /** The row past the row limit, which the grid does not show. */
  let extraRow: Row[] = []
  let taken = false
  let current: ResultView = { rowCount: 0, state, error: null }
  const [view, setView] = createSignal(current)

  const format = (page: readonly Row[]) => page.map((row) => row.map(displayCell))

  function publish(error: DriverError | null = null) {
    current = { rowCount: rows.length, state, error }
    setView(current)
  }

  function append(page: readonly Row[]) {
    const text = format(page)
    for (const row of text) {
      for (const cell of row) if (cell !== null) bytes += Buffer.byteLength(cell)
    }
    const start = rows.length
    for (const row of page) rows.push(row)
    grid?.setRows(start, text)
  }

  async function fetchNext(): Promise<void> {
    if (rows.length >= limits.rows) {
      // One more row tells a cut-off result from a complete one.
      const extra = await query.fetch(1)
      if (state === "partial") {
        state = extra === null ? "complete" : "row-limit"
        extraRow = extra ?? []
      }
      return
    }
    // A driver may return fewer rows than asked for before the end, so ask
    // until the page is full or the driver says there is nothing left.
    let missing = Math.min(limits.page, limits.rows - rows.length)
    while (missing > 0) {
      const page = await query.fetch(missing)
      if (state !== "partial") return
      if (page === null) {
        state = "complete"
        return
      }
      append(page)
      missing -= page.length
    }
    if (bytes >= limits.bytes) state = "size-limit"
  }

  async function runFetch(): Promise<ResultView> {
    let error: DriverError | null = null
    try {
      await fetchNext()
    } catch (cause) {
      if (state === "partial") {
        const failure = toDriverError(cause)
        // The driver closes an unfinished result when the tab runs something else.
        state = failure.kind === "cancelled" ? "closed" : "error"
        if (state === "error") error = failure
      }
    }
    publish(error)
    return current
  }

  return {
    columns,
    rows,
    limits,
    view,
    firstPage: () => format(rows.slice(0, limits.page)),
    fetchPage() {
      if (state !== "partial") return Promise.resolve(current)
      fetching ??= runFetch().finally(() => {
        fetching = null
      })
      return fetching
    },
    attachGrid(next) {
      grid = next
      for (let start = 0; start < rows.length; start += limits.page) {
        next.setRows(start, format(rows.slice(start, start + limits.page)))
      }
    },
    close() {
      if (state !== "partial") return
      state = "closed"
      publish()
    },
    async takeForExport() {
      await fetching
      if (state === "complete") return { columns: [...columns], rows, complete: true }
      if (taken || state === "closed" || state === "error") {
        throw new Error("The rest of this result is no longer open. Run the query again to export it.")
      }
      taken = true
      if (state === "partial") {
        state = "closed"
        publish()
      }
      return { columns: [...columns], rows: [...rows, ...extraRow], complete: false }
    },
    rowAsJson(index) {
      const row = rows[index]
      return row ? JSON.stringify(rowToJsonObject([...columns], row), null, 2) : null
    },
  }
}

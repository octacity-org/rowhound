import { describe, expect, test } from "bun:test"
import { createDriverError, type Column, type Row } from "@rowhound/driver-api"
import { columnWidths, displayCell, rowsAsCsv } from "../src/results/cells"
import { createResultSet, DEFAULT_RESULT_LIMITS, type ResultLimits, type ResultSet } from "../src/results/result-set"

const COLUMNS: Column[] = [
  { name: "id", type: "INTEGER" },
  { name: "name", type: "TEXT" },
]

const row = (id: number): Row => [
  { kind: "integer", value: id },
  { kind: "text", value: `n${id}` },
]

const resultOf = (query: Parameters<typeof createResultSet>[1], limits: Partial<ResultLimits> = {}) =>
  createResultSet(COLUMNS, query, { ...DEFAULT_RESULT_LIMITS, page: 500, ...limits })

/** A query of `total` rows that counts its fetches. */
function fakeQuery(total: number) {
  const requests: number[] = []
  let next = 0
  return {
    requests,
    async fetch(maxRows: number): Promise<Row[] | null> {
      requests.push(maxRows)
      if (next >= total) return null
      const rows = Array.from({ length: Math.min(maxRows, total - next) }, (_, i) => row(next + i))
      next += rows.length
      return rows
    },
  }
}

function fakeGrid() {
  const calls: { start: number; rows: readonly (readonly (string | null)[])[] }[] = []
  return {
    calls,
    setRows(start: number, rows: readonly (readonly (string | null)[])[]) {
      calls.push({ start, rows })
    },
  }
}

async function scrollToEnd(result: ResultSet) {
  while (result.view().state === "partial") await result.fetchPage()
}

describe("result set (#24)", () => {
  test("fetches one page per request and nothing ahead", async () => {
    const query = fakeQuery(1200)
    const result = resultOf(query)
    await Promise.all([result.fetchPage(), result.fetchPage()])
    expect(query.requests).toEqual([500])
    expect(result.view()).toMatchObject({ rowCount: 500, state: "partial" })

    await scrollToEnd(result)
    expect(result.view()).toMatchObject({ rowCount: 1200, state: "complete" })
    expect(query.requests).toEqual([500, 500, 500, 300])
  })

  test("fills a short page, which finds the end of the result", async () => {
    const query = fakeQuery(3)
    const result = resultOf(query)
    await result.fetchPage()
    expect(result.view()).toMatchObject({ rowCount: 3, state: "complete" })
    expect(query.requests).toEqual([500, 497])
  })

  test("fetches 100 rows at a time unless told otherwise", async () => {
    const query = fakeQuery(1200)
    const result = createResultSet(COLUMNS, query)
    await result.fetchPage()
    await result.fetchPage()
    expect(query.requests).toEqual([100, 100])
    expect(result.firstPage()).toHaveLength(100)
  })

  test("gives a grid the pages already fetched, then each new page", async () => {
    const result = resultOf(fakeQuery(501))
    await result.fetchPage()
    const grid = fakeGrid()
    result.attachGrid(grid)
    await result.fetchPage()
    expect(grid.calls.map((c) => [c.start, c.rows.length])).toEqual([
      [0, 500],
      [500, 1],
    ])
    expect(grid.calls[1]!.rows[0]).toEqual(["500", "n500"])
  })

  test("stops at the row limit and at the size limit", async () => {
    const byRows = resultOf(fakeQuery(5000), { rows: 700, bytes: 1e9 })
    await scrollToEnd(byRows)
    expect(byRows.view()).toMatchObject({ rowCount: 700, state: "row-limit" })

    const bySize = resultOf(fakeQuery(5000), { rows: 1e6, bytes: 5000 })
    await scrollToEnd(bySize)
    expect(bySize.view()).toMatchObject({ rowCount: 1000, state: "size-limit" })
  })

  test("a result with exactly the row limit is complete, not cut off", async () => {
    const result = resultOf(fakeQuery(500), { rows: 500, bytes: 1e9 })
    await scrollToEnd(result)
    expect(result.view()).toMatchObject({ rowCount: 500, state: "complete" })
  })

  test("a closed result keeps its rows, fetches no more and ignores a late page", async () => {
    let deliver!: (rows: Row[]) => void
    let first = true
    const result = resultOf({
      fetch: async (max) => {
        if (first) {
          first = false
          return Array.from({ length: max }, (_, i) => row(i))
        }
        return new Promise((resolve) => (deliver = resolve))
      },
    })
    await result.fetchPage()
    const late = result.fetchPage()
    result.close()
    deliver([row(1)])
    await late
    await result.fetchPage()
    expect(result.view()).toMatchObject({ rowCount: 500, state: "closed" })
  })

  test("keeps the rows and reports the error when a later page fails", async () => {
    let calls = 0
    const result = resultOf({
      fetch: async (max) => {
        if (calls++ > 0) throw createDriverError("other", "disk I/O error")
        return Array.from({ length: max }, (_, i) => row(i))
      },
    })
    await result.fetchPage()
    await result.fetchPage()
    expect(result.view()).toMatchObject({ rowCount: 500, state: "error" })
    expect(result.view().error?.message).toBe("disk I/O error")
  })

  test("the driver closing the cursor for a later statement closes the result", async () => {
    let calls = 0
    const result = resultOf({
      fetch: async (max) => {
        if (calls++ > 0) throw createDriverError("cancelled", "Result closed")
        return Array.from({ length: max }, (_, i) => row(i))
      },
    })
    await result.fetchPage()
    await result.fetchPage()
    expect(result.view()).toMatchObject({ rowCount: 500, state: "closed", error: null })
  })

  test("hands over its rows for an export, and then fetches no more itself", async () => {
    const partial = resultOf(fakeQuery(1200))
    await partial.fetchPage()
    const taken = await partial.takeForExport()
    expect(taken).toMatchObject({ columns: COLUMNS, complete: false })
    expect(taken.rows.length).toBe(500)
    expect(partial.view().state).toBe("closed")
    // The rest of the rows went into the first export.
    await expect(partial.takeForExport()).rejects.toThrow("Run the query again")

    const complete = resultOf(fakeQuery(3))
    await complete.fetchPage()
    for (let i = 0; i < 2; i++) {
      expect(await complete.takeForExport()).toMatchObject({ complete: true })
    }
    expect(complete.view().state).toBe("complete")
  })

  test("an export of a result cut off at the row limit misses no row", async () => {
    const query = fakeQuery(5000)
    const result = resultOf(query, { rows: 700, bytes: 1e9 })
    await scrollToEnd(result)
    const { rows, complete } = await result.takeForExport()
    const next = await query.fetch(1)
    expect(complete).toBe(false)
    expect(next![0]).toEqual(row(rows.length))
  })

  test("copies a row as JSON, keeping types and duplicate column names", async () => {
    const pages: Row[][] = [[[{ kind: "integer", value: 1 }, { kind: "null" }]]]
    const result = createResultSet(
      [
        { name: "id", type: "" },
        { name: "id", type: "" },
      ],
      { fetch: async () => pages.shift() ?? null },
    )
    await result.fetchPage()
    expect(JSON.parse(result.rowAsJson(0)!)).toEqual({ id: 1, id_2: null })
    expect(result.rowAsJson(9)).toBeNull()
  })
})

describe("cells", () => {
  test("formats every kind once, keeping NULL as null", () => {
    expect(displayCell({ kind: "null" })).toBeNull()
    expect(displayCell({ kind: "integer", value: "9223372036854775807" })).toBe("9223372036854775807")
    expect(displayCell({ kind: "float", value: Number.NaN })).toBe("NaN")
    expect(displayCell({ kind: "text", value: 'a,"b' })).toBe('a,"b')
    expect(displayCell({ kind: "boolean", value: false })).toBe("false")
    expect(displayCell({ kind: "bytes", value: new Uint8Array([1, 255]) })).toBe("\\x01ff")
    expect(displayCell({ kind: "json", value: { a: [1] } })).toBe('{"a":[1]}')
  })

  test("copies selected ranges as CSV with a header, whatever direction they were dragged", () => {
    const rows = [row(1), row(2), row(3)]
    expect(
      rowsAsCsv(COLUMNS, rows, [{ anchor: { row: 1, column: 1 }, head: { row: 0, column: 0 } }]),
    ).toBe("id,name\n1,n1\n2,n2")
    // Rows past the loaded ones are left out.
    expect(
      rowsAsCsv(COLUMNS, rows, [{ anchor: { row: 2, column: 1 }, head: { row: 9, column: 1 } }]),
    ).toBe("name\nn3")
  })

  test("sizes columns from the header and first page, between 60 and 400 px", () => {
    const measure = (texts: readonly string[]) => texts.map((t) => t.length * 10)
    const strings = [
      ["1", "x".repeat(20), "y".repeat(500)],
      [null, "x", null],
    ]
    expect(columnWidths(["a", "b", "c"], strings, measure)).toEqual([60, 216, 400])
  })
})

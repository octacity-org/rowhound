import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import {
  DriverConnection,
  encodeValue,
  exportQueryHandle,
  formatCsvCell,
  serveDriver,
  type Column,
  type Driver,
  type Row,
  type WorkerLike,
  type WorkerMessageTarget,
} from "../src/index.ts"

const tempDirs: string[] = []
function makeTempPath(filename: string): string {
  const dir = mkdtempSync(join(tmpdir(), "rowhound-export-"))
  tempDirs.push(dir)
  return join(dir, filename)
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

function createInMemoryWorker(driver: Driver): WorkerLike {
  let terminated = false
  const hostListeners = new Set<(event: { data: unknown }) => void>()
  const workerListeners = new Set<(event: { data: unknown }) => void>()

  const workerTarget: WorkerMessageTarget = {
    postMessage(message: unknown) {
      if (terminated) return
      queueMicrotask(() => {
        if (terminated) return
        for (const fn of hostListeners) fn({ data: message })
      })
    },
    addEventListener(type, listener) {
      if (type === "message") workerListeners.add(listener)
    },
    removeEventListener(type, listener) {
      if (type === "message") workerListeners.delete(listener)
    },
  }

  serveDriver(driver, workerTarget)

  return {
    postMessage(message: unknown) {
      if (terminated) return
      queueMicrotask(() => {
        if (terminated) return
        for (const fn of workerListeners) fn({ data: message })
      })
    },
    terminate() {
      terminated = true
      hostListeners.clear()
      workerListeners.clear()
    },
    addEventListener(type, listener) {
      if (type === "message") hostListeners.add(listener as (event: { data: unknown }) => void)
    },
    removeEventListener(type, listener) {
      if (type === "message") hostListeners.delete(listener as (event: { data: unknown }) => void)
    },
  }
}

function createExportTestDriver(totalRows: number): Driver {
  return {
    id: "export-fake",
    displayName: "Export Fake",
    connectionFields: [],
    dialect: { base: "standard", quoteIdentifier: (n) => `"${n}"` },
    async connect() {
      return {
        introspect: {
          schemas: async () => [],
          objects: async () => [],
          describe: async () => ({ columns: [], indexes: [], constraints: [] }),
        },
        execute() {
          let emitted = 0
          return {
            async columns(): Promise<Column[]> {
              return [
                { name: "id", type: "INT" },
                { name: "note", type: "TEXT" },
                { name: "active", type: "BOOL" },
                { name: "empty", type: "TEXT" },
              ]
            },
            async fetch(maxRows: number): Promise<Row[] | null> {
              if (emitted >= totalRows) return null
              const batch: Row[] = []
              const end = Math.min(totalRows, emitted + maxRows)
              for (let i = emitted; i < end; i++) {
                batch.push([
                  encodeValue(i + 1),
                  encodeValue(i === 0 ? 'hello, "world"\nline2' : `row-${i + 1}`),
                  encodeValue(i % 2 === 0),
                  encodeValue(null),
                ])
              }
              emitted = end
              return batch
            },
            async rowsAffected() {
              return null
            },
          }
        },
        async close() {},
      }
    },
  }
}

describe("CSV cell formatting (RFC 4180)", () => {
  test("escapes commas, double quotes, and newlines properly", () => {
    expect(formatCsvCell({ kind: "null" })).toBe("")
    expect(formatCsvCell({ kind: "integer", value: 42 })).toBe("42")
    expect(formatCsvCell({ kind: "text", value: 'a, "b"\nc' })).toBe('"a, ""b""\nc"')
    expect(formatCsvCell({ kind: "bytes", value: new Uint8Array([0x0a, 0xff]) })).toBe("\\x0aff")
  })
})

describe("Worker-side streaming export (#26)", () => {
  test("exports query handle to RFC 4180 CSV in the Worker with progress callbacks", async () => {
    const outPath = makeTempPath("out.csv")
    const driver = createExportTestDriver(5)
    const conn = new DriverConnection({
      createWorker: () => createInMemoryWorker(driver),
      config: {},
      secrets: {},
    })

    const session = await conn.openSession()
    const query = await session.execute("SELECT * FROM t")
    const progressUpdates: number[] = []
    const result = await query.export({
      format: "csv",
      destinationPath: outPath,
      batchSize: 2,
      onProgress: (rowsWritten) => progressUpdates.push(rowsWritten),
    })

    expect(result.rowsWritten).toBe(5)
    expect(progressUpdates.length).toBeGreaterThanOrEqual(2)
    expect(progressUpdates[progressUpdates.length - 1]).toBe(5)

    const csv = readFileSync(outPath, "utf8")
    expect(csv).toContain("id,note,active,empty\r\n")
    expect(csv).toContain('1,"hello, ""world""\nline2",true,\r\n')
    expect(csv).toContain("5,row-5,true,\r\n")

    await conn.close()
  })

  test("exports query handle to JSON array and JSON Lines (jsonl)", async () => {
    const jsonPath = makeTempPath("out.json")
    const jsonlPath = makeTempPath("out.jsonl")
    const driver = createExportTestDriver(3)
    const conn = new DriverConnection({
      createWorker: () => createInMemoryWorker(driver),
      config: {},
      secrets: {},
    })

    const session = await conn.openSession()

    const q1 = await session.execute("SELECT * FROM t")
    const r1 = await q1.export({ format: "json", destinationPath: jsonPath, batchSize: 2 })
    expect(r1.rowsWritten).toBe(3)
    const parsed = JSON.parse(readFileSync(jsonPath, "utf8"))
    expect(parsed).toHaveLength(3)
    expect(parsed[0]).toEqual({
      id: 1,
      note: 'hello, "world"\nline2',
      active: true,
      empty: null,
    })

    const q2 = await session.execute("SELECT * FROM t")
    const r2 = await q2.export({ format: "jsonl", destinationPath: jsonlPath, batchSize: 2 })
    expect(r2.rowsWritten).toBe(3)
    const lines = readFileSync(jsonlPath, "utf8").trim().split("\n")
    expect(lines).toHaveLength(3)
    expect(JSON.parse(lines[2]!)).toEqual({
      id: 3,
      note: "row-3",
      active: true,
      empty: null,
    })

    await conn.close()
  })

  test("writes the rows already fetched before the rest", async () => {
    const outPath = makeTempPath("rest.jsonl")
    const conn = new DriverConnection({
      createWorker: () => createInMemoryWorker(createExportTestDriver(5)),
      config: {},
      secrets: {},
    })
    const session = await conn.openSession()
    const ids = () =>
      readFileSync(outPath, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line).id)

    const query = await session.execute("SELECT * FROM t")
    const columns = await query.columns()
    const rows = (await query.fetch(2))!
    const partial = await query.export({
      format: "jsonl",
      destinationPath: outPath,
      fetched: { columns, rows, complete: false },
    })
    expect(partial.rowsWritten).toBe(5)
    expect(ids()).toEqual([1, 2, 3, 4, 5])

    // A complete result no longer needs its query, which the Worker has forgotten.
    const complete = await query.export({
      format: "jsonl",
      destinationPath: outPath,
      fetched: { columns, rows, complete: true },
    })
    expect(complete.rowsWritten).toBe(2)
    expect(ids()).toEqual([1, 2])
    await conn.close()
  })

  test("cancelling an export keeps the session of a driver without cancel", async () => {
    const outPath = makeTempPath("cancelled.csv")
    let workers = 0
    const conn = new DriverConnection({
      createWorker: () => {
        workers++
        return createInMemoryWorker(createExportTestDriver(Infinity))
      },
      config: {},
      secrets: {},
    })
    const session = await conn.openSession()
    const query = await session.execute("SELECT * FROM t")
    let cancelling: Promise<void> | undefined
    const exporting = query.export({
      format: "csv",
      destinationPath: outPath,
      onProgress: () => (cancelling ??= query.cancel()),
    })
    await expect(exporting).rejects.toMatchObject({ kind: "cancelled" })
    await cancelling
    expect(workers).toBe(1)
    expect(readdirSync(dirname(outPath))).toEqual([])
    await conn.close()
  })

  test("preserves existing destination file on export cancellation or query error", async () => {
    const outPath = makeTempPath("existing.csv")
    writeFileSync(outPath, "original-content\n", "utf8")

    // 1. Cancellation leaves existing file untouched
    let calls = 0
    await expect(
      exportQueryHandle(
        {
          columns: async () => [{ name: "id", type: "INT" }],
          fetch: async () => {
            calls += 1
            return [[encodeValue(calls)]]
          },
          rowsAffected: async () => null,
        },
        { format: "csv", destinationPath: outPath, batchSize: 1 },
        () => calls >= 1,
      ),
    ).rejects.toMatchObject({ kind: "cancelled" })
    expect(readFileSync(outPath, "utf8")).toBe("original-content\n")

    // 2. Query failure leaves existing file untouched
    await expect(
      exportQueryHandle(
        {
          columns: async () => [{ name: "id", type: "INT" }],
          fetch: async () => {
            throw { kind: "other", message: "query boom" }
          },
          rowsAffected: async () => null,
        },
        { format: "json", destinationPath: outPath },
      ),
    ).rejects.toMatchObject({ message: "query boom" })
    expect(readFileSync(outPath, "utf8")).toBe("original-content\n")
  })
})

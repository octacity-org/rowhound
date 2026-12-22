import { createWriteStream, renameSync, rmSync } from "node:fs"
import { dirname, join } from "node:path"
import type { CellValue, Column, QueryHandle, Row } from "./types.ts"

export type ExportFormat = "csv" | "json" | "jsonl"

export interface FetchedRows {
  columns: Column[]
  rows: Row[]
  /** Whether these are all the rows; the query is then not read. */
  complete: boolean
}

export interface ExportOptions {
  format: ExportFormat
  destinationPath: string
  batchSize?: number
  /** Rows the caller took from the query before, written ahead of the rest. */
  fetched?: FetchedRows
  onProgress?: (rowsWritten: number) => void
}

export interface ExportResult {
  rowsWritten: number
  destinationPath: string
  format: ExportFormat
}

function bytesToHex(bytes: Uint8Array): string {
  let out = "\\x"
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i]!.toString(16).padStart(2, "0")
  }
  return out
}

export function escapeCsvField(raw: string): string {
  if (raw.includes(",") || raw.includes('"') || raw.includes("\n") || raw.includes("\r")) {
    return `"${raw.replaceAll('"', '""')}"`
  }
  return raw
}

export function formatCsvCell(cell: CellValue): string {
  switch (cell.kind) {
    case "null":
      return ""
    case "integer":
      return String(cell.value)
    case "float":
      return Number.isFinite(cell.value) ? String(cell.value) : ""
    case "text":
    case "date":
    case "time":
    case "datetime":
      return escapeCsvField(cell.value)
    case "boolean":
      return cell.value ? "true" : "false"
    case "bytes":
      return bytesToHex(cell.value)
    case "json":
      return escapeCsvField(JSON.stringify(cell.value))
  }
}

export function cellToJsonValue(cell: CellValue): unknown {
  switch (cell.kind) {
    case "null":
      return null
    case "integer":
    case "float":
    case "text":
    case "boolean":
    case "date":
    case "time":
    case "datetime":
    case "json":
      return cell.value
    case "bytes":
      return bytesToHex(cell.value)
  }
}

export function rowToJsonObject(columns: Column[], row: Row): Record<string, unknown> {
  const obj: Record<string, unknown> = {}
  for (let i = 0; i < columns.length; i++) {
    const baseName = columns[i]!.name
    let key = baseName
    let suffix = 2
    while (Object.prototype.hasOwnProperty.call(obj, key)) {
      key = `${baseName}_${suffix++}`
    }
    const cell = row[i] ?? { kind: "null" as const }
    obj[key] = cellToJsonValue(cell)
  }
  return obj
}

function writeChunk(stream: ReturnType<typeof createWriteStream>, chunk: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const ok = stream.write(chunk, "utf8", (err) => {
      if (err) reject(err)
    })
    if (ok) {
      resolve()
    } else {
      stream.once("drain", resolve)
    }
  })
}

function closeStream(stream: ReturnType<typeof createWriteStream>): Promise<void> {
  return new Promise((resolve, reject) => {
    stream.once("error", reject)
    stream.end(() => resolve())
  })
}

export async function exportQueryHandle(
  handle: QueryHandle | null,
  options: ExportOptions,
  shouldCancel?: () => boolean,
): Promise<ExportResult> {
  const { fetched } = options
  const columns = fetched?.columns ?? (await handle?.columns()) ?? []
  const batchSize = Math.max(1, options.batchSize ?? 1000)
  const remaining = fetched?.complete ? null : handle
  let fetchedOffset = 0
  const nextRows = async (): Promise<Row[] | null> => {
    if (fetched && fetchedOffset < fetched.rows.length) {
      return fetched.rows.slice(fetchedOffset, (fetchedOffset += batchSize))
    }
    return remaining ? remaining.fetch(batchSize) : null
  }
  const tmpPath = join(
    dirname(options.destinationPath),
    `.rowhound-export-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.tmp`,
  )
  const stream = createWriteStream(tmpPath, { encoding: "utf8" })

  let streamError: Error | null = null
  stream.on("error", (err) => {
    streamError = err
  })

  let rowsWritten = 0
  let firstJsonRow = true

  try {
    if (options.format === "csv") {
      const header = columns.map((c) => escapeCsvField(c.name)).join(",") + "\r\n"
      await writeChunk(stream, header)
    } else if (options.format === "json") {
      await writeChunk(stream, "[")
    }

    while (true) {
      if (streamError) throw streamError
      if (shouldCancel?.()) {
        throw { kind: "cancelled", message: "Export cancelled" }
      }

      const rows = await nextRows()
      if (rows === null || rows.length === 0) break

      let chunk = ""
      if (options.format === "csv") {
        for (const row of rows) {
          chunk += row.map((cell) => formatCsvCell(cell)).join(",") + "\r\n"
        }
      } else if (options.format === "json") {
        for (const row of rows) {
          chunk += (firstJsonRow ? "\n  " : ",\n  ") + JSON.stringify(rowToJsonObject(columns, row))
          firstJsonRow = false
        }
      } else {
        for (const row of rows) {
          chunk += JSON.stringify(rowToJsonObject(columns, row)) + "\n"
        }
      }

      await writeChunk(stream, chunk)
      rowsWritten += rows.length
      options.onProgress?.(rowsWritten)
    }

    if (options.format === "json") {
      await writeChunk(stream, firstJsonRow ? "]\n" : "\n]\n")
    }

    await closeStream(stream)
    renameSync(tmpPath, options.destinationPath)
    return {
      rowsWritten,
      destinationPath: options.destinationPath,
      format: options.format,
    }
  } catch (error) {
    // A stream that failed to open the file has already closed itself.
    if (!stream.closed) {
      await new Promise<void>((resolve) => {
        stream.once("close", resolve)
        stream.destroy()
      })
    }
    rmSync(tmpPath, { force: true })
    throw error
  }
}
